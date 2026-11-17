import type { TelegramClient } from '@mtcute/bun';
import { chatIdVariants, normalizeUsername, type ChatTarget } from './types.js';

const DEFAULT_TTL_MS = 60_000;
const MAX_DIALOGS = 5_000;

interface DialogSnapshot {
  at: number;
  ids: Set<string>;
  usernames: Set<string>;
}

/**
 * "Does a dialog with this peer already exist?" — the single question that
 * separates `soft` from `cold` (DESIGN §5.1).
 *
 * `iterDialogs` is the reliable answer and an expensive one, so the enumeration
 * is kept in process memory for a minute and dropped after a delivery into a
 * chat it did not contain.
 */
export class DialogCache {
  private snapshot: DialogSnapshot | null = null;

  constructor(
    private readonly client: TelegramClient,
    private readonly ttlMs: number = DEFAULT_TTL_MS,
    private readonly now: () => number = Date.now,
  ) {}

  invalidate(): void {
    this.snapshot = null;
  }

  /** True while the next lookup can be answered without a Telegram request. */
  isFresh(): boolean {
    return this.snapshot !== null && this.now() - this.snapshot.at < this.ttlMs;
  }

  /** Refreshes the enumeration when it is missing or older than the TTL. */
  async has(target: ChatTarget): Promise<boolean> {
    const snapshot = await this.load();
    return this.lookup(snapshot, target);
  }

  /**
   * Called after a successful delivery: if the recipient was not in the
   * enumeration, a dialog with it exists now and the snapshot is stale.
   */
  noteDelivered(target: ChatTarget): void {
    if (this.snapshot === null) return;
    if (!this.lookup(this.snapshot, target)) this.invalidate();
  }

  private async load(): Promise<DialogSnapshot> {
    const at = this.now();
    if (this.snapshot !== null && at - this.snapshot.at < this.ttlMs) return this.snapshot;

    const ids = new Set<string>();
    const usernames = new Set<string>();
    let count = 0;
    for await (const dialog of this.client.iterDialogs()) {
      const peer = dialog.peer as { id?: unknown; username?: unknown };
      for (const variant of chatIdVariants(peer.id as string | number | bigint | null)) ids.add(variant);
      const username = normalizeUsername(peer.username as string | null);
      if (username) usernames.add(username);
      if (++count >= MAX_DIALOGS) break;
    }
    this.snapshot = { at, ids, usernames };
    return this.snapshot;
  }

  private lookup(snapshot: DialogSnapshot, target: ChatTarget): boolean {
    const username = normalizeUsername(target.username);
    if (username !== null && snapshot.usernames.has(username)) return true;
    for (const variant of chatIdVariants(target.id)) {
      if (snapshot.ids.has(variant)) return true;
    }
    return false;
  }
}
