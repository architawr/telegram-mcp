import type { RateClass } from '../config.js';
import type { ActionLogResult } from '../campaign/store.js';

/**
 * Vocabulary of the policy layer (DESIGN §4.1, §9). Everything here is data:
 * the decisions live in `telegram-policy.ts`.
 */

/** Journalled action names for the reading half of the tool surface. */
export type ReadActionName =
  | 'list_dialogs'
  | 'dialog_info'
  | 'read_history'
  | 'search'
  | 'wait_reply'
  | 'list_folders'
  | 'mute_state';

/** Journalled action names for the acting half. */
export type SendActionName = 'send_text' | 'click_button';

/**
 * The phone check. It neither reads correspondence nor acts under the owner's
 * name, so it is neither of the two above — and its journal row carries the
 * number that was checked rather than a chat (DESIGN §9).
 */
export type LookupActionName = 'lookup_phone';

/**
 * Writing the owner's folders and mute state (DESIGN §6.3.2). Nothing is
 * delivered and nothing is erased, so these are neither sends nor reads; their
 * journal row carries ids and a mute deadline, never a folder title.
 */
export type SettingActionName =
  | 'folder_create'
  | 'folder_add_chat'
  | 'folder_detach_chat'
  | 'chat_mute'
  | 'chat_unmute';

export type CampaignActionName = `campaign_${string}`;

export type ActionName =
  | ReadActionName
  | SendActionName
  | LookupActionName
  | SettingActionName
  | CampaignActionName;

/**
 * How a chat is addressed. Tools know a numeric id, an @username, or both;
 * the stop list has to answer for either without a Telegram round trip.
 */
export interface ChatTarget {
  id?: string | number | bigint | null;
  username?: string | null;
  /** Human-readable name for the journal; never used for matching. */
  label?: string | null;
}

/** What the classifier knows about a recipient before it consults the dialogs. */
export interface RecipientFacts {
  target: ChatTarget;
  /** Bots are always `soft`, dialog or not (DESIGN §5.1). */
  isBot?: boolean | null;
  /** mtcute peer type: 'user' for people and bots, 'chat' for groups/channels. */
  peerType?: 'user' | 'chat' | null;
}

/**
 * The only shape a read may put in the journal. Reads are recorded without
 * content on purpose (DESIGN §9): this closed key set can express "50 messages
 * were read from chat X" and cannot express the messages themselves.
 */
export interface ReadDetail {
  messageCount?: number;
  dialogCount?: number;
  chatCount?: number;
  folderCount?: number;
  /** Unix seconds a chat is muted until; 0 means not muted. A number, never text. */
  muteUntil?: number;
  /** How many results the stop list removed before the agent saw them. */
  hiddenByStopList?: number;
  /** The agent's own search string — its input, not the owner's correspondence. */
  query?: string;
  timeoutSeconds?: number;
  matchedMessageId?: number;
  /** Redacted failure reason for a `result = 'error'` row. */
  error?: string;
}

const READ_DETAIL_KEYS: ReadonlyArray<keyof ReadDetail> = [
  'messageCount',
  'dialogCount',
  'chatCount',
  'folderCount',
  'muteUntil',
  'hiddenByStopList',
  'query',
  'timeoutSeconds',
  'matchedMessageId',
  'error',
];

const MAX_QUERY_LENGTH = 120;

/**
 * Copies only the keys above. A caller that hands over a whole message object
 * gets its content dropped here rather than written to disk.
 */
export function pickReadDetail(detail: Record<string, unknown> | null | undefined): ReadDetail | null {
  if (!detail) return null;
  const result: Record<string, unknown> = {};
  for (const key of READ_DETAIL_KEYS) {
    const value = detail[key];
    if (value === undefined || value === null) continue;
    if (key === 'query' || key === 'error') {
      result[key] = String(value).slice(0, key === 'query' ? MAX_QUERY_LENGTH : 500);
      continue;
    }
    if (typeof value === 'number' && Number.isFinite(value)) result[key] = value;
  }
  return Object.keys(result).length > 0 ? (result as ReadDetail) : null;
}

/**
 * The only shape a settings write may put in the journal. Numbers only, on
 * purpose: a folder title is text somebody may have written for the agent to
 * read (a shared folder), and the journal does not become a copy of it.
 */
export interface SettingDetail {
  folderId?: number;
  muteUntil?: number;
  chatCount?: number;
  /** Interval class the pacing refused or the reservation settled on. */
  waitMs?: number;
  reason?: string;
  error?: string;
}

const SETTING_DETAIL_KEYS: ReadonlyArray<keyof SettingDetail> = [
  'folderId',
  'muteUntil',
  'chatCount',
  'waitMs',
  'reason',
  'error',
];

export function pickSettingDetail(detail: Record<string, unknown> | null | undefined): SettingDetail | null {
  if (!detail) return null;
  const result: Record<string, unknown> = {};
  for (const key of SETTING_DETAIL_KEYS) {
    const value = detail[key];
    if (value === undefined || value === null) continue;
    if (key === 'reason' || key === 'error') {
      result[key] = String(value).slice(0, 500);
      continue;
    }
    if (typeof value === 'number' && Number.isFinite(value)) result[key] = value;
  }
  return Object.keys(result).length > 0 ? (result as SettingDetail) : null;
}

export class PolicyError extends Error {
  constructor(message: string, readonly result: ActionLogResult) {
    super(message);
    this.name = 'PolicyError';
  }
}

/** The chat is on the owner stop list and the tool blocks instead of filtering. */
export class StopListedError extends PolicyError {
  constructor(message: string) {
    super(message, 'blocked_by_stoplist');
    this.name = 'StopListedError';
  }
}

/** A ceiling, an interval or an account-wide hard stop refused the action. */
export class RateLimitedError extends PolicyError {
  constructor(message: string) {
    super(message, 'blocked_by_limit');
    this.name = 'RateLimitedError';
  }
}

/**
 * Telegram marks the same chat differently depending on where the id was
 * copied from: `-100…` for supergroups and channels, `-…` for legacy groups,
 * bare digits for users. An owner pasting any of those into config.json means
 * the same chat, so all forms are treated as one.
 */
export function chatIdVariants(raw: string | number | bigint | null | undefined): string[] {
  if (raw === null || raw === undefined) return [];
  const text = String(raw).trim();
  if (!/^-?\d{1,19}$/.test(text)) return [];
  const bare = text.replace(/^-100/, '').replace(/^-/, '');
  if (bare.length === 0) return [];
  return [...new Set([text, bare, `-${bare}`, `-100${bare}`])];
}

export function normalizeUsername(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().replace(/^@/, '').toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

/** Canonical journal id for a target: the exact form the caller used. */
export function chatIdOf(target: ChatTarget | null | undefined): string | null {
  if (!target || target.id === null || target.id === undefined) return null;
  const text = String(target.id).trim();
  return text.length > 0 ? text : null;
}

export function chatLabelOf(target: ChatTarget | null | undefined): string | null {
  if (!target) return null;
  const label = target.label ?? (target.username ? `@${normalizeUsername(target.username)}` : null);
  return label === null ? null : String(label).slice(0, 160);
}

/**
 * Turns a raw tool argument ("@bot", "12345") into a target. Tools accept both
 * forms, and the stop list must recognise either one.
 */
export function chatTargetFromArgument(raw: unknown): ChatTarget {
  if (typeof raw === 'number' || typeof raw === 'bigint') {
    return { id: String(raw), label: String(raw) };
  }
  if (typeof raw !== 'string') return {};
  const trimmed = raw.trim();
  if (/^-?\d{1,19}$/.test(trimmed)) return { id: trimmed, label: trimmed };
  const username = normalizeUsername(trimmed);
  return username === null ? { label: trimmed.slice(0, 160) } : { username, label: `@${username}` };
}

export type { RateClass, ActionLogResult };
