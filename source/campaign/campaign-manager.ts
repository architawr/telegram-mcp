import type { TelegramClient } from '@mtcute/bun';
import { DEFAULT_LOOKUP_LIMITS, DEFAULT_SETTINGS_LIMITS, type RateLimitPolicy } from '../config.js';
import { TelegramPolicy } from '../policy/telegram-policy.js';
import {
  isDefinitiveDeliveryFailure,
  publicError,
  SEND_TIMEOUT_MS,
  withTimeout,
} from '../policy/delivery-outcome.js';
import { chatTargetFromArgument, RateLimitedError, StopListedError } from '../policy/types.js';
import { buildManifest, canonicalManifestJson, isPreStage5Manifest, sha256 } from './manifest.js';
import { floodWaitDeadline } from './rpc-policy.js';
import { CampaignStore } from './store.js';
import type {
  CampaignCapability,
  CampaignPrepareInput,
  CampaignRecord,
  ResolvedCampaignJob,
} from './types.js';

export interface CampaignManagerOptions {
  expectedOwnerId: string;
  ownerUsername: string | null;
  ownerDisplayName: string | null;
  maxCampaignMessages: number;
  /**
   * Per-class delivery limits (DESIGN §5.2). `soft.dailyMax` is the
   * account-wide ceiling that cold deliveries also consume.
   */
  limits?: RateLimitPolicy;
  /**
   * Pre-stage-2 form of the above: one account-wide ceiling and no per-class
   * pacing. Superseded by `limits` whenever it is given.
   */
  maxDailyMessages?: number;
  /** Shared decision point; one is built for this account when absent. */
  policy?: TelegramPolicy;
  maxActiveCampaigns?: number;
  sendTimeoutMs?: number;
  ownerCheckEveryAttempts?: number;
}

// Only reached through the legacy `maxDailyMessages` option, where no per-class
// pacing existed and the per-campaign interval did all the work.
const LEGACY_CLASS_INTERVAL_MS = 1000;

const EMPTY_STOP_LIST = { chatIds: [] as string[], usernames: [] as string[] };

type WorkerHandle = {
  controller: AbortController;
  promise: Promise<void>;
};

function abortableDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, milliseconds);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    }, { once: true });
  });
}

function resolveLimits(options: CampaignManagerOptions): RateLimitPolicy {
  if (options.limits) return options.limits;
  if (typeof options.maxDailyMessages !== 'number') {
    throw new Error('CampaignManager needs either limits or maxDailyMessages');
  }
  const legacy = { minIntervalMs: LEGACY_CLASS_INTERVAL_MS, dailyMax: options.maxDailyMessages };
  return {
    soft: legacy,
    cold: { ...legacy },
    lookup: { ...DEFAULT_LOOKUP_LIMITS },
    settings: { ...DEFAULT_SETTINGS_LIMITS },
  };
}

export class CampaignManager {
  private readonly capabilities = new Map<string, CampaignCapability>();
  private readonly workers = new Map<string, WorkerHandle>();
  private readonly maxActiveCampaigns: number;
  private readonly ownerCheckEveryAttempts: number;
  private readonly limits: RateLimitPolicy;
  private readonly policy: TelegramPolicy;
  private preparationInProgress = false;

  constructor(
    private readonly client: TelegramClient,
    private readonly store: CampaignStore,
    private readonly options: CampaignManagerOptions,
  ) {
    this.maxActiveCampaigns = options.maxActiveCampaigns ?? 20;
    this.ownerCheckEveryAttempts = Math.max(1, options.ownerCheckEveryAttempts ?? 25);
    this.limits = resolveLimits(options);
    this.policy = options.policy ?? new TelegramPolicy({
      client,
      store,
      ownerId: options.expectedOwnerId,
      limits: this.limits,
      stopList: EMPTY_STOP_LIST,
    });
    // Every account-wide hard stop must also strand the work in flight.
    this.policy.onHardStop = () => this.abandonActiveWork();
  }

  private abandonActiveWork(): void {
    for (const handle of this.workers.values()) handle.controller.abort();
    this.capabilities.clear();
  }

  async prepare(raw: CampaignPrepareInput): Promise<Record<string, unknown>> {
    if (this.preparationInProgress) {
      throw new Error('Another campaign preparation is already in progress');
    }
    this.preparationInProgress = true;
    try {
      return await this.prepareInternal(raw);
    } finally {
      this.preparationInProgress = false;
    }
  }

  private async prepareInternal(raw: CampaignPrepareInput): Promise<Record<string, unknown>> {
    await this.verifyOwner();
    if (this.store.countActiveCampaigns() >= this.maxActiveCampaigns) {
      throw new Error(`Too many active campaign records. Complete or cancel an existing campaign before preparing another one.`);
    }

    let prepared;
    try {
      prepared = await buildManifest(
        this.client,
        this.options.expectedOwnerId,
        raw,
        this.options.maxCampaignMessages,
        () => this.assertTelegramRpcAllowed(),
      );
    } catch (error) {
      this.applyGlobalFloodWaitIfPresent(error);
      throw error;
    }
    this.assertNoStopListedRecipients(prepared.manifest.jobs, raw);
    this.store.createCampaign(prepared.id, prepared.manifest, prepared.manifestHash);
    this.policy.record({
      action: 'campaign_prepare',
      result: 'ok',
      detail: { campaignId: prepared.id, recipientCount: prepared.manifest.jobs.length },
    });

    return {
      campaignId: prepared.id,
      state: 'prepared',
      account: this.accountLabel(),
      name: prepared.manifest.name,
      purpose: prepared.manifest.purpose,
      consentBasis: prepared.manifest.consentBasis,
      recipientCount: prepared.manifest.jobs.length,
      expiresInMinutes: prepared.manifest.expiresInMinutes,
      minIntervalMs: prepared.manifest.minIntervalMs,
      maxConsecutiveFailures: prepared.manifest.maxConsecutiveFailures,
      manifestHash: prepared.manifestHash,
      samples: prepared.manifest.jobs.slice(0, 5).map((job) => ({
        peerId: job.peerId,
        username: job.username,
        displayName: job.displayName,
        reference: job.reference,
        text: job.text,
        payloadHash: job.payloadHash,
        // Shown because it is what decides the pace this recipient is sent at.
        isBot: job.isBot,
      })),
      next: 'Review this frozen summary, then call campaign_start. The worker can afterwards send these exact recipient/text pairs and nothing else.',
    };
  }

  /**
   * DESIGN §6.6 gives `campaign_prepare` the duty of blocking stop-listed
   * recipients, and it has to happen here rather than in `manifest.ts`, which
   * knows nothing about policy.
   *
   * The reservation before each delivery rechecks the numeric half of the list
   * inside its transaction. That half cannot see a chat the owner closed by
   * `@username` alone — `StopList.contains` can, and this is where it is asked.
   * Both the name the caller passed and the name Telegram resolved are checked,
   * because either one may be the one the owner wrote down.
   */
  private assertNoStopListedRecipients(
    jobs: readonly ResolvedCampaignJob[],
    raw: CampaignPrepareInput,
  ): void {
    for (const job of jobs) {
      const requested = chatTargetFromArgument(raw.jobs?.[job.ordinal]?.chatId);
      const resolved = { id: job.peerId, username: job.username, label: job.displayName };
      if (!this.policy.isStopListed(resolved) && !this.policy.isStopListed(requested)) continue;
      this.policy.record({
        action: 'campaign_prepare',
        target: resolved,
        result: 'blocked_by_stoplist',
      });
      throw new StopListedError(
        `Recipient ${job.username ? `@${job.username}` : job.peerId} is on the owner stop list and cannot be a campaign recipient. Only the owner can change that list.`,
      );
    }
  }

  /**
   * Starts the background worker for a frozen campaign. There is no owner
   * dialog any more (DESIGN §2): the owner's request to his agent is the
   * sanction, and this call is what carries it out.
   *
   * What the dialog never was is what still holds here — the manifest is
   * checked against its hash before and after the one Telegram round trip this
   * method makes, so nothing can redirect the delivery between the check and
   * the capability (DESIGN §3.2).
   */
  async start(campaignId: string): Promise<Record<string, unknown>> {
    const campaign = this.requireCampaign(campaignId);
    if (!['prepared', 'paused'].includes(campaign.state)) {
      throw new Error(`Campaign ${campaignId} cannot be started from state ${campaign.state}`);
    }
    if (this.workers.has(campaignId)) {
      throw new Error(`Campaign ${campaignId} already has an active worker`);
    }

    const manifest = this.store.reconstructManifest(campaignId);
    if (!manifest) throw new Error(`Campaign ${campaignId} not found`);
    const currentHash = sha256(canonicalManifestJson(manifest));
    if (currentHash !== campaign.manifest_hash) {
      // Both refusals are the same refusal — the campaign does not start. They
      // differ only in what the owner is told, and telling him "tampering" when
      // the truth is "this manifest predates the upgrade" would spend the one
      // alarm that has to mean something.
      if (isPreStage5Manifest(manifest, campaign.manifest_hash)) {
        throw new Error(
          `Campaign ${campaignId} was frozen by an older build, before the pace class became part of the manifest. It cannot be started; call campaign_prepare again to freeze it under this build.`,
        );
      }
      throw new Error('Campaign manifest integrity check failed; start refused');
    }

    // The one await of this method, and the reason every check below repeats
    // itself: a Telegram round trip is time in which the database can change.
    // It also carries the account-wide hard stops — a FLOOD_WAIT or a pending
    // restart requirement refuses the RPC before it leaves the process.
    await this.verifyOwner();

    const reloadedManifest = this.store.reconstructManifest(campaignId);
    const reloadedHash = reloadedManifest ? sha256(canonicalManifestJson(reloadedManifest)) : '';
    if (reloadedHash !== currentHash) {
      throw new Error('Campaign manifest changed during the owner check; start refused');
    }

    const recheckedCampaign = this.requireCampaign(campaignId);
    if (!['prepared', 'paused'].includes(recheckedCampaign.state)) {
      throw new Error(`Campaign changed to state ${recheckedCampaign.state} during the owner check; start refused`);
    }
    // Read after the await as well: a worker elsewhere may have hit a hard stop
    // while this call was waiting on Telegram.
    const deliveryControl = this.store.getGlobalDeliveryControl(this.options.expectedOwnerId);
    if (deliveryControl.restartRequired) {
      throw new Error(`Telegram MCP restart is required before starting a campaign: ${deliveryControl.restartReason || 'previous delivery outcome is ambiguous'}`);
    }
    if (deliveryControl.blockedUntil > Date.now()) {
      throw new Error(
        `${deliveryControl.blockReason || 'Telegram account delivery is temporarily blocked'}; the campaign cannot start until ${new Date(deliveryControl.blockedUntil).toISOString()}`,
      );
    }

    // Last, so an account-wide hard stop is reported as itself rather than as
    // the empty queue it leaves behind.
    const pending = this.store.getJobs(campaignId).filter((job) => job.state === 'pending');
    if (pending.length === 0) {
      throw new Error('Campaign has no pending messages to send');
    }

    const startedAt = Date.now();
    const expiresAt = startedAt + campaign.expires_in_minutes * 60_000;
    this.store.authorizeAndStart(campaignId, startedAt, expiresAt);
    this.capabilities.set(campaignId, {
      campaignId,
      ownerId: this.options.expectedOwnerId,
      manifestHash: currentHash,
      expiresAt,
    });
    this.startWorker(campaignId);
    this.policy.record({
      action: 'campaign_start',
      result: 'ok',
      detail: { campaignId, pendingMessages: pending.length },
    });

    return {
      campaignId,
      state: 'running',
      started: true,
      manifestHash: currentHash,
      pendingMessages: pending.length,
      expiresAt: new Date(expiresAt).toISOString(),
      note: 'The worker can send only the frozen recipient/text pairs in this manifest, at the pace class each recipient belongs to.',
    };
  }

  status(campaignId: string): Record<string, unknown> {
    const campaign = this.requireCampaign(campaignId);
    return {
      campaignId,
      account: this.accountLabel(),
      name: campaign.name,
      purpose: campaign.purpose,
      state: campaign.state,
      manifestHash: campaign.manifest_hash,
      createdAt: new Date(campaign.created_at).toISOString(),
      authorizedAt: campaign.authorized_at ? new Date(campaign.authorized_at).toISOString() : null,
      expiresAt: campaign.expires_at ? new Date(campaign.expires_at).toISOString() : null,
      minIntervalMs: campaign.min_interval_ms,
      totalJobs: campaign.total_jobs,
      counts: this.store.getCounts(campaignId),
      stopReason: campaign.stop_reason,
      capabilityActive: this.isCapabilityValid(campaign),
      accountDeliveryControl: this.store.getGlobalDeliveryControl(this.options.expectedOwnerId),
      recentOutcomes: this.store.getRecentOutcomes(campaignId),
    };
  }

  async authorizationStatus(): Promise<Record<string, unknown>> {
    await this.verifyOwner();
    return {
      connected: true,
      ownerAuthorized: true,
      account: {
        id: this.options.expectedOwnerId,
        username: this.options.ownerUsername,
        displayName: this.options.ownerDisplayName,
      },
      secretsExposed: false,
      expectedOwnerId: this.options.expectedOwnerId,
      // This is the first thing every agent calls, so it has to describe the
      // build it is running in. Saying outbound actions are off — as it did
      // until stage 4 — sends an agent away from work it is meant to do.
      directOutboundActionsEnabled: true,
      outboundPolicy:
        'messages_sendText and messages_clickInlineButton pass the policy layer: owner stop list, a pace class with its own daily ceiling, and an append-only journal that keeps a send with its exact text. No confirmation argument exists.',
      campaignAuthorization:
        'A campaign is frozen by campaign_prepare and started by campaign_start. No system dialog is involved: the owner asking for the campaign is the sanction, and the frozen manifest is what bounds it.',
    };
  }

  applyObservedGlobalFloodWait(error: string, blockedUntil: number): void {
    this.policy.applyObservedFloodWait(error, blockedUntil);
  }

  pause(campaignId: string, reason = 'Paused by owner request'): Record<string, unknown> {
    const campaign = this.requireCampaign(campaignId);
    if (campaign.state === 'running') {
      this.workers.get(campaignId)?.controller.abort();
      this.capabilities.delete(campaignId);
      this.store.setCampaignState(campaignId, 'paused', reason);
    }
    this.policy.record({ action: 'campaign_pause', result: 'ok', detail: { campaignId, reason } });
    return this.status(campaignId);
  }

  cancel(campaignId: string, reason = 'Cancelled by owner request'): Record<string, unknown> {
    this.requireCampaign(campaignId);
    this.workers.get(campaignId)?.controller.abort();
    this.capabilities.delete(campaignId);
    this.store.cancelPending(campaignId, reason);
    this.policy.record({ action: 'campaign_cancel', result: 'ok', detail: { campaignId, reason } });
    return this.status(campaignId);
  }

  /**
   * DESIGN §6.1: the account's own state — database integrity, the limits in
   * force, what the last day cost, and any block currently standing. It says
   * nothing about a campaign, which is why the tool serving it is called
   * `telegram_account_status`.
   */
  integrityStatus(): Record<string, unknown> {
    const since = Date.now() - 24 * 60 * 60 * 1000;
    return {
      campaignDatabaseIntegrity: this.store.integrityCheck(),
      activeWorkers: this.workers.size,
      activeCapabilities: this.capabilities.size,
      expectedOwnerId: this.options.expectedOwnerId,
      maxCampaignMessages: this.options.maxCampaignMessages,
      limits: this.limits,
      maxDailyMessages: this.limits.soft.dailyMax,
      attemptsLast24Hours: this.store.countAttemptedSince(since, this.options.expectedOwnerId),
      coldAttemptsLast24Hours: this.store.countAttemptedSince(since, this.options.expectedOwnerId, 'cold'),
      // Phone checks have their own ceiling, so the owner has to be able to see
      // it separately from the sending he is doing (DESIGN §5.2).
      lookupAttemptsLast24Hours: this.store.countAttemptedSince(since, this.options.expectedOwnerId, 'lookup'),
      settingsAttemptsLast24Hours: this.store.countAttemptedSince(since, this.options.expectedOwnerId, 'settings'),
      accountDeliveryControl: this.store.getGlobalDeliveryControl(this.options.expectedOwnerId),
    };
  }

  async close(): Promise<void> {
    for (const [campaignId, handle] of this.workers) {
      handle.controller.abort();
      this.capabilities.delete(campaignId);
      if (this.store.getCampaign(campaignId)?.state === 'running') {
        this.store.setCampaignState(campaignId, 'paused', 'MCP process stopped; the campaign has to be started again');
      }
    }
    await Promise.allSettled([...this.workers.values()].map((handle) => handle.promise));
    this.workers.clear();
    this.store.close();
  }

  private accountLabel(): string {
    const name = this.options.ownerDisplayName || 'Telegram user';
    const username = this.options.ownerUsername ? ` @${this.options.ownerUsername}` : '';
    return `${name}${username} [${this.options.expectedOwnerId}]`;
  }

  private requireCampaign(campaignId: string): CampaignRecord {
    if (typeof campaignId !== 'string' || !/^[0-9a-f-]{36}$/i.test(campaignId)) {
      throw new Error('campaignId must be a UUID returned by campaign_prepare');
    }
    const campaign = this.store.getCampaign(campaignId);
    if (!campaign) throw new Error(`Campaign ${campaignId} not found`);
    if (campaign.owner_id !== this.options.expectedOwnerId) {
      throw new Error('Campaign belongs to a different Telegram owner');
    }
    return campaign;
  }

  private isCapabilityValid(campaign: CampaignRecord): boolean {
    const capability = this.capabilities.get(campaign.id);
    return Boolean(
      capability &&
      capability.ownerId === this.options.expectedOwnerId &&
      capability.manifestHash === campaign.manifest_hash &&
      capability.expiresAt > Date.now(),
    );
  }

  private async verifyOwner(): Promise<void> {
    let user;
    try {
      user = await this.policy.getMe();
    } catch (error) {
      this.applyGlobalFloodWaitIfPresent(error);
      throw error;
    }
    if (String(user.id) !== this.options.expectedOwnerId) {
      throw new Error(
        `Telegram account mismatch: expected ${this.options.expectedOwnerId}, connected ${String(user.id)}. All outbound actions are blocked.`,
      );
    }
  }

  private assertTelegramRpcAllowed(): void {
    this.policy.assertTelegramRpcAllowed();
  }

  private applyGlobalFloodWaitIfPresent(error: unknown): boolean {
    const blockedUntil = floodWaitDeadline(error);
    if (blockedUntil === null) return false;
    this.applyObservedGlobalFloodWait(publicError(error), blockedUntil);
    return true;
  }

  private startWorker(campaignId: string): void {
    const controller = new AbortController();
    const promise = this.runWorker(campaignId, controller.signal)
      .catch((error) => {
        const message = publicError(error);
        console.error(`TELEGRAM_MCP: campaign ${campaignId} worker failed: ${message}`);
        const campaign = this.store.getCampaign(campaignId);
        if (campaign?.state === 'running') {
          this.store.setCampaignState(campaignId, 'paused', `Worker failure: ${message}`);
        }
        this.capabilities.delete(campaignId);
      })
      .finally(() => {
        this.workers.delete(campaignId);
      });
    this.workers.set(campaignId, { controller, promise });
  }

  private async runWorker(campaignId: string, signal: AbortSignal): Promise<void> {
    let consecutiveFailures = 0;
    let attemptsSinceOwnerCheck = 0;

    while (!signal.aborted) {
      const campaign = this.requireCampaign(campaignId);
      if (campaign.state !== 'running') {
        this.capabilities.delete(campaignId);
        return;
      }
      if (!this.isCapabilityValid(campaign)) {
        this.store.setCampaignState(campaignId, 'expired', 'Campaign capability expired or was revoked');
        this.capabilities.delete(campaignId);
        return;
      }

      const manifest = this.store.reconstructManifest(campaignId);
      if (!manifest || sha256(canonicalManifestJson(manifest)) !== campaign.manifest_hash) {
        this.store.setCampaignState(campaignId, 'paused', 'Manifest integrity check failed');
        this.capabilities.delete(campaignId);
        return;
      }

      const job = this.store.getNextPendingJob(campaignId);
      if (!job) {
        const counts = this.store.getCounts(campaignId);
        const issues = (counts.failed ?? 0) + (counts.ambiguous ?? 0) + (counts.suppressed ?? 0);
        this.store.setCampaignState(
          campaignId,
          'completed',
          issues ? `Completed with ${issues} failed, ambiguous, or suppressed jobs` : null,
        );
        this.capabilities.delete(campaignId);
        return;
      }

      if (attemptsSinceOwnerCheck >= this.ownerCheckEveryAttempts) {
        await this.verifyOwner();
        attemptsSinceOwnerCheck = 0;
      }

      // Pace class first: it asks Telegram whether a dialog already exists and
      // therefore has to happen before the reservation, never inside it.
      //
      // The class belongs to *this* job, not to the campaign: one manifest may
      // hold a bot and a stranger, and they are charged to different budgets
      // (DESIGN §5.1). `is_bot` was frozen at preparation time and is covered
      // by the manifest hash checked a few lines above.
      const target = { id: job.peer_id, username: job.username, label: job.display_name };

      // The reservation below rechecks the numeric half of the stop list inside
      // its transaction, which is what makes a row added mid-run bite. It has no
      // way to match a chat the owner closed by `@username`, so that half is
      // asked here. The config-side list is immutable for the life of the
      // process, so this check outside the transaction loses nothing.
      if (this.policy.isStopListed(target)) {
        this.store.markSuppressed(campaignId, job.ordinal, 'Recipient is present in the owner stop list');
        this.policy.record({ action: 'campaign_send', target, result: 'blocked_by_stoplist' });
        continue;
      }

      let rateClass;
      try {
        rateClass = await this.policy.classifyRecipient({
          target,
          peerType: 'user',
          isBot: job.is_bot === 1,
        });
      } catch (error) {
        // An account-wide hard stop met here means the same thing it means at
        // reservation time: pause, do not crash the worker.
        if (error instanceof RateLimitedError) {
          this.store.setCampaignState(campaignId, 'paused', publicError(error));
          this.capabilities.delete(campaignId);
          return;
        }
        throw error;
      }

      // This single immediate SQLite transaction rechecks campaign expiry and
      // the stop list, enforces the account-wide interval and both daily
      // ceilings, and reserves the exact pending job. There is no await between
      // reservation and send.
      const reservation = this.policy.reserve({
        action: 'campaign_send',
        target,
        peerId: job.peer_id,
        rateClass,
        campaign: { id: campaignId, ordinal: job.ordinal },
      });

      if (reservation.status === 'wait') {
        try {
          await abortableDelay(reservation.waitMs, signal);
        } catch (error: any) {
          if (error?.name === 'AbortError') return;
          throw error;
        }
        continue;
      }
      if (reservation.status === 'suppressed' || reservation.status === 'stale-job') continue;
      if (reservation.status === 'expired') {
        this.store.setCampaignState(campaignId, 'expired', 'Campaign capability expired before the next delivery reservation');
        this.capabilities.delete(campaignId);
        return;
      }
      if (reservation.status === 'blocked') {
        this.store.setCampaignState(campaignId, 'paused', reservation.reason);
        this.capabilities.delete(campaignId);
        return;
      }
      if (reservation.status === 'daily-limit') {
        // Now that each job carries its own class, the stop has to carry the
        // same scope. The account ceiling is exhausted for everybody; the cold
        // ceiling is exhausted only for work that spends it, and a campaign of
        // bots has no business being stopped by it.
        if (reservation.scope === 'cold') {
          this.store.setCampaignState(
            campaignId,
            'paused',
            `Hard daily limit of ${reservation.limit} first-contact messages reached`,
          );
          this.capabilities.delete(campaignId);
          return;
        }
        this.store.pauseAllRunning(
          this.options.expectedOwnerId,
          `Hard account-wide daily limit of ${reservation.limit} attempts reached`,
        );
        this.abandonActiveWork();
        return;
      }
      if (reservation.status === 'not-running') {
        this.capabilities.delete(campaignId);
        return;
      }

      const reservedJob = reservation.job;
      if (!reservedJob) throw new Error('Campaign reservation returned no job');
      const slot = { id: campaignId, ordinal: reservedJob.ordinal };
      attemptsSinceOwnerCheck++;

      let sent: { id: number };
      // Only the Telegram request itself is inside this try: a failure to
      // record a delivery that did happen must never be mistaken for a
      // delivery whose outcome is unknown.
      try {
        const sendController = new AbortController();
        sent = await withTimeout(
          this.policy.sendReservedText(Number(reservedJob.peer_id), reservedJob.text, {
            abortSignal: sendController.signal,
          }),
          this.options.sendTimeoutMs ?? SEND_TIMEOUT_MS,
          () => sendController.abort(),
        );
      } catch (error) {
        const message = publicError(error);
        this.policy.recordSend({
          action: 'campaign_send',
          target,
          rateClass,
          result: 'error',
          text: reservedJob.text,
          error,
          campaignId,
        });
        const blockedUntil = floodWaitDeadline(error);
        if (blockedUntil !== null) {
          this.policy.settleFloodWait(reservation, slot, error, blockedUntil);
          this.abandonActiveWork();
          return;
        }

        if (isDefinitiveDeliveryFailure(error)) {
          this.policy.settleFailed(reservation, slot, error);
          consecutiveFailures++;
          if (consecutiveFailures >= campaign.max_consecutive_failures) {
            this.store.setCampaignState(campaignId, 'paused', `${consecutiveFailures} consecutive definitive delivery failures`);
            this.capabilities.delete(campaignId);
            return;
          }
          continue;
        }

        this.policy.settleAmbiguous(reservation, slot, message);
        this.abandonActiveWork();
        return;
      }

      this.policy.settleSent(reservation, slot, Number(sent.id));
      this.policy.noteDelivered(target);
      this.policy.recordSend({
        action: 'campaign_send',
        target,
        rateClass,
        result: 'ok',
        text: reservedJob.text,
        messageId: Number(sent.id),
        campaignId,
      });
      consecutiveFailures = 0;
    }
  }
}
