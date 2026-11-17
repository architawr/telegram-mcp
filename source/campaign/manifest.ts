import { createHash, randomUUID } from 'node:crypto';
import type { TelegramClient } from '@mtcute/bun';
import type {
  CampaignManifest,
  CampaignPrepareInput,
  ResolvedCampaignJob,
} from './types.js';

const MAX_TEXT_LENGTH = 4096;
const MAX_LABEL_LENGTH = 160;
const MAX_REFERENCE_LENGTH = 160;

export function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/**
 * The canonical form a build before stage 5 hashed: same fields, no `isBot`.
 * Kept for one reason only — to tell a manifest frozen by that build apart from
 * a tampered one, so the owner is told to prepare the campaign again instead of
 * being told somebody rewrote his recipients.
 */
export function isPreStage5Manifest(manifest: CampaignManifest, storedHash: string): boolean {
  const legacy = JSON.parse(canonicalManifestJson(manifest));
  legacy.jobs = legacy.jobs.map((job: Record<string, unknown>) => {
    const { isBot, ...rest } = job;
    return rest;
  });
  return sha256(JSON.stringify(legacy)) === storedHash;
}

export function canonicalManifestJson(manifest: CampaignManifest): string {
  return JSON.stringify({
    ownerId: manifest.ownerId,
    name: manifest.name,
    purpose: manifest.purpose,
    consentBasis: manifest.consentBasis,
    expiresInMinutes: manifest.expiresInMinutes,
    minIntervalMs: manifest.minIntervalMs,
    maxConsecutiveFailures: manifest.maxConsecutiveFailures,
    jobs: manifest.jobs.map((job) => ({
      ordinal: job.ordinal,
      peerId: job.peerId,
      username: job.username,
      displayName: job.displayName,
      reference: job.reference,
      text: job.text,
      payloadHash: job.payloadHash,
      // `isBot` is hashed with the rest of the job on purpose: it now chooses
      // the pace class this delivery is charged to, and a frozen manifest whose
      // pacing could be rewritten underneath it would be frozen only in part.
      isBot: job.isBot,
    })),
  });
}

function requireTrimmedString(value: unknown, field: string, min: number, max: number): string {
  if (typeof value !== 'string') {
    throw new Error(`${field} must be a string`);
  }
  const result = value.trim();
  if (result.length < min || result.length > max) {
    throw new Error(`${field} must contain ${min}-${max} characters`);
  }
  if (/\0/.test(result)) {
    throw new Error(`${field} contains a forbidden NUL character`);
  }
  return result;
}

function requireInteger(value: unknown, field: string, fallback: number, min: number, max: number): number {
  const result = value === undefined ? fallback : value;
  if (typeof result !== 'number' || !Number.isInteger(result) || result < min || result > max) {
    throw new Error(`${field} must be an integer between ${min} and ${max}`);
  }
  return result;
}

function normalizePeerLookup(chatId: unknown): string | number {
  if (typeof chatId !== 'string') {
    throw new Error('Every job.chatId must be a string containing a numeric user ID or @username');
  }
  const trimmed = chatId.trim();
  if (/^[1-9]\d{0,15}$/.test(trimmed)) {
    const numeric = Number(trimmed);
    if (!Number.isSafeInteger(numeric)) {
      throw new Error(`Telegram user ID is outside JavaScript's safe integer range: ${trimmed}`);
    }
    return numeric;
  }
  if (/^@[A-Za-z0-9_]{5,32}$/.test(trimmed)) {
    return trimmed.slice(1);
  }
  throw new Error(`Invalid recipient ${JSON.stringify(trimmed)}. Campaigns accept only positive numeric user IDs or @usernames; groups and channels are blocked.`);
}

/**
 * DESIGN §6.4. Bots are ordinary campaign recipients since stage 5 — talking to
 * one is daily work and spams nobody. Groups and channels stay blocked: bulk
 * delivery into a chat serves no scenario, and `messages_sendText` can still
 * write to one.
 */
function requireCampaignRecipient(peer: any, requested: unknown): void {
  if (peer.type !== 'user') {
    throw new Error(`Recipient ${JSON.stringify(requested)} is a group or channel. Campaigns deliver only to private users and bots.`);
  }
}

function validateMessageText(value: unknown, index: number): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > MAX_TEXT_LENGTH) {
    throw new Error(`jobs[${index}].text must contain 1-${MAX_TEXT_LENGTH} characters`);
  }
  if (/\0/.test(value)) {
    throw new Error(`jobs[${index}].text contains a forbidden NUL character`);
  }
  return value;
}

function validateReference(value: unknown, index: number): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw new Error(`jobs[${index}].reference must be a string when provided`);
  }
  const reference = value.trim();
  if (reference.length === 0) return null;
  if (reference.length > MAX_REFERENCE_LENGTH || /\0/.test(reference)) {
    throw new Error(`jobs[${index}].reference must contain 1-${MAX_REFERENCE_LENGTH} characters without NUL`);
  }
  return reference;
}

export async function buildManifest(
  client: TelegramClient,
  ownerId: string,
  raw: CampaignPrepareInput,
  hardMaxJobs: number,
  beforeRpc?: () => void,
): Promise<{ id: string; manifest: CampaignManifest; manifestHash: string }> {
  const name = requireTrimmedString(raw.name, 'name', 3, 120);
  const purpose = requireTrimmedString(raw.purpose, 'purpose', 10, 500);
  const consentBasis = requireTrimmedString(raw.consentBasis, 'consentBasis', 10, 500);
  const expiresInMinutes = requireInteger(raw.expiresInMinutes, 'expiresInMinutes', 120, 5, 480);
  const minIntervalMs = requireInteger(raw.minIntervalMs, 'minIntervalMs', 3000, 1500, 60000);
  const maxConsecutiveFailures = requireInteger(
    raw.maxConsecutiveFailures,
    'maxConsecutiveFailures',
    3,
    1,
    20,
  );

  if (!Array.isArray(raw.jobs) || raw.jobs.length === 0 || raw.jobs.length > hardMaxJobs) {
    throw new Error(`jobs must contain 1-${hardMaxJobs} recipients`);
  }

  const lookups = raw.jobs.map((job) => normalizePeerLookup(job?.chatId));
  const texts = raw.jobs.map((job, index) => validateMessageText(job?.text, index));
  const peers: any[] = [];

  for (let offset = 0; offset < lookups.length; offset += 50) {
    const chunk = lookups.slice(offset, offset + 50);
    beforeRpc?.();
    const resolved = await client.getPeers(chunk);
    peers.push(...resolved);
  }

  const seen = new Set<string>();
  const jobs: ResolvedCampaignJob[] = [];

  for (let index = 0; index < peers.length; index++) {
    const peer = peers[index];
    if (!peer) {
      throw new Error(`Recipient ${JSON.stringify(raw.jobs[index]?.chatId)} could not be resolved by this Telegram account`);
    }
    requireCampaignRecipient(peer, raw.jobs[index]?.chatId);

    const peerId = String(peer.id);
    if (!/^[1-9]\d{0,15}$/.test(peerId) || !Number.isSafeInteger(Number(peerId))) {
      throw new Error(`Resolved recipient has an invalid user ID: ${peerId}`);
    }
    if (seen.has(peerId)) {
      throw new Error(`Recipient ${peerId} occurs more than once; one campaign may send at most one message per recipient`);
    }
    seen.add(peerId);

    const text = texts[index]!;
    const displayName = String(peer.displayName || peer.username || `User ${peerId}`).slice(0, MAX_LABEL_LENGTH);
    const reference = validateReference(raw.jobs[index]?.reference, index);

    jobs.push({
      ordinal: index,
      peerId,
      username: peer.username ? String(peer.username) : null,
      displayName,
      reference,
      text,
      payloadHash: sha256(`${peerId}\0${text}`),
      isBot: peer.isBot === true,
    });
  }

  const manifest: CampaignManifest = {
    ownerId,
    name,
    purpose,
    consentBasis,
    expiresInMinutes,
    minIntervalMs,
    maxConsecutiveFailures,
    jobs,
  };

  return {
    id: randomUUID(),
    manifest,
    manifestHash: sha256(canonicalManifestJson(manifest)),
  };
}
