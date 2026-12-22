import type { InputMediaLike, TelegramClient, tl, UploadedFile, User } from '@mtcute/bun';
import type { ConfiguredStopList, DeliveryRateClass, RateClass, RateLimitPolicy } from '../config.js';
import { floodWaitDeadline } from './flood-wait.js';
import type {
  ActionLogRecord,
  ActionLogResult,
  DeliveryStore,
  DeliveryReservation,
} from '../store/delivery-store.js';
import { DialogCache } from './dialog-cache.js';
import { StopList } from './stop-list.js';
import {
  chatIdOf,
  chatLabelOf,
  pickReadDetail,
  pickSettingDetail,
  RateLimitedError,
  StopListedError,
  type ActionName,
  type SettingActionName,
  type SettingDetail,
  type ChatTarget,
  type LookupActionName,
  type ReadActionName,
  type ReadDetail,
  type RecipientFacts,
  type SendActionName,
} from './types.js';
import { isPhoneUnresolvable, type PhoneLookupStatus } from './phone-lookup.js';

const MAX_DETAIL_LENGTH = 16_384;
// Telegram itself caps a message at 4096 characters; the journal keeps sent
// text verbatim and this bound only stops a pathological caller.
const MAX_JOURNALLED_TEXT = 8_192;
const MAX_BUTTON_CAPTION = 160;
const DIALOG_LOOKUP_RETRY_MS = 60_000;
/**
 * How long one settings write may spend sitting out the account-wide interval
 * before it gives up and tells the agent to come back. Same bound as a send and
 * a lookup: long enough that two writes in a row just work, short enough that no
 * MCP client times out on it.
 */
const MAX_SETTING_PACING_WAIT_MS = 15_000;

export interface TelegramPolicyOptions {
  client: TelegramClient;
  store: DeliveryStore;
  ownerId: string;
  limits: RateLimitPolicy;
  stopList: ConfiguredStopList;
  dialogCacheTtlMs?: number | undefined;
  now?: (() => number) | undefined;
  /**
   * Invoked when an account-wide hard stop is observed, so a caller with work
   * in flight can abandon it. The stop itself is already persisted by then.
   */
  onHardStop?: ((reason: string) => void) | undefined;
}

export interface ReadRequest {
  action: ReadActionName;
  target?: ChatTarget | null | undefined;
  /**
   * DESIGN §6.6: a tool either refuses to touch a stop-listed chat, or never
   * shows it. "filters" tools call `filterStopListed` on their own results —
   * an error would tell the agent the chat exists.
   */
  stopList: 'blocks' | 'filters';
  detail?: ReadDetail | undefined;
}

export interface PolicyReserveRequest {
  action: SendActionName | LookupActionName | SettingActionName;
  target: ChatTarget;
  /**
   * Numeric peer id; the stop list and the attempt row are keyed by it. Null
   * for a phone check, which spends budget before it knows whom it will find.
   */
  peerId: string | null;
  rateClass: RateClass;
  now?: number | undefined;
  /**
   * Metadata for the journal row a refusal writes. The caller's own input, so
   * that a refused attempt still tells the owner what was attempted.
   */
  detail?: Record<string, unknown> | undefined;
}

/** A file already on Telegram's servers, waiting to be sent. */
export type OutgoingMedia = InputMediaLike;

export interface SendJournalEntry {
  action: SendActionName;
  target: ChatTarget;
  rateClass: RateClass | null;
  result: ActionLogResult;
  /** Kept verbatim: this went out under the owner's name (DESIGN §9). */
  text?: string | null | undefined;
  /** Kind, name and size of a sent file; never its content. */
  file?: string | null | undefined;
  /** Caption of the inline button that was pressed; the click's equivalent of `text`. */
  button?: string | null | undefined;
  messageId?: number | null | undefined;
  error?: unknown;
}

export interface PolicyLogEntry {
  action: ActionName;
  target?: ChatTarget | null | undefined;
  rateClass?: RateClass | null | undefined;
  result: ActionLogResult;
  detail?: Record<string, unknown> | ReadDetail | null | undefined;
}

/** What resolving a recipient tells us: an addressable id, and its pace facts. */
export interface ResolvedPeer {
  peerId: string;
  target: ChatTarget;
  facts: RecipientFacts;
}

export interface CallbackClickRequest {
  peerId: number;
  messageId: number;
  data: Uint8Array;
  timeoutMs: number;
  /**
   * Bots that never answer their own callback queries are common; this returns
   * as soon as the request is out instead of waiting for the timeout.
   */
  fireAndForget: boolean;
}

export interface SettingRequest {
  action: SettingActionName;
  /**
   * The chat the write is about, already resolved to a numeric id. Absent for a
   * write that touches no single chat (creating an empty folder).
   */
  target?: ChatTarget | null | undefined;
  /** Numbers only; see `pickSettingDetail`. */
  detail?: Record<string, unknown> | undefined;
  /** Test seam for the one wall-clock wait here: sitting out the class interval. */
  sleep?: ((milliseconds: number) => Promise<void>) | undefined;
}

/** What a phone check resolved to, or the one honest negative (§ phone-lookup). */
export type ResolvedPhone =
  | { status: 'found'; peer: ResolvedPeer }
  | { status: 'not_found_or_hidden' };

/** How a reserved lookup attempt ended, for the owner's own audit of the table. */
export type LookupOutcome = 'resolved' | 'absent' | 'failed';

export interface LookupJournalEntry {
  /** The agent's own input, like a search query — recorded in full (DESIGN §9). */
  phone: string;
  /** `refused` is a check that never went out: the pace or a ceiling turned it away. */
  status: PhoneLookupStatus | 'refused' | 'error';
  result: ActionLogResult;
  /**
   * Numeric id of whoever was found. There is deliberately no field for a name:
   * the profile of another person is their data, and the journal does not
   * become a copy of it.
   */
  foundUserId?: string | null | undefined;
  error?: unknown;
}

/** What a bot answered a click with. Every field is third-party text. */
export interface CallbackAnswer {
  text: string | null;
  url: string | null;
  alert: boolean;
}

/**
 * The single decision point every trip to Telegram passes through
 * (DESIGN §4.1). It answers "is this allowed, and at what pace", and it is the
 * only holder of the Telegram client outside process bootstrap.
 *
 * Order for a delivery, and it is not negotiable:
 *
 *   1. `classifyRecipient` — asks Telegram, may await;
 *   2. `reserve` — one immediate SQLite transaction, synchronous;
 *   3. `sendReservedText` — issued with **no `await` in between**;
 *   4. `settleSent` / `settleFailed` / `settleAmbiguous` / `settleFloodWait`.
 *
 * Step 2 hands out `in_flight_attempt_id`; anything awaited between 2 and 3
 * reopens the double-delivery window that reservation exists to close.
 */
export class TelegramPolicy {
  readonly stopList: StopList;
  readonly limits: RateLimitPolicy;
  readonly ownerId: string;
  /**
   * Set by whoever owns work in flight: an account-wide hard stop has just been
   * persisted and that work has to be abandoned rather than resumed.
   */
  onHardStop?: ((reason: string) => void) | undefined;

  private readonly client: TelegramClient;
  private readonly store: DeliveryStore;
  private readonly dialogs: DialogCache;
  private readonly now: () => number;
  private dialogLookupUnavailableUntil = 0;

  constructor(options: TelegramPolicyOptions) {
    this.client = options.client;
    this.store = options.store;
    this.ownerId = options.ownerId;
    this.limits = options.limits;
    this.now = options.now ?? Date.now;
    this.onHardStop = options.onHardStop;
    this.stopList = new StopList(options.stopList, options.store, options.ownerId);
    this.dialogs = new DialogCache(options.client, options.dialogCacheTtlMs, this.now);
  }

  // --- account-wide hard stops ---------------------------------------------

  /**
   * FLOOD_WAIT and the ambiguous-delivery restart requirement. Both outlive the
   * process and neither is ever retried automatically (DESIGN §5.3).
   */
  assertTelegramRpcAllowed(): void {
    const control = this.store.getGlobalDeliveryControl(this.ownerId);
    if (control.restartRequired) {
      throw new RateLimitedError(
        `Telegram MCP restart is required before any Telegram RPC: ${control.restartReason || 'previous delivery outcome is ambiguous'}`,
      );
    }
    if (control.blockedUntil > this.now()) {
      throw new RateLimitedError(
        `${control.blockReason || 'Telegram account RPCs are temporarily blocked'}; no Telegram RPC is allowed until ${new Date(control.blockedUntil).toISOString()}`,
      );
    }
  }

  applyObservedFloodWait(message: string, blockedUntil: number): void {
    this.store.applyGlobalFloodWait(this.ownerId, message, blockedUntil);
    this.onHardStop?.(message);
  }

  /** Turns a Telegram FLOOD_WAIT into the durable account-wide stop. */
  captureFloodWait(error: unknown): boolean {
    const blockedUntil = floodWaitDeadline(error, this.now());
    if (blockedUntil === null) return false;
    this.applyObservedFloodWait(describeError(error), blockedUntil);
    return true;
  }

  /** The policy clock in Unix seconds, so a mute deadline is computed on the same time the budget is. */
  nowSeconds(): number {
    return Math.floor(this.now() / 1000);
  }

  // --- owner identity -------------------------------------------------------

  async getMe(): Promise<User> {
    this.assertTelegramRpcAllowed();
    try {
      return await this.client.getMe();
    } catch (error) {
      this.captureFloodWait(error);
      throw error;
    }
  }

  // --- recipients -----------------------------------------------------------

  /**
   * Turns "@LPRfinding_bot" or "4471000" into the numeric peer the reservation
   * is keyed by, plus the two facts the pace classifier needs. Resolution is a
   * Telegram request, so it happens here rather than in a tool: this class is
   * the only holder of the client (DESIGN §4.1).
   *
   * Groups and channels resolve like anything else — `messages_sendText` may
   * write to them.
   */
  async resolveRecipient(lookup: string | number): Promise<ResolvedPeer> {
    this.assertTelegramRpcAllowed();
    let peer: any;
    try {
      [peer] = await this.client.getPeers([lookup]);
    } catch (error) {
      this.captureFloodWait(error);
      throw error;
    }
    if (!peer) {
      throw new Error(`Recipient ${JSON.stringify(String(lookup))} could not be resolved by this Telegram account`);
    }
    const peerId = String(peer.id);
    if (!/^-?\d{1,19}$/.test(peerId)) {
      throw new Error(`Resolved recipient has an unusable Telegram id: ${peerId}`);
    }
    const target: ChatTarget = {
      id: peerId,
      username: peer.username ? String(peer.username) : null,
      label: String(peer.displayName || peer.username || peerId).slice(0, 160),
    };
    return {
      peerId,
      target,
      facts: {
        target,
        isBot: peer.isBot === true,
        peerType: peer.type === 'chat' ? 'chat' : 'user',
      },
    };
  }

  /**
   * The phone-number check: `contacts.resolvePhone`, and nothing else.
   *
   * No contact is imported. Importing would answer the same two questions, but
   * it writes a row into the owner's address book for every number checked,
   * tells each of those people that a new contact joined, and would need a
   * delete tool this build deliberately does not have (DESIGN §6.5).
   *
   * A negative answer comes back as one status that does not claim absence —
   * see `phone-lookup.ts` for why the API leaves us no honest alternative.
   *
   * Two requests, not one: the resolve returns an input peer, and the profile
   * behind it — name, username, bot flag — takes the ordinary peer lookup that
   * every other tool uses. Only the first of the two is the request Telegram
   * punishes for volume, and the budget is charged once, by the caller, before
   * either goes out.
   *
   * The resolve is deliberately not forced. mtcute answers a number it has seen
   * before from its local peer storage, and letting it do so removes a
   * `contacts.resolvePhone` from the account's record at no cost to the answer:
   * the profile itself is fetched fresh either way, and the budget is spent
   * either way.
   */
  async resolvePhoneNumber(phone: string): Promise<ResolvedPhone> {
    this.assertTelegramRpcAllowed();
    let peer: tl.TypeInputPeer;
    try {
      peer = await this.client.resolvePhoneNumber(phone);
    } catch (error) {
      this.captureFloodWait(error);
      if (isPhoneUnresolvable(error)) return { status: 'not_found_or_hidden' };
      throw error;
    }
    if (peer._ !== 'inputPeerUser') {
      throw new Error(`Telegram resolved this number to a ${peer._}, which is not a user account`);
    }
    return { status: 'found', peer: await this.resolveRecipient(peer.userId) };
  }

  // --- stop list ------------------------------------------------------------

  isStopListed(target: ChatTarget | null | undefined): boolean {
    return this.stopList.contains(target);
  }

  /**
   * Blocking half of DESIGN §6.6. The refusal is journalled before it is
   * thrown, so the owner sees what his agent tried to reach.
   */
  requireVisibleChat(action: ActionName, target: ChatTarget | null | undefined): void {
    if (!this.isStopListed(target)) return;
    this.record({ action, target, result: 'blocked_by_stoplist' });
    throw new StopListedError(
      'This chat is on the owner stop list in config.json and is closed to agents. Only the owner can change that list.',
    );
  }

  /**
   * Filtering half of DESIGN §6.6: a stop-listed chat is absent from the
   * result instead of producing an error, so its very existence stays private.
   */
  filterStopListed<T>(items: readonly T[], toTarget: (item: T) => ChatTarget): { visible: T[]; hiddenCount: number } {
    const visible: T[] = [];
    let hiddenCount = 0;
    for (const item of items) {
      if (this.isStopListed(toTarget(item))) hiddenCount++;
      else visible.push(item);
    }
    return { visible, hiddenCount };
  }

  // --- pace classification --------------------------------------------------

  /**
   * DESIGN §5.1. This decides nothing about permission — only about pace.
   *
   * When the dialog enumeration is unavailable, absence of a dialog cannot be
   * ruled out, so the recipient is treated as `cold`: the slower and stricter
   * of the two classes.
   */
  async classifyRecipient(facts: RecipientFacts): Promise<DeliveryRateClass> {
    if (facts.isBot === true) return 'soft';
    // A group or channel is addressable at all only from inside it.
    if (facts.peerType === 'chat') return 'soft';
    return (await this.hasDialogWith(facts.target)) ? 'soft' : 'cold';
  }

  /** Invalidates the dialog cache when a delivery created a dialog it lacked. */
  noteDelivered(target: ChatTarget): void {
    this.dialogs.noteDelivered(target);
  }

  private async hasDialogWith(target: ChatTarget): Promise<boolean> {
    if (this.now() < this.dialogLookupUnavailableUntil) return false;
    // Guard only when the answer costs a Telegram request; a cached one may be
    // read during an account-wide stop.
    if (!this.dialogs.isFresh()) this.assertTelegramRpcAllowed();
    try {
      return await this.dialogs.has(target);
    } catch (error) {
      // A flood wait must surface as the hard stop it is; anything else only
      // costs us the faster class.
      if (this.captureFloodWait(error)) throw error;
      this.dialogLookupUnavailableUntil = this.now() + DIALOG_LOOKUP_RETRY_MS;
      return false;
    }
  }

  // --- journal --------------------------------------------------------------

  record(entry: PolicyLogEntry): void {
    this.store.appendAction({
      ownerId: this.ownerId,
      at: this.now(),
      action: entry.action,
      chatId: chatIdOf(entry.target),
      chatLabel: chatLabelOf(entry.target),
      rateClass: entry.rateClass ?? null,
      result: entry.result,
      detail: encodeDetail(entry.detail as Record<string, unknown> | null | undefined),
    });
  }

  /** Reads are recorded without any message content (DESIGN §9). */
  recordRead(
    action: ReadActionName,
    target: ChatTarget | null | undefined,
    result: ActionLogResult,
    detail?: Record<string, unknown> | null,
  ): void {
    this.record({ action, target, result, detail: pickReadDetail(detail) });
  }

  /** Sends are recorded with their exact text (DESIGN §9). */
  recordSend(entry: SendJournalEntry): void {
    const detail: Record<string, unknown> = {};
    if (typeof entry.text === 'string') detail.text = entry.text.slice(0, MAX_JOURNALLED_TEXT);
    if (typeof entry.file === 'string') detail.file = entry.file.slice(0, 300);
    if (typeof entry.button === 'string') detail.button = entry.button.slice(0, MAX_BUTTON_CAPTION);
    if (typeof entry.messageId === 'number') detail.messageId = entry.messageId;
    if (entry.error !== undefined && entry.error !== null) detail.error = describeError(entry.error);
    this.record({
      action: entry.action,
      target: entry.target,
      rateClass: entry.rateClass,
      result: entry.result,
      detail,
    });
  }

  /**
   * A phone check in the journal. The number goes in whole — it is the agent's
   * own input, and the owner has to be able to see which numbers were checked
   * from his account. What was found does not: only the numeric id, never the
   * display name, and `chat_label` stays empty for the same reason a read is
   * journalled without its messages (DESIGN §9).
   */
  recordLookup(entry: LookupJournalEntry): void {
    const detail: Record<string, unknown> = { phone: entry.phone, status: entry.status };
    if (entry.error !== undefined && entry.error !== null) detail.error = describeError(entry.error);
    this.record({
      action: 'lookup_phone',
      target: entry.foundUserId ? { id: entry.foundUserId } : null,
      rateClass: 'lookup',
      result: entry.result,
      detail,
    });
  }

  /**
   * A settings write in the journal: who it was about and a few numbers. Never a
   * folder title (DESIGN §6.3.2, §9).
   */
  recordSetting(
    action: SettingActionName,
    target: ChatTarget | null | undefined,
    result: ActionLogResult,
    detail?: Record<string, unknown> | null,
  ): void {
    this.record({
      action,
      target,
      rateClass: 'settings',
      result,
      detail: pickSettingDetail(detail),
    });
  }

  recentActions(limit = 50): ActionLogRecord[] {
    return this.store.getRecentActions(this.ownerId, limit);
  }

  // --- reading --------------------------------------------------------------

  /**
   * Wraps one read tool: hard stops, stop list, the Telegram call itself and
   * the journal entry. The client is handed to the operation instead of being
   * held by the tool, so a read cannot happen outside this guard.
   */
  async runRead<T>(
    request: ReadRequest,
    operation: (client: TelegramClient) => Promise<T>,
    summarize?: (value: T) => ReadDetail | null,
  ): Promise<T> {
    this.assertTelegramRpcAllowed();
    if (request.stopList === 'blocks') this.requireVisibleChat(request.action, request.target);
    try {
      const value = await operation(this.client);
      this.recordRead(request.action, request.target, 'ok', {
        ...(request.detail ?? {}),
        ...(summarize?.(value) ?? {}),
      });
      return value;
    } catch (error) {
      this.captureFloodWait(error);
      this.recordRead(request.action, request.target, 'error', {
        ...(request.detail ?? {}),
        error: describeError(error),
      });
      throw error;
    }
  }

  // --- settings -------------------------------------------------------------

  /**
   * Wraps one write to the owner's folders or mute state, in the order that is
   * the whole safety story of it:
   *
   *   hard stops → stop list → reserve the `settings` budget → ask Telegram →
   *   settle → journal.
   *
   * The reservation is taken before the request and never given back, and the
   * wait for the account interval happens before it — never between the
   * reservation and the request, which is the window `reserve` exists to close.
   *
   * A write delivers nothing, so an unknown failure leaves nothing half-done: it
   * costs its budget and stops there, unlike an ambiguous send it does not brick
   * the account until a restart. A FLOOD_WAIT on it still stops everything.
   */
  async runSetting<T>(
    request: SettingRequest,
    operation: (client: TelegramClient) => Promise<T>,
    summarize?: (value: T) => SettingDetail | null,
  ): Promise<T> {
    const pause = request.sleep ?? ((milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
    const target = request.target ?? null;
    this.assertTelegramRpcAllowed();
    if (target) this.requireVisibleChat(request.action, target);

    let waitedMs = 0;
    let reservation = this.reserveSetting(request, target);
    while (reservation.status === 'wait' && waitedMs + reservation.waitMs <= MAX_SETTING_PACING_WAIT_MS) {
      await pause(reservation.waitMs);
      waitedMs += reservation.waitMs;
      reservation = this.reserveSetting(request, target);
    }
    if (reservation.status !== 'reserved') {
      throw this.refusedSetting(request, target, reservation);
    }

    try {
      const value = await operation(this.client);
      this.store.markSettingOutcome(reservation.attemptId, 'applied', null);
      this.recordSetting(request.action, target, 'ok', {
        ...(request.detail ?? {}),
        ...(summarize?.(value) ?? {}),
      });
      return value;
    } catch (error) {
      this.recordSetting(request.action, target, 'error', {
        ...(request.detail ?? {}),
        error: describeError(error),
      });
      const blockedUntil = floodWaitDeadline(error, this.now());
      if (blockedUntil !== null) {
        this.settleFloodWait(reservation, error, blockedUntil);
      } else {
        this.store.markSettingOutcome(reservation.attemptId, 'failed', describeError(error));
      }
      throw error;
    }
  }

  private reserveSetting(request: SettingRequest, target: ChatTarget | null): DeliveryReservation {
    return this.reserve({
      action: request.action,
      target: target ?? {},
      peerId: target ? chatIdOf(target) : null,
      rateClass: 'settings',
      detail: pickSettingDetail(request.detail) as Record<string, unknown> | undefined,
    });
  }

  /**
   * Turns a reservation that is not a reservation into the error the agent sees.
   * Every branch except `wait` was journalled inside `reserve`; `wait` is
   * journalled here, so the owner also sees the writes the pace turned away.
   */
  private refusedSetting(
    request: SettingRequest,
    target: ChatTarget | null,
    reservation: DeliveryReservation,
  ): Error {
    switch (reservation.status) {
      case 'wait':
        this.recordSetting(request.action, target, 'blocked_by_limit', {
          ...(request.detail ?? {}),
          waitMs: reservation.waitMs,
          reason: reservation.reason,
        });
        return new RateLimitedError(
          `Telegram pacing: this account may act again in ${reservation.waitMs} ms (${reservation.reason}). Nothing was changed; try again after that.`,
        );
      case 'suppressed':
        return new StopListedError(
          'This chat is on the owner stop list in config.json and is closed to agents. Only the owner can change that list.',
        );
      case 'daily-limit':
        return new RateLimitedError(
          reservation.scope === 'settings'
            ? `Hard daily limit of ${reservation.limit} folder and mute changes reached; nothing was changed. The owner sets this in config.json.`
            : `Hard account-wide daily limit of ${reservation.limit} Telegram attempts reached; nothing was changed.`,
        );
      case 'blocked':
        return new RateLimitedError(`${reservation.reason}; nothing was changed.`);
      case 'reserved':
        return new Error('Settings reservation succeeded and was reported as refused');
    }
  }

  // --- delivery -------------------------------------------------------------

  /**
   * Synchronous by construction. Whatever the caller does with the result, it
   * must not await before the Telegram request goes out.
   */
  reserve(request: PolicyReserveRequest): DeliveryReservation {
    const now = request.now ?? this.now();
    const reservation = this.store.reserveDelivery({
      ownerId: this.ownerId,
      now,
      rateClass: request.rateClass,
      limits: this.limits,
      peerId: request.peerId,
      stopListedPeerIds: this.stopList.configuredChatIds,
    });

    const context = request.detail ?? {};
    if (reservation.status === 'suppressed') {
      this.record({
        action: request.action,
        target: request.target,
        rateClass: request.rateClass,
        result: 'blocked_by_stoplist',
        detail: context,
      });
    } else if (reservation.status === 'daily-limit') {
      this.record({
        action: request.action,
        target: request.target,
        rateClass: request.rateClass,
        result: 'blocked_by_limit',
        detail: { ...context, scope: reservation.scope, limit: reservation.limit },
      });
    } else if (reservation.status === 'blocked') {
      this.record({
        action: request.action,
        target: request.target,
        rateClass: request.rateClass,
        result: 'blocked_by_limit',
        detail: { ...context, reason: reservation.reason },
      });
    }
    return reservation;
  }

  /**
   * Puts a file on Telegram's servers. Nobody sees it until it is sent, so it
   * spends no delivery budget; the hard stops still apply.
   */
  async uploadOutgoing(filePath: string, details: { fileName: string; fileMime: string }): Promise<UploadedFile> {
    this.assertTelegramRpcAllowed();
    try {
      // A stream, not the file: mtcute takes the name of a file from the disk,
      // where it is a random id, and ignores the one given here.
      const file = Bun.file(filePath);
      return await this.client.uploadFile({ file: file.stream(), fileSize: file.size, ...details });
    } catch (error) {
      this.captureFloodWait(error);
      throw error;
    }
  }

  /** Sends an uploaded file. The same rule as text: straight after `reserve`. */
  sendReservedMedia(
    peerId: number,
    media: OutgoingMedia,
    options: { abortSignal?: AbortSignal } = {},
  ): Promise<{ id: number }> {
    return this.client.sendMedia(peerId, media, options) as unknown as Promise<{ id: number }>;
  }

  /**
   * Sends text. It must follow `reserve`
   * immediately; a link preview is never attached because its content is not
   * part of what the owner approved.
   */
  sendReservedText(
    peerId: number,
    text: string,
    options: { abortSignal?: AbortSignal } = {},
  ): Promise<{ id: number }> {
    return this.client.sendText(peerId, text, {
      ...options,
      disableWebPreview: true,
    }) as unknown as Promise<{ id: number }>;
  }

  /**
   * The other outbound call: pressing an inline button. Same rule as the send —
   * it follows its reservation with nothing awaited in between, because a click
   * is an action taken under the owner's name too (DESIGN §6.6).
   */
  clickReservedButton(request: CallbackClickRequest): Promise<CallbackAnswer> {
    return (this.client.getCallbackAnswer({
      chatId: request.peerId,
      message: request.messageId,
      data: request.data,
      timeout: request.timeoutMs,
      fireAndForget: request.fireAndForget,
    }) as Promise<{ message?: string; url?: string; alert?: boolean }>)
      .then((answer) => ({
        text: typeof answer?.message === 'string' ? answer.message : null,
        url: typeof answer?.url === 'string' ? answer.url : null,
        alert: answer?.alert === true,
      }));
  }

  settleSent(reservation: { attemptId: number }): void {
    this.store.markSent(reservation.attemptId);
  }

  settleFailed(
    reservation: { attemptId: number },
    error: unknown,
  ): void {
    this.store.markFailed(
      reservation.attemptId,
      describeError(error),
    );
  }

  /**
   * Unknown outcome: the account stops until the process restarts and the
   * delivery is never repeated, because nobody knows whether it arrived.
   */
  settleAmbiguous(
    reservation: { attemptId: number },
    error: unknown,
  ): void {
    this.store.applyAmbiguousGlobalStop(
      this.ownerId,
      reservation.attemptId,
      describeError(error),
    );
    this.onHardStop?.('An in-flight Telegram delivery has an ambiguous outcome');
  }

  /**
   * Closes a reserved lookup attempt. The budget was spent at reservation and
   * stays spent whatever came back: `resolvePhoneNumber` caches by number and
   * may answer without reaching the network at all, and nothing here can prove
   * that it did not. Over-counting costs one check out of a hundred;
   * under-counting costs the account.
   */
  settleLookup(reservation: { attemptId: number }, outcome: LookupOutcome, error?: unknown): void {
    this.store.markLookupOutcome(
      reservation.attemptId,
      outcome,
      error === undefined || error === null ? null : describeError(error),
    );
  }

  settleFloodWait(
    reservation: { attemptId: number },
    error: unknown,
    blockedUntil: number,
  ): void {
    this.store.applyFloodWait(
      this.ownerId,
      reservation.attemptId,
      describeError(error),
      blockedUntil,
    );
    this.onHardStop?.('Telegram imposed a FLOOD_WAIT');
  }
}

/**
 * Error text bound for the journal or a tool response. Credentials never reach
 * this layer by design; the substitution is the belt to that suspender, and it
 * is applied to failure text only — never to a message the owner sent.
 */
export function describeError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return redactSecrets(raw).slice(0, 500);
}

export function redactSecrets(text: string): string {
  return text
    .replace(/\b[0-9a-fA-F]{32,}\b/g, '[redacted]')
    .replace(/\b[A-Za-z0-9+/_-]{64,}={0,2}\b/g, '[redacted]');
}

function encodeDetail(detail: Record<string, unknown> | null | undefined): string | null {
  if (!detail) return null;
  const keys = Object.keys(detail);
  if (keys.length === 0) return null;
  const encoded = JSON.stringify(detail);
  if (encoded === undefined) return null;
  return encoded.length > MAX_DETAIL_LENGTH ? encoded.slice(0, MAX_DETAIL_LENGTH) : encoded;
}
