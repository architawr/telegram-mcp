import type { RateLimitPolicy } from '../config.js';
import type { DeliveryStore } from '../store/delivery-store.js';
import type { TelegramPolicy } from './telegram-policy.js';

export interface AccountStatusOptions {
  policy: TelegramPolicy;
  store: DeliveryStore;
  limits: RateLimitPolicy;
  expectedOwnerId: string;
  ownerUsername: string | null;
  ownerDisplayName: string | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** What the two `telegram_*` tools report: who is connected, and what is left. */
export class AccountStatus {
  constructor(private readonly options: AccountStatusOptions) {}

  /** Asks Telegram who is signed in, and fails closed on any other account. */
  async authorizationStatus(): Promise<Record<string, unknown>> {
    const { expectedOwnerId, ownerUsername, ownerDisplayName, policy } = this.options;
    // `getMe` persists a FLOOD_WAIT it meets as the account-wide hard stop.
    const user = await policy.getMe();
    if (String(user.id) !== expectedOwnerId) {
      throw new Error(
        `Telegram account mismatch: expected ${expectedOwnerId}, connected ${String(user.id)}. All outbound actions are blocked.`,
      );
    }
    return {
      connected: true,
      ownerAuthorized: true,
      account: { id: expectedOwnerId, username: ownerUsername, displayName: ownerDisplayName },
      secretsExposed: false,
      expectedOwnerId,
      // This is the first thing every agent calls, so it has to describe the
      // build it is running in. Saying outbound actions are off sends an agent
      // away from work it is meant to do.
      directOutboundActionsEnabled: true,
      outboundPolicy:
        'messages_sendText and messages_clickInlineButton pass the policy layer: owner stop list, a pace class with its own daily ceiling, and an append-only journal that keeps a send with its exact text. No confirmation argument exists.',
    };
  }

  /** Local state only: it must stay answerable during a FLOOD_WAIT. */
  integrityStatus(): Record<string, unknown> {
    const { store, limits, expectedOwnerId } = this.options;
    const since = Date.now() - DAY_MS;
    return {
      databaseIntegrity: store.integrityCheck(),
      expectedOwnerId,
      limits,
      attemptsLast24Hours: store.countAttemptedSince(since, expectedOwnerId),
      coldAttemptsLast24Hours: store.countAttemptedSince(since, expectedOwnerId, 'cold'),
      lookupAttemptsLast24Hours: store.countAttemptedSince(since, expectedOwnerId, 'lookup'),
      settingsAttemptsLast24Hours: store.countAttemptedSince(since, expectedOwnerId, 'settings'),
      accountDeliveryControl: store.getGlobalDeliveryControl(expectedOwnerId),
    };
  }
}
