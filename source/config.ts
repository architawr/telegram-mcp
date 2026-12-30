import { ENFORCES_POSIX_MODES } from './platform.js';
import * as path from 'node:path';
import process from 'node:process';
import { lstatSync, mkdirSync, readFileSync } from 'node:fs';

/**
 * Installation-local configuration. Everything that used to be baked into
 * launcher.sh — the owner account, the credential paths, the delivery limits —
 * lives here, so the installation directory can be copied to another machine or
 * repointed at another account without touching code.
 */

/**
 * Pace class of one Telegram delivery (DESIGN §5.1). `cold` is the first
 * message to a user this account has no dialog with; everything else is `soft`.
 */
export type DeliveryRateClass = 'soft' | 'cold';

/**
 * Every class the limiter knows. `lookup` sends nothing — it is a phone-number
 * check — but it is the most ban-prone request this build makes, so it gets a
 * budget of its own rather than sharing the delivery classes.
 */
export type RateClass = DeliveryRateClass | 'lookup' | 'settings';

export interface RateClassLimits {
  /** Minimum account-wide delay before the next attempt of this class. */
  minIntervalMs: number;
  /** Rolling 24h ceiling for this class. */
  dailyMax: number;
}

/**
 * The pace classes. `soft.dailyMax` doubles as the account-wide ceiling: a cold
 * delivery or a lookup consumes both it and its own class ceiling (DESIGN §5.2).
 */
export interface RateLimitPolicy {
  soft: RateClassLimits;
  cold: RateClassLimits;
  lookup: RateClassLimits;
  /** Writing folders and mute state: nothing is delivered or erased (DESIGN §6.3.2). */
  settings: RateClassLimits;
}

/**
 * What `limits.lookup` is when config.json does not carry it. An installation
 * written before phone lookup existed has no such section, and refusing to start
 * over a key the owner never had the chance to write would take his account
 * offline for a capability he did not ask for.
 */
export const DEFAULT_LOOKUP_LIMITS: RateClassLimits = { minIntervalMs: 5_000, dailyMax: 100 };

/**
 * Same reasoning for `limits.settings`: an installation written before folders
 * and mute existed must keep starting. A softer pace than a lookup, because a
 * folder write neither delivers nor asks Telegram who anybody is — the ceiling
 * exists against a loop over every chat of the account (DESIGN §5.2).
 */
export const DEFAULT_SETTINGS_LIMITS: RateClassLimits = { minIntervalMs: 2_000, dailyMax: 200 };

export interface ConfiguredStopList {
  /** Normalized numeric chat IDs; group and channel IDs may be negative. */
  chatIds: string[];
  /** Normalized usernames: lower case, without the leading '@'. */
  usernames: string[];
}

/**
 * Serving agents on other machines. The endpoint listens on a Unix socket only;
 * `tailscale serve` is what puts it on the tailnet and says who is calling.
 */
export interface HttpConfig {
  socketPath: string;
  /** The address agents use, e.g. https://host.tailnet.ts.net:8443 */
  publicUrl: string;
  /** Tailscale logins allowed in; everybody else on the tailnet is refused. */
  allowedLogins: string[];
  /** Tailnet IPs of tagged nodes (no Tailscale-User-Login header) allowed in. */
  allowedTaggedIps: string[];
}

export interface TelegramMcpConfig {
  /** Absolute path of the configuration file this object was loaded from. */
  configPath: string;
  /** Directory every relative path in the file is resolved against. */
  configDirectory: string;
  ownerId: string;
  sessionPath: string;
  statePath: string;
  secrets: {
    apiIdFile: string;
    apiHashFile: string;
  };
  limits: RateLimitPolicy;
  stopList: ConfiguredStopList;
  http: HttpConfig | null;
}

export const CONFIG_PATH_VARIABLE = 'TELEGRAM_MCP_CONFIG';

const CONFIG_LABEL = 'Telegram MCP configuration';
const MAX_CONFIG_BYTES = 1024 * 1024;
const ROOT_KEYS = ['ownerId', 'sessionPath', 'statePath', 'secrets', 'limits', 'stopList', 'http'] as const;
const HTTP_KEYS = ['socketPath', 'publicUrl', 'allowedLogins', 'allowedTaggedIps'] as const;
const SECRET_KEYS = ['apiIdFile', 'apiHashFile'] as const;
// `maxCampaignRecipients` belonged to the campaigns 4.0 removed. It is accepted
// and ignored, so that a config.json written for 3.x keeps starting.
const LIMIT_KEYS = ['soft', 'cold', 'lookup', 'settings', 'maxCampaignRecipients'] as const;
const RATE_CLASS_KEYS = ['minIntervalMs', 'dailyMax'] as const;
const STOP_LIST_KEYS = ['chatIds', 'usernames'] as const;

// A pacing interval may be lowered but not switched off: the interval is the
// only thing standing between a runaway agent loop and a flood-limited account.
const MIN_INTERVAL_FLOOR_MS = 100;
const MIN_INTERVAL_CEILING_MS = 600_000;
const DAILY_MAX_CEILING = 100_000;

/**
 * The owner-protection invariant for every file this runtime trusts: a real
 * regular file rather than a symlink pointing elsewhere, owned by the account
 * running the server, and unreadable by group and other users.
 */
export function requireProtectedRegularFile(filePath: string, label: string): string {
  const resolved = path.resolve(filePath);
  const stat = statProtectedPath(resolved, label);
  if (stat.isSymbolicLink()) {
    throw new Error(`${label} must point directly to a regular file, not a symlink: ${resolved}`);
  }
  if (!stat.isFile()) {
    throw new Error(`${label} must be a regular file: ${resolved}`);
  }
  assertOwnedAndPrivate(stat, label, resolved);
  return resolved;
}

/**
 * Same invariant for a directory the runtime writes into. The directory is
 * created with mode 0700 when missing so a copied installation works before the
 * launcher ever runs.
 */
export function requireProtectedDirectory(directoryPath: string, label: string): string {
  const resolved = path.resolve(directoryPath);
  let stat = lstatSyncOrNull(resolved);
  if (stat === null) {
    try {
      mkdirSync(resolved, { recursive: true, mode: 0o700 });
    } catch (error) {
      throw new Error(`${label} could not be created: ${resolved} (${describe(error)})`);
    }
    stat = statProtectedPath(resolved, label);
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`${label} must be a real directory, not a symlink: ${resolved}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`${label} must be a directory: ${resolved}`);
  }
  assertOwnedAndPrivate(stat, label, resolved);
  return resolved;
}

/**
 * Reads a credential file under the protection invariant. The value is never
 * echoed back into an error message.
 */
export function readProtectedSecretFile(filePath: string, label: string): string {
  const resolved = requireProtectedRegularFile(filePath, label);
  const value = readFileSync(resolved, 'utf8').trim();
  if (!value) throw new Error(`${label} is empty: ${resolved}`);
  return value;
}

/**
 * Resolves the configuration path from the environment. The launcher sets this
 * variable to the config.json that sits next to the installation.
 */
export function configPathFromEnvironment(
  environment: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv,
): string {
  // `--config <path>` is how a host registration on Windows names the
  // installation (there is no launcher script there); it wins over the variable.
  const flag = argv.indexOf('--config');
  const fromFlag = flag >= 0 ? argv[flag + 1]?.trim() : undefined;
  if (flag >= 0 && !fromFlag) throw new Error('--config needs a path to config.json');
  const configured = fromFlag || environment[CONFIG_PATH_VARIABLE]?.trim();
  if (!configured) {
    throw new Error(`${CONFIG_PATH_VARIABLE} must point to the config.json of this installation`);
  }
  return path.resolve(configured);
}

/**
 * Parses and validates config.json. Relative paths inside it are resolved
 * against the directory of the configuration file itself — never against the
 * current working directory — so the installation directory stays relocatable.
 */
export function loadConfig(configPath: string): TelegramMcpConfig {
  const resolvedPath = requireProtectedRegularFile(configPath, CONFIG_LABEL);
  const raw = readFileSync(resolvedPath, 'utf8');
  if (raw.length > MAX_CONFIG_BYTES) {
    throw new Error(`${CONFIG_LABEL} ${resolvedPath} is larger than ${MAX_CONFIG_BYTES} bytes`);
  }

  let document: unknown;
  try {
    document = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${CONFIG_LABEL} ${resolvedPath} is not valid JSON: ${describe(error)}`);
  }

  try {
    return parseConfig(document, resolvedPath);
  } catch (error) {
    throw new Error(`${CONFIG_LABEL} ${resolvedPath} is invalid: ${describe(error)}`);
  }
}

function parseConfig(document: unknown, resolvedPath: string): TelegramMcpConfig {
  const root = requirePlainObject(document, 'the configuration');
  requireKnownKeys(root, ROOT_KEYS, '');
  const configDirectory = path.dirname(resolvedPath);

  const secrets = requirePlainObject(requirePresent(root.secrets, 'secrets'), 'secrets');
  requireKnownKeys(secrets, SECRET_KEYS, 'secrets.');

  const limits = requirePlainObject(requirePresent(root.limits, 'limits'), 'limits');
  requireKnownKeys(limits, LIMIT_KEYS, 'limits.');

  const stopList = requirePlainObject(requirePresent(root.stopList, 'stopList'), 'stopList');
  requireKnownKeys(stopList, STOP_LIST_KEYS, 'stopList.');

  return {
    configPath: resolvedPath,
    configDirectory,
    ownerId: requireOwnerId(root.ownerId),
    sessionPath: resolveConfiguredPath(configDirectory, root.sessionPath, 'sessionPath'),
    statePath: resolveConfiguredPath(configDirectory, root.statePath, 'statePath'),
    secrets: {
      apiIdFile: resolveConfiguredPath(configDirectory, secrets.apiIdFile, 'secrets.apiIdFile'),
      apiHashFile: resolveConfiguredPath(configDirectory, secrets.apiHashFile, 'secrets.apiHashFile'),
    },
    limits: {
      soft: requireRateClass(limits.soft, 'limits.soft'),
      cold: requireRateClass(limits.cold, 'limits.cold'),
      // Absent means the documented default, present means it is validated like
      // any other class — a typo inside it still fails loudly.
      lookup: limits.lookup === undefined
        ? { ...DEFAULT_LOOKUP_LIMITS }
        : requireRateClass(limits.lookup, 'limits.lookup'),
      settings: limits.settings === undefined
        ? { ...DEFAULT_SETTINGS_LIMITS }
        : requireRateClass(limits.settings, 'limits.settings'),
    },
    stopList: {
      chatIds: requireStopListChatIds(stopList.chatIds),
      usernames: requireStopListUsernames(stopList.usernames),
    },
    http: root.http === undefined ? null : requireHttp(root.http, configDirectory),
  };
}

function requireHttp(value: unknown, configDirectory: string): HttpConfig {
  const http = requirePlainObject(value, 'http');
  requireKnownKeys(http, HTTP_KEYS, 'http.');
  const url = typeof http.publicUrl === 'string' && URL.canParse(http.publicUrl) ? new URL(http.publicUrl) : null;
  if (!url || url.protocol !== 'https:' || url.origin !== http.publicUrl) {
    throw new Error('http.publicUrl must be an https origin without a path or a trailing slash');
  }
  const allowedLogins = requireArray(http.allowedLogins, 'http.allowedLogins').map((entry, index) => {
    if (typeof entry !== 'string' || !/^[^\s@]+@[^\s@]+$/.test(entry)) {
      throw new Error(`http.allowedLogins[${index}] must be a Tailscale login such as name@example.com`);
    }
    return entry.toLowerCase();
  });
  if (allowedLogins.length === 0) throw new Error('http.allowedLogins must name at least one login');
  const allowedTaggedIps =
    http.allowedTaggedIps === undefined
      ? []
      : requireArray(http.allowedTaggedIps, 'http.allowedTaggedIps').map((entry, index) => {
          const normalized = normalizeIpAddress(entry);
          if (!normalized) {
            throw new Error(`http.allowedTaggedIps[${index}] must be a valid IPv4 or IPv6 address`);
          }
          return normalized;
        });
  return {
    socketPath: resolveConfiguredPath(configDirectory, http.socketPath, 'http.socketPath'),
    publicUrl: url.origin,
    allowedLogins,
    allowedTaggedIps,
  };
}

function normalizeIpAddress(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(trimmed);
  if (ipv4) {
    const octets = ipv4.slice(1);
    if (octets.some((part) => (part.length > 1 && part.startsWith('0')) || Number(part) > 255)) {
      return null;
    }
    return trimmed;
  }
  if (trimmed.includes(':') && /^[0-9a-fA-F:.]+$/.test(trimmed) && URL.canParse(`http://[${trimmed}]/`)) {
    const host = new URL(`http://[${trimmed}]/`).hostname;
    if (host.startsWith('[') && host.endsWith(']')) return host.slice(1, -1).toLowerCase();
  }
  return null;
}

function requireRateClass(value: unknown, field: string): RateClassLimits {
  const rateClass = requirePlainObject(requirePresent(value, field), field);
  requireKnownKeys(rateClass, RATE_CLASS_KEYS, `${field}.`);
  return {
    minIntervalMs: requireInteger(
      rateClass.minIntervalMs,
      `${field}.minIntervalMs`,
      MIN_INTERVAL_FLOOR_MS,
      MIN_INTERVAL_CEILING_MS,
    ),
    dailyMax: requireInteger(rateClass.dailyMax, `${field}.dailyMax`, 1, DAILY_MAX_CEILING),
  };
}

function requireOwnerId(value: unknown): string {
  const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  if (typeof text !== 'string' || !/^[1-9]\d{0,15}$/.test(text.trim())) {
    throw new Error('ownerId must be the authorized account positive numeric Telegram user ID');
  }
  return text.trim();
}

function resolveConfiguredPath(configDirectory: string, value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${field} must be a non-empty path string`);
  }
  const raw = value.trim();
  if (/[\0\n\r]/.test(raw)) {
    throw new Error(`${field} must not contain NUL, CR or LF characters`);
  }
  // path.resolve keeps an absolute value as is and anchors a relative one to the
  // configuration directory, which is what makes the installation relocatable.
  return path.resolve(configDirectory, raw);
}

function requireStopListChatIds(value: unknown): string[] {
  const entries = requireArray(value, 'stopList.chatIds');
  const result: string[] = [];
  const seen = new Set<string>();
  entries.forEach((entry, index) => {
    const field = `stopList.chatIds[${index}]`;
    const text = typeof entry === 'number' && Number.isSafeInteger(entry) ? String(entry) : entry;
    if (typeof text !== 'string' || !/^-?[1-9]\d{0,18}$/.test(text.trim())) {
      throw new Error(`${field} must be a numeric chat ID; put @usernames in stopList.usernames`);
    }
    const normalized = text.trim();
    if (seen.has(normalized)) return;
    seen.add(normalized);
    result.push(normalized);
  });
  return result;
}

function requireStopListUsernames(value: unknown): string[] {
  const entries = requireArray(value, 'stopList.usernames');
  const result: string[] = [];
  const seen = new Set<string>();
  entries.forEach((entry, index) => {
    const field = `stopList.usernames[${index}]`;
    if (typeof entry !== 'string') {
      throw new Error(`${field} must be a string`);
    }
    const normalized = entry.trim().replace(/^@/, '').toLowerCase();
    if (!/^[a-z][a-z0-9_]{3,31}$/.test(normalized)) {
      throw new Error(`${field} must be a Telegram username of 4-32 characters starting with a letter`);
    }
    if (seen.has(normalized)) return;
    seen.add(normalized);
    result.push(normalized);
  });
  return result;
}

function requireArray(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new Error(`${field} must be an array`);
  }
  return value;
}

function requireInteger(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${field} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function requirePresent(value: unknown, field: string): unknown {
  if (value === undefined) {
    throw new Error(`${field} is missing`);
  }
  return value;
}

function requirePlainObject(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${field} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

// Unknown keys are refused instead of ignored: a typo in a security-relevant
// field such as "stoplist" must fail loudly, not silently disable it.
function requireKnownKeys(value: Record<string, unknown>, allowed: readonly string[], prefix: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new Error(`unknown configuration key ${JSON.stringify(prefix + key)}`);
    }
  }
}

function statProtectedPath(resolved: string, label: string) {
  const stat = lstatSyncOrNull(resolved);
  if (stat === null) {
    throw new Error(`${label} is missing or unreadable: ${resolved}`);
  }
  return stat;
}

function lstatSyncOrNull(resolved: string) {
  try {
    return lstatSync(resolved);
  } catch {
    return null;
  }
}

function assertOwnedAndPrivate(
  stat: { uid: number; mode: number },
  label: string,
  resolved: string,
): void {
  // Windows protects these files with the ACLs of the user profile instead.
  if (!ENFORCES_POSIX_MODES) return;
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new Error(`${label} must be owned by the current user: ${resolved}`);
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new Error(`${label} must not be accessible by group or other users: ${resolved}`);
  }
}

function describe(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 300);
}
