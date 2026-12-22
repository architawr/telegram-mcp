import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';

export const MAX_MEDIA_BYTES = 100 * 1024 * 1024;
const MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
const RETENTION_MS = 24 * 60 * 60 * 1000;
const ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;

/** `incoming` was downloaded from Telegram; `outgoing` was uploaded by an agent. */
export type MediaDirection = 'incoming' | 'outgoing';

export interface MediaRecord {
  id: string;
  direction: MediaDirection;
  name: string;
  mime: string;
  createdAt: number;
}

export interface StoredMedia extends MediaRecord {
  path: string;
  size: number;
  expiresAt: number;
}

/**
 * Files on their way between Telegram and an agent. Names on disk are random
 * ids, never the sender's file name, and everything is deleted after a day.
 *
 * Only a file an agent uploaded can be sent. There is no way to name a path on
 * this machine, so a misled agent cannot mail out a key or a session file.
 */
export class MediaStore {
  constructor(readonly directory: string, private readonly now: () => number = Date.now) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    this.sweep();
  }

  /** Reserves an id and a path. Nothing is visible until `commit`. */
  allocate(): { id: string; path: string } {
    this.sweep();
    if (this.totalBytes() > MAX_TOTAL_BYTES) {
      throw new Error('The media folder is full; files are deleted a day after they arrive');
    }
    const id = randomBytes(16).toString('base64url');
    return { id, path: this.dataPath(id) };
  }

  commit(id: string, details: { direction: MediaDirection; name: string; mime: string }): StoredMedia {
    const record: MediaRecord = {
      id,
      direction: details.direction,
      name: safeFileName(details.name),
      mime: safeMime(details.mime),
      createdAt: this.now(),
    };
    chmodSync(this.dataPath(id), 0o600);
    writeFileSync(this.recordPath(id), JSON.stringify(record), { mode: 0o600 });
    return this.get(id)!;
  }

  get(id: unknown): StoredMedia | null {
    if (typeof id !== 'string' || !ID_PATTERN.test(id)) return null;
    if (!existsSync(this.recordPath(id)) || !existsSync(this.dataPath(id))) return null;
    const record = JSON.parse(readFileSync(this.recordPath(id), 'utf8')) as MediaRecord;
    const expiresAt = record.createdAt + RETENTION_MS;
    if (expiresAt <= this.now()) return null;
    return { ...record, path: this.dataPath(id), size: statSync(this.dataPath(id)).size, expiresAt };
  }

  discard(id: string): void {
    if (!ID_PATTERN.test(id)) return;
    rmSync(this.dataPath(id), { force: true });
    rmSync(this.recordPath(id), { force: true });
  }

  sweep(): void {
    for (const file of readdirSync(this.directory)) {
      const full = path.join(this.directory, file);
      const stat = statSync(full, { throwIfNoEntry: false });
      if (stat?.isFile() && stat.mtimeMs + RETENTION_MS <= this.now()) rmSync(full, { force: true });
    }
  }

  private totalBytes(): number {
    return readdirSync(this.directory)
      .reduce((sum, file) => sum + (statSync(path.join(this.directory, file), { throwIfNoEntry: false })?.size ?? 0), 0);
  }

  private dataPath(id: string): string { return path.join(this.directory, `${id}.bin`); }
  private recordPath(id: string): string { return path.join(this.directory, `${id}.json`); }
}

/** What the media tools need: the files, and how an agent reaches them. */
export interface MediaAccess {
  store: MediaStore;
  /** Base URL of the HTTP endpoint; null when agents share this machine's disk. */
  publicUrl: string | null;
}

export function safeFileName(value: unknown): string {
  const name = String(value ?? '')
    .normalize('NFC')
    .replace(/[\\/]/g, '_')
    .replace(/[\p{Cc}\p{Cf}"<>]/gu, '')
    .replace(/^\.+/, '')
    .trim();
  return [...name].slice(0, 120).join('') || 'file';
}

export function safeMime(value: unknown): string {
  const mime = String(value ?? '').split(';')[0]!.trim().toLowerCase();
  return /^[a-z0-9.+-]{1,60}\/[a-z0-9.+-]{1,80}$/.test(mime) ? mime : 'application/octet-stream';
}

/** Recognises an image by its bytes; a declared type is only a claim. */
export function imageMime(head: Uint8Array): string | null {
  const ascii = (from: number, to: number) => String.fromCharCode(...head.subarray(from, to));
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg';
  if (head[0] === 0x89 && ascii(1, 4) === 'PNG') return 'image/png';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/**
 * Whole seconds of an OGG/Opus recording, or null when it is something else.
 * Telegram shows a voice note only in that format, and the last page's granule
 * position is the length at Opus' fixed 48 kHz.
 */
export function opusSeconds(bytes: Uint8Array): number | null {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buffer.toString('latin1', 0, 4) !== 'OggS') return null;
  if (!buffer.subarray(0, 256).includes('OpusHead')) return null;
  const last = buffer.lastIndexOf('OggS');
  if (last < 0 || last + 14 > buffer.length) return null;
  const samples = buffer.readBigInt64LE(last + 6);
  return samples > 0n ? Math.max(1, Math.round(Number(samples) / 48_000)) : null;
}
