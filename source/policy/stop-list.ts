import type { ConfiguredStopList } from '../config.js';
import type { DeliveryStore } from '../store/delivery-store.js';
import { chatIdVariants, normalizeUsername, type ChatTarget } from './types.js';

/**
 * The chats the owner closed off from his agents (DESIGN §8, §6.6).
 *
 * The effective list is the union of two sources: `stopList` in config.json,
 * which only the owner edits by hand, and the durable `suppressed_recipients`
 * table. There is no tool that adds to either — an agent that could extend its
 * own stop list would make the list mean nothing.
 */
export class StopList {
  private readonly chatIds: ReadonlySet<string>;
  private readonly usernames: ReadonlySet<string>;

  constructor(
    configured: ConfiguredStopList,
    private readonly store: Pick<DeliveryStore, 'isSuppressed'>,
    private readonly ownerId: string,
  ) {
    const chatIds = new Set<string>();
    for (const entry of configured.chatIds) {
      for (const variant of chatIdVariants(entry)) chatIds.add(variant);
    }
    const usernames = new Set<string>();
    for (const entry of configured.usernames) {
      const normalized = normalizeUsername(entry);
      if (normalized) usernames.add(normalized);
    }
    this.chatIds = chatIds;
    this.usernames = usernames;
  }

  /** Config-side ids only; handed to the store so a reservation can recheck them inside its transaction. */
  get configuredChatIds(): ReadonlySet<string> {
    return this.chatIds;
  }

  contains(target: ChatTarget | null | undefined): boolean {
    if (!target) return false;
    const username = normalizeUsername(target.username);
    if (username !== null && this.usernames.has(username)) return true;
    for (const variant of chatIdVariants(target.id)) {
      if (this.chatIds.has(variant)) return true;
      if (this.store.isSuppressed(this.ownerId, variant)) return true;
    }
    return false;
  }
}
