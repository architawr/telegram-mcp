import { removeTemporary, repoPath } from './support/platform.js';
import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { Database } from 'bun:sqlite';
import { tl, type TelegramClient } from '@mtcute/bun';
import type { ConfiguredStopList, RateLimitPolicy } from '../source/config.js';
import { CampaignStore } from '../source/campaign/store.js';
import { CampaignManager } from '../source/campaign/campaign-manager.js';
import { TelegramPolicy } from '../source/policy/telegram-policy.js';
import { StopList } from '../source/policy/stop-list.js';
import {
  chatTargetFromArgument,
  RateLimitedError,
  StopListedError,
} from '../source/policy/types.js';
import { handleToolCall } from '../source/tools/index.js';
import { handleDialogTools } from '../source/tools/dialog-tools.js';
import { handleMessageTools } from '../source/tools/message-tools.js';
import { handleWaitTools } from '../source/tools/wait-tools.js';

const OWNER_ID = '100200300';
const PROJECT_DIRECTORY = join(import.meta.dir, '..');
const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    removeTemporary(directory);
  }
});

function temporaryDatabase(): string {
  const directory = mkdtempSync(join(tmpdir(), 'telegram-mcp-policy-test-'));
  temporaryDirectories.push(directory);
  return join(directory, 'campaigns.sqlite');
}

const DEFAULT_LIMITS: RateLimitPolicy = {
  soft: { minIntervalMs: 1000, dailyMax: 1000 },
  cold: { minIntervalMs: 5000, dailyMax: 30 },
  lookup: { minIntervalMs: 5000, dailyMax: 100 }, settings: { minIntervalMs: 2000, dailyMax: 200 },
};

const NO_STOP_LIST: ConfiguredStopList = { chatIds: [], usernames: [] };

interface FakeDialog {
  id: number;
  username?: string | null;
}

function fakeClient(options: {
  dialogs?: FakeDialog[];
  dialogsError?: Error;
  ownerId?: number;
  getMeError?: Error;
} = {}) {
  const calls = { iterDialogs: 0, getMe: 0, sendText: 0 };
  const sent: Array<{ peerId: number; text: string }> = [];
  const client = {
    getMe: async () => {
      calls.getMe++;
      if (options.getMeError) throw options.getMeError;
      return { id: options.ownerId ?? Number(OWNER_ID), username: 'example_owner', displayName: 'Owner' };
    },
    getPeers: async (ids: Array<string | number>) => ids.map((id, index) => ({
      id: typeof id === 'number' ? id : 1000 + index,
      type: 'user',
      isBot: false,
      username: typeof id === 'string' ? id : `user${id}`,
      displayName: `Recipient ${id}`,
    })),
    sendText: async (peerId: number, text: string) => {
      calls.sendText++;
      sent.push({ peerId, text });
      return { id: 9000 + sent.length };
    },
    iterDialogs: async function* () {
      calls.iterDialogs++;
      if (options.dialogsError) throw options.dialogsError;
      for (const dialog of options.dialogs ?? []) {
        yield { peer: { id: dialog.id, username: dialog.username ?? null, type: 'user' } };
      }
    },
  };
  return { client: client as unknown as TelegramClient, calls, sent };
}

function policyFixture(options: {
  dialogs?: FakeDialog[];
  dialogsError?: Error;
  limits?: RateLimitPolicy;
  stopList?: ConfiguredStopList;
  now?: () => number;
} = {}) {
  const store = new CampaignStore(temporaryDatabase());
  const fake = fakeClient({
    ...(options.dialogs ? { dialogs: options.dialogs } : {}),
    ...(options.dialogsError ? { dialogsError: options.dialogsError } : {}),
  });
  const policy = new TelegramPolicy({
    client: fake.client,
    store,
    ownerId: OWNER_ID,
    limits: options.limits ?? DEFAULT_LIMITS,
    stopList: options.stopList ?? NO_STOP_LIST,
    ...(options.now ? { now: options.now } : {}),
  });
  return { store, policy, ...fake };
}

function reserveSend(
  policy: TelegramPolicy,
  peerId: string,
  rateClass: 'soft' | 'cold',
  now: number,
) {
  return policy.reserve({
    action: 'send_text',
    target: { id: peerId },
    peerId,
    rateClass,
    now,
  });
}

async function waitUntil(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(10);
  }
  throw new Error('Timed out waiting for condition');
}

describe('recipient classification', () => {
  test('bots and existing dialogs are soft, an unknown user is cold', async () => {
    const { policy } = policyFixture({ dialogs: [{ id: 555, username: 'friend' }] });

    expect(await policy.classifyRecipient({ target: { id: '555' } })).toBe('soft');
    expect(await policy.classifyRecipient({ target: { username: '@Friend' } })).toBe('soft');
    expect(await policy.classifyRecipient({ target: { id: '999' }, isBot: true })).toBe('soft');
    expect(await policy.classifyRecipient({ target: { id: '777' } })).toBe('cold');
  });

  test('a group or channel we are in is soft', async () => {
    const { policy } = policyFixture({ dialogs: [] });
    expect(await policy.classifyRecipient({ target: { id: '-1001234567890' }, peerType: 'chat' })).toBe('soft');
  });

  test('the dialog list is enumerated once per TTL and after a delivery to an unknown chat', async () => {
    let clock = 1_700_000_000_000;
    const { policy, calls } = policyFixture({
      dialogs: [{ id: 555, username: 'friend' }],
      now: () => clock,
    });

    expect(await policy.classifyRecipient({ target: { id: '555' } })).toBe('soft');
    expect(await policy.classifyRecipient({ target: { id: '777' } })).toBe('cold');
    expect(calls.iterDialogs).toBe(1);

    // A delivery to a chat the snapshot did not contain creates a dialog.
    policy.noteDelivered({ id: '777' });
    expect(await policy.classifyRecipient({ target: { id: '555' } })).toBe('soft');
    expect(calls.iterDialogs).toBe(2);

    clock += 61_000;
    expect(await policy.classifyRecipient({ target: { id: '555' } })).toBe('soft');
    expect(calls.iterDialogs).toBe(3);
  });

  test('an unusable dialog list classifies as cold rather than guessing soft', async () => {
    const { policy } = policyFixture({ dialogsError: new Error('dialogs unavailable') });
    expect(await policy.classifyRecipient({ target: { id: '555' } })).toBe('cold');
  });

  test('a FLOOD_WAIT while enumerating dialogs becomes the account-wide stop', async () => {
    const flood = tl.RpcError.fromTl({ errorCode: 420, errorMessage: 'FLOOD_WAIT_60' });
    const { policy, store } = policyFixture({ dialogsError: flood as unknown as Error });

    await expect(policy.classifyRecipient({ target: { id: '555' } })).rejects.toThrow('FLOOD_WAIT');
    expect(store.getGlobalDeliveryControl(OWNER_ID).blockedUntil).toBeGreaterThan(Date.now());
  });
});

describe('per-class limit accounting', () => {
  test('a cold delivery increases both counters and the 31st is refused with the account ceiling free', () => {
    const { policy, store } = policyFixture();
    let clock = 1_700_000_000_000;

    for (let index = 0; index < 30; index++) {
      const reservation = reserveSend(policy, String(500_000 + index), 'cold', clock);
      expect(reservation.status).toBe('reserved');
      if (reservation.status !== 'reserved') throw new Error('Expected reservation');
      policy.settleSent(reservation, null, 100 + index, clock);
      clock += DEFAULT_LIMITS.cold.minIntervalMs;
    }

    const since = clock - 24 * 60 * 60 * 1000;
    expect(store.countAttemptedSince(since, OWNER_ID)).toBe(30);
    expect(store.countAttemptedSince(since, OWNER_ID, 'cold')).toBe(30);
    expect(store.countAttemptedSince(since, OWNER_ID, 'soft')).toBe(0);

    const refused = reserveSend(policy, '600001', 'cold', clock);
    expect(refused.status).toBe('daily-limit');
    if (refused.status !== 'daily-limit') throw new Error('Expected the cold ceiling');
    expect(refused.scope).toBe('cold');
    expect(refused.limit).toBe(30);

    // The account-wide ceiling is nowhere near full, so a soft delivery passes.
    const soft = reserveSend(policy, '600002', 'soft', clock);
    expect(soft.status).toBe('reserved');
    if (soft.status !== 'reserved') throw new Error('Expected reservation');
    policy.settleSent(soft, null, 777, clock);
    expect(store.countAttemptedSince(since, OWNER_ID)).toBe(31);
    expect(store.countAttemptedSince(since, OWNER_ID, 'cold')).toBe(30);
  });

  test('the account-wide ceiling stops a soft delivery too', () => {
    const { policy } = policyFixture({
      limits: { soft: { minIntervalMs: 1000, dailyMax: 2 }, cold: { minIntervalMs: 5000, dailyMax: 30 }, lookup: { minIntervalMs: 5000, dailyMax: 100 }, settings: { minIntervalMs: 2000, dailyMax: 200 } },
    });
    let clock = 1_700_000_000_000;

    for (let index = 0; index < 2; index++) {
      const reservation = reserveSend(policy, String(700_000 + index), 'soft', clock);
      if (reservation.status !== 'reserved') throw new Error('Expected reservation');
      policy.settleSent(reservation, null, index, clock);
      clock += 1000;
    }

    const refused = reserveSend(policy, '700009', 'soft', clock);
    expect(refused.status).toBe('daily-limit');
    if (refused.status !== 'daily-limit') throw new Error('Expected the account ceiling');
    expect(refused.scope).toBe('account');
  });

  test('after a cold delivery even a soft one waits the cold interval', () => {
    const { policy } = policyFixture();
    const start = 1_700_000_000_000;

    const cold = reserveSend(policy, '800001', 'cold', start);
    if (cold.status !== 'reserved') throw new Error('Expected reservation');
    policy.settleSent(cold, null, 1, start);

    const tooEarly = reserveSend(policy, '800002', 'soft', start + 1000);
    expect(tooEarly.status).toBe('wait');
    if (tooEarly.status !== 'wait') throw new Error('Expected a wait');
    expect(tooEarly.waitMs).toBe(4000);
    expect(tooEarly.reason).toBe('account-rate');

    expect(reserveSend(policy, '800002', 'soft', start + 5000).status).toBe('reserved');
  });

  test('after a soft delivery the next one waits only the soft interval', () => {
    const { policy } = policyFixture();
    const start = 1_700_000_000_000;

    const soft = reserveSend(policy, '810001', 'soft', start);
    if (soft.status !== 'reserved') throw new Error('Expected reservation');
    policy.settleSent(soft, null, 1, start);

    expect(reserveSend(policy, '810002', 'soft', start + 1000).status).toBe('reserved');
  });
});

describe('stop list', () => {
  test('a stop-listed chat is refused for writing', () => {
    const { policy, store } = policyFixture({
      stopList: { chatIds: ['424242'], usernames: ['secretchat'] },
    });

    expect(policy.isStopListed({ id: '424242' })).toBe(true);
    expect(policy.isStopListed({ username: '@SecretChat' })).toBe(true);
    expect(policy.isStopListed({ id: '111' })).toBe(false);

    const reservation = policy.reserve({
      action: 'send_text',
      target: { id: '424242' },
      peerId: '424242',
      rateClass: 'soft',
    });
    expect(reservation.status).toBe('suppressed');
    expect(store.getRecentActions(OWNER_ID)[0]?.result).toBe('blocked_by_stoplist');
  });

  test('a blocking read tool refuses before touching Telegram', async () => {
    const { policy, store } = policyFixture({ stopList: { chatIds: ['424242'], usernames: [] } });
    let operationCalls = 0;

    await expect(policy.runRead(
      { action: 'read_history', target: chatTargetFromArgument('424242'), stopList: 'blocks' },
      async () => {
        operationCalls++;
        return [];
      },
    )).rejects.toThrow(StopListedError);

    expect(operationCalls).toBe(0);
    const journal = store.getRecentActions(OWNER_ID);
    expect(journal[0]?.action).toBe('read_history');
    expect(journal[0]?.result).toBe('blocked_by_stoplist');
  });

  test('a stop-listed chat is absent from listings and search results instead of erroring', async () => {
    const { policy } = policyFixture({
      stopList: { chatIds: ['424242'], usernames: ['secretchat'] },
    });
    const dialogs = [
      { id: 111, username: 'work' },
      { id: 424242, username: null },
      { id: 333, username: 'secretchat' },
    ];

    const listed = await policy.runRead(
      { action: 'list_dialogs', stopList: 'filters' },
      async () => policy.filterStopListed(dialogs, (dialog) => ({ id: dialog.id, username: dialog.username })),
      (value) => ({ dialogCount: value.visible.length, hiddenByStopList: value.hiddenCount }),
    );
    expect(listed.visible.map((dialog) => dialog.id)).toEqual([111]);
    expect(listed.hiddenCount).toBe(2);

    const found = await policy.runRead(
      { action: 'search', stopList: 'filters', detail: { query: 'invoice' } },
      async () => policy.filterStopListed(
        [{ chatId: 424242, id: 7 }, { chatId: 111, id: 8 }],
        (message) => ({ id: message.chatId }),
      ),
      (value) => ({ messageCount: value.visible.length, hiddenByStopList: value.hiddenCount }),
    );
    expect(found.visible.map((message) => message.chatId)).toEqual([111]);
  });

  test('the effective stop list is the union of config.json and suppressed_recipients', () => {
    const { policy, store } = policyFixture({ stopList: { chatIds: ['424242'], usernames: [] } });

    expect(policy.isStopListed({ id: '999888' })).toBe(false);
    store.suppress(OWNER_ID, '999888', 'Recipient opted out');

    expect(policy.isStopListed({ id: '999888' })).toBe(true);
    expect(policy.isStopListed({ id: '424242' })).toBe(true);
    expect(policy.reserve({
      action: 'send_text',
      target: { id: '999888' },
      peerId: '999888',
      rateClass: 'soft',
    }).status).toBe('suppressed');
  });

  test('the same chat is recognised through every id form Telegram clients show', () => {
    const { policy } = policyFixture({ stopList: { chatIds: ['-1001234567890'], usernames: [] } });

    expect(policy.isStopListed({ id: '-1001234567890' })).toBe(true);
    expect(policy.isStopListed({ id: '1234567890' })).toBe(true);
    expect(policy.isStopListed({ id: 1234567890 })).toBe(true);
    expect(policy.isStopListed({ id: '9999999999' })).toBe(false);
  });

  test('the stop list has no mutator and no tool writes to it', () => {
    // Read-only surface by construction: there is no add(), so an agent has
    // nothing to call even if it reached this object.
    expect(Object.getOwnPropertyNames(StopList.prototype).sort()).toEqual([
      'configuredChatIds',
      'constructor',
      'contains',
    ]);

    for (const file of ['account-tools.ts', 'campaign-tools.ts', 'dialog-tools.ts', 'message-tools.ts', 'wait-tools.ts']) {
      const contents = readFileSync(join(PROJECT_DIRECTORY, 'source/tools', file), 'utf8');
      expect(contents).not.toContain('.suppress(');
      expect(contents).not.toContain('suppressed_recipients');
    }
  });
});

describe('append-only journal', () => {
  test('action_log rejects UPDATE and DELETE at the database level', () => {
    const databasePath = temporaryDatabase();
    const store = new CampaignStore(databasePath);
    store.appendAction({
      ownerId: OWNER_ID,
      at: Date.now(),
      action: 'read_history',
      chatId: '111',
      chatLabel: 'Work chat',
      rateClass: null,
      result: 'ok',
      detail: JSON.stringify({ messageCount: 3 }),
    });
    store.close();

    const raw = new Database(databasePath);
    expect(() => raw.run("UPDATE action_log SET result = 'error' WHERE id = 1")).toThrow('append-only');
    expect(() => raw.run('DELETE FROM action_log WHERE id = 1')).toThrow('append-only');
    expect(() => raw.run('DELETE FROM action_log')).toThrow('append-only');
    expect(raw.query('SELECT COUNT(*) AS count FROM action_log').get()).toEqual({ count: 1 });
    raw.close();
  });

  test('a press the bot never confirmed has its own result value in the schema', () => {
    const store = new CampaignStore(temporaryDatabase());
    store.appendAction({
      ownerId: OWNER_ID,
      at: Date.now(),
      action: 'click_button',
      chatId: '4471000',
      chatLabel: 'LPRfinding bot',
      rateClass: 'soft',
      result: 'ok_unconfirmed',
      detail: null,
    });
    expect(store.getRecentActions(OWNER_ID)[0]?.result).toBe('ok_unconfirmed');
    store.close();
  });

  test('a journal written by an earlier build accepts the new result after upgrading', () => {
    const path = temporaryDatabase();
    // Exactly the table the pre-stage-6 build created: the CHECK constraint
    // there knows nothing about an unconfirmed press, and `CREATE TABLE IF NOT
    // EXISTS` on the next start would leave it in place.
    const legacy = new Database(path);
    legacy.run(`
      CREATE TABLE action_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_id TEXT NOT NULL,
        at INTEGER NOT NULL,
        action TEXT NOT NULL,
        chat_id TEXT,
        chat_label TEXT,
        rate_class TEXT CHECK (rate_class IS NULL OR rate_class IN ('soft', 'cold')),
        result TEXT NOT NULL CHECK (result IN ('ok', 'error', 'blocked_by_stoplist', 'blocked_by_limit')),
        detail TEXT
      ) STRICT
    `);
    legacy.run(
      `INSERT INTO action_log(owner_id, at, action, chat_id, chat_label, rate_class, result, detail)
       VALUES (?, ?, 'send_text', '111', 'Work colleague', 'soft', 'ok', '{"text":"история владельца"}')`,
      [OWNER_ID, 1_700_000_000_000],
    );
    legacy.close();
    chmodSync(path, 0o600);

    const store = new CampaignStore(path);
    store.appendAction({
      ownerId: OWNER_ID,
      at: 1_700_000_001_000,
      action: 'click_button',
      chatId: '4471000',
      chatLabel: null,
      rateClass: 'soft',
      result: 'ok_unconfirmed',
      detail: null,
    });

    const rows = store.getRecentActions(OWNER_ID);
    expect(rows.map((row) => row.result)).toEqual(['ok_unconfirmed', 'ok']);
    // The owner's history is not what gets thrown away to widen a constraint.
    expect(rows[1]?.detail).toContain('история владельца');
    // Append-only survives the rebuild, or the migration quietly removed the
    // one property the journal exists for.
    const raw = new Database(path);
    expect(() => raw.run('DELETE FROM action_log')).toThrow('append-only');
    expect(() => raw.run("UPDATE action_log SET result = 'ok'")).toThrow('append-only');
    raw.close();
    store.close();
  });

  test('an unknown result value is refused by the schema', () => {
    const store = new CampaignStore(temporaryDatabase());
    expect(() => store.appendAction({
      ownerId: OWNER_ID,
      at: Date.now(),
      action: 'read_history',
      chatId: null,
      chatLabel: null,
      rateClass: null,
      result: 'looks-fine' as never,
      detail: null,
    })).toThrow();
    store.close();
  });

  test('reads are journalled without message content, sends with the exact text', async () => {
    const { policy, store } = policyFixture();
    const secret = 'Bank code 918273 for the owner';

    await policy.runRead(
      { action: 'read_history', target: { id: '111', label: 'Work chat' }, stopList: 'blocks' },
      async () => [{ id: 1, text: secret }, { id: 2, text: `${secret} again` }],
      (messages) => ({ messageCount: messages.length }),
    );
    policy.recordSend({
      action: 'send_text',
      target: { id: '222', label: '@partner' },
      rateClass: 'cold',
      result: 'ok',
      text: secret,
      messageId: 4471,
    });

    const journal = store.getRecentActions(OWNER_ID);
    const read = journal.find((row) => row.action === 'read_history');
    const send = journal.find((row) => row.action === 'send_text');

    expect(read?.detail).toBe(JSON.stringify({ messageCount: 2 }));
    expect(read?.detail).not.toContain('918273');
    expect(read?.chat_id).toBe('111');
    expect(read?.rate_class).toBeNull();

    expect(send?.detail).toContain(secret);
    expect(send?.rate_class).toBe('cold');
    expect(send?.chat_label).toBe('@partner');
  });

  test('a read entry cannot smuggle content through the detail object', () => {
    const { policy, store } = policyFixture();
    policy.recordRead('search', { id: '111' }, 'ok', {
      messageCount: 1,
      query: 'invoice',
      messages: [{ text: 'Bank code 918273' }],
      text: 'Bank code 918273',
    } as unknown as Record<string, unknown>);

    const detail = store.getRecentActions(OWNER_ID)[0]?.detail ?? '';
    expect(detail).toContain('invoice');
    expect(detail).not.toContain('918273');
  });

  test('credential-shaped tokens never reach the journal through an error', async () => {
    const { policy, store } = policyFixture();
    const apiHash = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';

    await expect(policy.runRead(
      { action: 'read_history', target: { id: '111' }, stopList: 'blocks' },
      async () => {
        throw new Error(`auth failed for api_hash=${apiHash}`);
      },
    )).rejects.toThrow('auth failed');

    const detail = store.getRecentActions(OWNER_ID)[0]?.detail ?? '';
    expect(detail).toContain('[redacted]');
    expect(detail).not.toContain(apiHash);
  });

  test('a refused delivery is journalled as blocked_by_limit', () => {
    const { policy, store } = policyFixture({
      limits: { soft: { minIntervalMs: 1000, dailyMax: 1 }, cold: { minIntervalMs: 5000, dailyMax: 30 }, lookup: { minIntervalMs: 5000, dailyMax: 100 }, settings: { minIntervalMs: 2000, dailyMax: 200 } },
    });
    const start = 1_700_000_000_000;
    const first = reserveSend(policy, '111', 'soft', start);
    if (first.status !== 'reserved') throw new Error('Expected reservation');
    policy.settleSent(first, null, 1, start);

    expect(reserveSend(policy, '222', 'soft', start + 5000).status).toBe('daily-limit');
    const entry = store.getRecentActions(OWNER_ID)[0];
    expect(entry?.result).toBe('blocked_by_limit');
    expect(entry?.detail).toContain('"scope":"account"');
  });
});

describe('upgrading a database written before stage 2', () => {
  test('existing delivery attempts survive and the new accounting starts working', () => {
    const databasePath = temporaryDatabase();
    const legacy = new Database(databasePath, { create: true });
    legacy.run('PRAGMA journal_mode = WAL');
    legacy.run(`
      CREATE TABLE delivery_attempts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_id TEXT NOT NULL,
        campaign_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        attempted_at INTEGER NOT NULL,
        outcome TEXT NOT NULL,
        error TEXT
      ) STRICT
    `);
    legacy.run('CREATE INDEX idx_delivery_attempts_owner_time ON delivery_attempts(owner_id, attempted_at)');
    legacy.run(
      `INSERT INTO delivery_attempts(owner_id, campaign_id, ordinal, attempted_at, outcome)
       VALUES (?, 'old-campaign', 0, ?, 'sent')`,
      [OWNER_ID, Date.now() - 1000],
    );
    legacy.close();
    chmodSync(databasePath, 0o600);

    const store = new CampaignStore(databasePath);
    const columns = new Set(
      store['db'].query<{ name: string }, []>('PRAGMA table_info(delivery_attempts)').all().map((c) => c.name),
    );
    expect(columns.has('rate_class')).toBe(true);
    expect(columns.has('peer_id')).toBe(true);

    // The historical attempt still consumes the account-wide budget, and its
    // class stays unknown instead of being invented.
    expect(store.countAttemptedSince(0, OWNER_ID)).toBe(1);
    expect(store.countAttemptedSince(0, OWNER_ID, 'cold')).toBe(0);

    const now = Date.now();
    const reservation = store.reserveDelivery({
      ownerId: OWNER_ID,
      now,
      rateClass: 'cold',
      limits: DEFAULT_LIMITS,
      peerId: '4242',
      campaign: null,
    });
    expect(reservation.status).toBe('reserved');
    expect(store.countAttemptedSince(0, OWNER_ID, 'cold')).toBe(1);
    store.close();
  });
});

describe('account-wide hard stops still hold', () => {
  test('FLOOD_WAIT blocks reads, deliveries and further RPC until it expires', async () => {
    const { policy, store } = policyFixture();
    const blockedUntil = Date.now() + 120_000;
    policy.applyObservedFloodWait('Telegram API error 420: FLOOD_WAIT_120', blockedUntil);

    expect(() => policy.assertTelegramRpcAllowed()).toThrow(RateLimitedError);
    let operationCalls = 0;
    await expect(policy.runRead(
      { action: 'read_history', target: { id: '111' }, stopList: 'blocks' },
      async () => {
        operationCalls++;
        return [];
      },
    )).rejects.toThrow('no Telegram RPC is allowed until');
    expect(operationCalls).toBe(0);

    const reservation = policy.reserve({
      action: 'send_text',
      target: { id: '111' },
      peerId: '111',
      rateClass: 'soft',
    });
    expect(reservation.status).toBe('blocked');
    expect(store.getGlobalDeliveryControl(OWNER_ID).blockedUntil).toBe(blockedUntil);
    expect(store.getRecentActions(OWNER_ID)[0]?.result).toBe('blocked_by_limit');
  });

  test('an observed FLOOD_WAIT strands the work in flight through onHardStop', () => {
    const { policy } = policyFixture();
    const stops: string[] = [];
    policy.onHardStop = (reason) => stops.push(reason);

    const captured = policy.captureFloodWait(tl.RpcError.fromTl({ errorCode: 420, errorMessage: 'FLOOD_WAIT_30' }));
    expect(captured).toBe(true);
    expect(stops).toHaveLength(1);
    expect(policy.captureFloodWait(new Error('ordinary failure'))).toBe(false);
    expect(stops).toHaveLength(1);
  });

  test('an ambiguous delivery requires a restart and is never retried', () => {
    const { policy, store } = policyFixture();
    const start = 1_700_000_000_000;
    const reservation = reserveSend(policy, '111', 'soft', start);
    if (reservation.status !== 'reserved') throw new Error('Expected reservation');

    policy.settleAmbiguous(reservation, null, new Error('network timeout after write'));

    expect(store.getGlobalDeliveryControl(OWNER_ID).restartRequired).toBe(true);
    expect(() => policy.assertTelegramRpcAllowed()).toThrow('restart is required');
    const retry = reserveSend(policy, '111', 'soft', start + 60_000);
    expect(retry.status).toBe('blocked');
  });

  test('a campaign meeting a hard stop pauses instead of crashing its worker', async () => {
    const store = new CampaignStore(temporaryDatabase());
    const { client, sent } = fakeClient({ dialogs: [] });
    const manager = new CampaignManager(client, store, {
      expectedOwnerId: OWNER_ID,
      ownerUsername: 'example_owner',
      ownerDisplayName: 'Owner',
      maxCampaignMessages: 100,
      limits: { soft: { minIntervalMs: 100, dailyMax: 1000 }, cold: { minIntervalMs: 100, dailyMax: 30 }, lookup: { minIntervalMs: 5000, dailyMax: 100 }, settings: { minIntervalMs: 2000, dailyMax: 200 } },
    });
    const prepared = await manager.prepare({
      name: 'Hard stop during classification',
      purpose: 'Verify an account-wide stop pauses the campaign gracefully',
      consentBasis: 'The local fake recipients consented to this unit test',
      jobs: [
        { chatId: '12345', text: 'First' },
        { chatId: '12346', text: 'Must not be sent' },
      ],
      minIntervalMs: 1500,
    });
    const campaignId = prepared.campaignId as string;
    await manager.start(campaignId);
    await waitUntil(() => sent.length === 1);

    store.applyGlobalFloodWait(OWNER_ID, 'Telegram API error 420: FLOOD_WAIT_600', Date.now() + 600_000);
    await waitUntil(() => manager.status(campaignId).state === 'paused');
    await waitUntil(() => manager.integrityStatus().activeWorkers === 0);
    expect(sent).toHaveLength(1);
    await manager.close();
  });

  test('a reservation is refused while another delivery is in flight', () => {
    const { policy } = policyFixture();
    const start = 1_700_000_000_000;
    const first = reserveSend(policy, '111', 'soft', start);
    expect(first.status).toBe('reserved');

    const second = reserveSend(policy, '222', 'soft', start + 60_000);
    expect(second.status).toBe('wait');
    if (second.status !== 'wait') throw new Error('Expected a wait');
    expect(second.reason).toBe('in-flight');
  });
});

describe('single deliveries share the campaign controls', () => {
  test('a delivery without a campaign is reserved, settled and counted', () => {
    const { policy, store } = policyFixture();
    const start = 1_700_000_000_000;

    const reservation = reserveSend(policy, '424243', 'cold', start);
    if (reservation.status !== 'reserved') throw new Error('Expected reservation');
    expect(reservation.job).toBeNull();
    policy.settleSent(reservation, null, 4471, start);

    expect(store.countAttemptedSince(start - 1, OWNER_ID, 'cold')).toBe(1);
    expect(store.getGlobalDeliveryControl(OWNER_ID).inFlightAttemptId).toBeNull();
  });

  test('a single delivery and a campaign cannot outrun each other', async () => {
    const store = new CampaignStore(temporaryDatabase());
    const { client } = fakeClient({ dialogs: [] });
    const policy = new TelegramPolicy({
      client,
      store,
      ownerId: OWNER_ID,
      limits: DEFAULT_LIMITS,
      stopList: NO_STOP_LIST,
    });
    const now = Date.now();

    const single = policy.reserve({
      action: 'send_text',
      target: { id: '111' },
      peerId: '111',
      rateClass: 'cold',
      now,
    });
    if (single.status !== 'reserved') throw new Error('Expected reservation');
    policy.settleSent(single, null, 1, now);

    // The campaign worker asks for the same account-wide interval.
    const campaignAttempt = store.reserveDelivery({
      ownerId: OWNER_ID,
      now: now + 1000,
      rateClass: 'soft',
      limits: DEFAULT_LIMITS,
      peerId: '222',
      campaign: null,
    });
    expect(campaignAttempt.status).toBe('wait');
    store.close();
  });
});

describe('campaign delivery goes through the policy layer', () => {
  async function runCampaign(dialogs: FakeDialog[]) {
    const store = new CampaignStore(temporaryDatabase());
    const { client, sent } = fakeClient({ dialogs });
    const manager = new CampaignManager(client, store, {
      expectedOwnerId: OWNER_ID,
      ownerUsername: 'example_owner',
      ownerDisplayName: 'Owner',
      maxCampaignMessages: 100,
      limits: { soft: { minIntervalMs: 100, dailyMax: 1000 }, cold: { minIntervalMs: 100, dailyMax: 30 }, lookup: { minIntervalMs: 5000, dailyMax: 100 }, settings: { minIntervalMs: 2000, dailyMax: 200 } },
    });
    const prepared = await manager.prepare({
      name: 'Class accounting',
      purpose: 'Verify the campaign consumes the class its recipient belongs to',
      consentBasis: 'The local fake recipient consented to this unit test',
      jobs: [{ chatId: '12345', text: 'The exact approved message' }],
    });
    const campaignId = prepared.campaignId as string;
    await manager.start(campaignId);
    await waitUntil(() => manager.status(campaignId).state === 'completed');
    const status = manager.integrityStatus();
    const journal = store.getRecentActions(OWNER_ID);
    await manager.close();
    return { sent, status, journal };
  }

  test('a recipient without a dialog consumes the cold budget', async () => {
    const { sent, status } = await runCampaign([]);
    expect(sent).toHaveLength(1);
    expect(status.attemptsLast24Hours).toBe(1);
    expect(status.coldAttemptsLast24Hours).toBe(1);
  });

  test('a recipient we already talk to consumes only the account budget', async () => {
    const { sent, status } = await runCampaign([{ id: 12345, username: 'user12345' }]);
    expect(sent).toHaveLength(1);
    expect(status.attemptsLast24Hours).toBe(1);
    expect(status.coldAttemptsLast24Hours).toBe(0);
  });

  test('the campaign writes its own actions and the exact sent text into the journal', async () => {
    const { journal } = await runCampaign([]);
    const actions = journal.map((row) => row.action);
    expect(actions).toContain('campaign_prepare');
    expect(actions).toContain('campaign_start');

    const send = journal.find((row) => row.action === 'campaign_send');
    expect(send?.result).toBe('ok');
    expect(send?.rate_class).toBe('cold');
    expect(send?.detail).toContain('The exact approved message');
  });
});

describe('no Telegram path bypasses the policy layer', () => {
  // Every file allowed to call the Telegram client directly, and why. A new
  // entry here means a new way around the policy layer — that is the point of
  // the test failing when this map goes stale.
  const ALLOWED_TELEGRAM_CALLERS: Record<string, string[]> = {
    // The policy layer itself: it owns the client. `getPeers` resolves a
    // recipient and `getCallbackAnswer` presses a button — both are outbound
    // steps of an action, so they live here rather than in a tool.
    // `resolvePhoneNumber` is stage 7's phone check: contacts.resolvePhone and
    // nothing else — no contact is imported, so no address book is touched.
    'source/policy/telegram-policy.ts': ['getCallbackAnswer', 'getMe', 'getPeers', 'resolvePhoneNumber', 'sendText'],
    'source/policy/dialog-cache.ts': ['iterDialogs'],
    // Process bootstrap: transport lifecycle only, owner check goes through policy.
    'source/server/telegram-server.ts': ['connect', 'disconnect'],
    // One-time interactive sign-in from a terminal (`--login`). It creates the
    // session file and is unreachable from MCP: no tool and no server path
    // imports it.
    'source/login.ts': ['disconnect', 'start'],
    // Campaign preparation resolves recipients under the policy hard-stop guard
    // it is handed as beforeRpc.
    'source/campaign/manifest.ts': ['getPeers'],
    // Read tools: the client exists here only inside a runRead callback. The
    // two tests below are what makes that statement enforceable rather than
    // merely intended.
    'source/tools/dialog-tools.ts': ['iterDialogs', 'getFullUser', 'getFullChat'],
    'source/tools/message-tools.ts': ['getHistory', 'searchMessages', 'searchGlobal', 'iterDialogs'],
    // wait_for_reply polls history inside a runRead callback, exactly like the
    // read tools above; the updates branch it replaced is gone (DESIGN §7).
    'source/tools/wait-tools.ts': ['getHistory'],
    // Stage 8, folders and mute: the same rule as the read tools. The client
    // exists in these files only inside a `runRead` or `runSetting` callback,
    // behind the hard stops, the stop list, the `settings` budget and the
    // journal. `call` is the raw RPC of account.get/updateNotifySettings, which
    // mtcute has no named method for; this is the one file that uses it.
    'source/tools/folder-tools.ts': ['createFolder', 'editFolder', 'getFolders', 'getPeers', 'resolvePeer'],
    'source/tools/mute-tools.ts': ['call', 'resolvePeer'],
  };

  // The only exported functions in the whole tree that accept a Telegram
  // client. Anything else handing a client across a module boundary is a way
  // around the policy layer.
  const EXPORTS_TAKING_A_CLIENT: Record<string, string[]> = {
    // Guarded by the beforeRpc hook the campaign manager passes it.
    'source/campaign/manifest.ts': ['buildManifest'],
    // Holds a client only to hand it to buildManifest and to build the default
    // policy; it makes no client call itself, which the next test asserts.
    'source/campaign/campaign-manager.ts': ['CampaignManager'],
    // Process bootstrap: constructs the one client, hands it to the policy
    // layer and keeps it only to connect and disconnect (see the map above).
    'source/server/telegram-server.ts': ['TelegramCore'],
  };

  function sourceFiles(directory: string): string[] {
    const result: string[] = [];
    for (const entry of readdirSync(directory)) {
      const full = join(directory, entry);
      if (statSync(full).isDirectory()) result.push(...sourceFiles(full));
      else if (entry.endsWith('.ts')) result.push(full);
    }
    return result;
  }

  /**
   * Design rule: no network egress besides Telegram. The launcher clears the proxy
   * variables and pins PATH for exactly this reason, and stage 6 is where the
   * temptation lands — the read tools now hand out button addresses, and the
   * obvious next step would be a tool that fetches one. There is none. The
   * agent walks the link with its own browsing tool; this process speaks
   * MTProto and nothing else.
   */
  const NETWORK_ESCAPES: ReadonlyArray<readonly [string, RegExp]> = [
    ['fetch', /(?:^|[^.\w])fetch\s*\(/],
    ['XMLHttpRequest', /\bXMLHttpRequest\b/],
    ['WebSocket', /(?:^|[^.\w])(?:new\s+)?WebSocket\s*\(/],
    ['EventSource', /(?:^|[^.\w])new\s+EventSource\s*\(/],
    ['node http/https/net/tls/dgram', /from\s+['"](?:node:)?(?:http|https|http2|net|tls|dgram)['"]/],
    ['an HTTP client package', /from\s+['"](?:axios|undici|node-fetch|got|superagent|ky|request)['"]/],
    // Shelling out is the same egress wearing a hat: `curl` reaches the network
    // just as well from a subprocess.
    ['a subprocess', /from\s+['"](?:node:)?child_process['"]|\bBun\s*\.\s*(?:spawn(?:Sync)?\b|\$)|\bexecSync\s*\(/],
    ['a listening socket', /\bBun\s*\.\s*(?:serve|listen|connect|udpSocket)\s*\(/],
  ];

  test('nothing in the tree can reach the network except through Telegram', () => {
    const observed: Record<string, string[]> = {};
    for (const file of sourceFiles(join(PROJECT_DIRECTORY, 'source'))) {
      const contents = readFileSync(file, 'utf8');
      const escapes = NETWORK_ESCAPES.filter(([, pattern]) => pattern.test(contents)).map(([name]) => name);
      if (escapes.length > 0) observed[repoPath(PROJECT_DIRECTORY, file)] = escapes;
    }
    expect(observed).toEqual({
      // Unix domain sockets only, between the agent-session proxy and the
      // daemon: both helpers take an absolute filesystem path and nothing else.
      // The test below keeps it that way.
      'source/server/local-socket.ts': ['node http/https/net/tls/dgram'],
    });
  });

  test('the local socket module speaks Unix domain sockets and nothing else', () => {
    const contents = readFileSync(join(PROJECT_DIRECTORY, 'source', 'server', 'local-socket.ts'), 'utf8');
    // Every net call is handed `{ path: ... }`, never a host or a port.
    const netCalls = contents.match(/net\.\w+\(/g) ?? [];
    expect(netCalls.sort()).toEqual(['net.createConnection(', 'net.createServer(']);
    expect(contents).toContain('net.createConnection({ path: requireSocketPath(socketPath) })');
    expect(contents).toContain('server.listen({ path: target, exclusive: true }');
    expect(contents).not.toMatch(/\b(?:host|port)\s*:/);
  });

  test('the runtime dependencies are the MCP server, Telegram and a validator', () => {
    const manifest = JSON.parse(readFileSync(join(PROJECT_DIRECTORY, 'package.json'), 'utf8'));
    // A dependency is egress too: whatever it imports runs in this process.
    expect(Object.keys(manifest.dependencies).sort())
      .toEqual(['@modelcontextprotocol/sdk', '@mtcute/bun', 'zod']);
  });

  test('only the policy layer, bootstrap and unwired tools touch the client', () => {
    const observed: Record<string, string[]> = {};
    for (const file of sourceFiles(join(PROJECT_DIRECTORY, 'source'))) {
      const contents = readFileSync(file, 'utf8');
      const methods = new Set<string>();
      for (const match of contents.matchAll(/(?:^|[^\w.])(?:this\.)?[A-Za-z_]*[Cc]lient!?\??\s*\.\s*([A-Za-z_]\w*)\s*\(/g)) {
        methods.add(match[1]!);
      }
      if (methods.size > 0) observed[repoPath(PROJECT_DIRECTORY, file)] = [...methods].sort();
    }

    const expected = Object.fromEntries(
      Object.entries(ALLOWED_TELEGRAM_CALLERS).map(([file, methods]) => [file, [...methods].sort()]),
    );
    expect(observed).toEqual(expected);
  });

  test('no module hands a Telegram client across its boundary', () => {
    const observed: Record<string, string[]> = {};
    for (const file of sourceFiles(join(PROJECT_DIRECTORY, 'source'))) {
      const contents = readFileSync(file, 'utf8');
      const offenders: string[] = [];
      for (const match of contents.matchAll(/export\s+(?:async\s+)?function\s+(\w+)\s*\(([\s\S]*?)\)\s*[:{]/g)) {
        if (match[2]!.includes('TelegramClient')) offenders.push(match[1]!);
      }
      // A class is just as capable of holding one.
      for (const match of contents.matchAll(/export\s+(?:abstract\s+)?class\s+(\w+)[\s\S]*?constructor\s*\(([\s\S]*?)\)\s*\{/g)) {
        if (match[2]!.includes('TelegramClient')) offenders.push(match[1]!);
      }
      const relativePath = repoPath(PROJECT_DIRECTORY, file);
      // The policy layer is where a client is supposed to live.
      if (offenders.length > 0 && !relativePath.startsWith('source/policy/')) {
        observed[relativePath] = offenders.sort();
      }
    }
    expect(observed).toEqual(EXPORTS_TAKING_A_CLIENT);
  });

  test('every tool handler takes the policy layer and no tool handler takes a client', () => {
    const withPolicy: string[] = [];
    for (const file of sourceFiles(join(PROJECT_DIRECTORY, 'source/tools'))) {
      const contents = readFileSync(file, 'utf8');
      for (const match of contents.matchAll(/export\s+(?:async\s+)?function\s+(handle\w+)\s*\(([\s\S]*?)\)\s*\{/g)) {
        const [, handler, parameters] = match as unknown as [string, string, string];
        expect({ handler, takesClient: parameters.includes('TelegramClient') })
          .toEqual({ handler, takesClient: false });
        if (parameters.includes('TelegramPolicy')) withPolicy.push(handler);
      }
    }
    // The router carries the policy layer to the read handlers; it is the only
    // thing it can carry, because a client never reaches this layer at all.
    expect(withPolicy.sort()).toEqual([
      'handleContactsTools',
      'handleDialogTools',
      'handleFolderTools',
      'handleMessageTools',
      'handleMuteTools',
      'handleToolCall',
      'handleWaitTools',
    ]);
  });

  test('a read tool consults policy before it can touch Telegram at all', async () => {
    // Any property access on this client is a bypass, and says which one.
    const trap = new Proxy({}, {
      get(_target, property) {
        throw new Error(`bypassed policy: client.${String(property)}`);
      },
    }) as unknown as TelegramClient;
    const store = new CampaignStore(temporaryDatabase());
    const policy = new TelegramPolicy({
      client: trap,
      store,
      ownerId: OWNER_ID,
      limits: DEFAULT_LIMITS,
      stopList: { chatIds: ['424242'], usernames: [] },
    });

    // The stop list is consulted first; Telegram is never reached.
    await expect(handleDialogTools('dialogs_getInfo', { chatId: '424242' }, policy))
      .rejects.toThrow(StopListedError);
    await expect(handleMessageTools('messages_getHistory', { chatId: '424242' }, policy))
      .rejects.toThrow(StopListedError);
    await expect(handleWaitTools('wait_for_reply', { chatId: '424242' }, policy))
      .rejects.toThrow(StopListedError);

    // So are the account-wide hard stops.
    store.applyGlobalFloodWait(OWNER_ID, 'Telegram API error 420: FLOOD_WAIT_600', Date.now() + 600_000);
    for (const call of [
      () => handleDialogTools('dialogs_list', {}, policy),
      () => handleMessageTools('messages_search', { query: 'invoice' }, policy),
      () => handleMessageTools('messages_getRecent', {}, policy),
      () => handleWaitTools('wait_for_reply', { chatId: '111' }, policy),
    ]) {
      await expect(call()).rejects.toThrow('no Telegram RPC is allowed until');
    }
    store.close();
  });

  test('a read tool receives its client from the guard and nowhere else', async () => {
    const trap = new Proxy({}, {
      get(_target, property) {
        throw new Error(`bypassed policy: client.${String(property)}`);
      },
    }) as unknown as TelegramClient;
    const store = new CampaignStore(temporaryDatabase());
    const policy = new TelegramPolicy({
      client: trap,
      store,
      ownerId: OWNER_ID,
      limits: DEFAULT_LIMITS,
      stopList: NO_STOP_LIST,
    });

    // The failure surfaces as a thrown error, so the journal records a failed
    // read instead of an ordinary one; the router is what turns it into the
    // tool error the agent sees.
    await expect(handleDialogTools('dialogs_list', {}, policy))
      .rejects.toThrow('bypassed policy: client.iterDialogs');
    const entry = store.getRecentActions(OWNER_ID)[0];
    expect(entry?.action).toBe('list_dialogs');
    expect(entry?.result).toBe('error');
    store.close();
  });

  test('the campaign manager reaches Telegram only through the policy layer', () => {
    const manager = readFileSync(join(PROJECT_DIRECTORY, 'source/campaign/campaign-manager.ts'), 'utf8');
    expect(manager).not.toMatch(/(?:^|[^\w.])(?:this\.)?[A-Za-z_]*[Cc]lient!?\??\s*\.\s*[A-Za-z_]\w*\s*\(/);
    expect(manager).toContain('this.policy.sendReservedText(');
    expect(manager).toContain('this.policy.reserve(');
  });

  test('no await separates the reservation from the send', () => {
    const manager = readFileSync(join(PROJECT_DIRECTORY, 'source/campaign/campaign-manager.ts'), 'utf8');
    const start = manager.indexOf('const reservedJob = reservation.job;');
    const send = manager.indexOf('this.policy.sendReservedText(');
    expect(start).toBeGreaterThan(0);
    expect(send).toBeGreaterThan(start);
    // `withTimeout` receives the promise the send already returned, so its own
    // await starts after the request is out; everything else must be synchronous.
    const between = manager.slice(start, send).replace('await withTimeout(', '');
    expect(between).not.toContain('await');
  });

  test('the router hands every tool the policy layer, acting ones included', async () => {
    const { policy, store } = policyFixture({
      dialogs: [{ id: 111, username: 'work' }],
      stopList: { chatIds: ['424242'], usernames: [] },
    });

    // A read the router serves reaches Telegram only through the guard, so the
    // journal has an entry for it.
    const listed = await handleToolCall('dialogs_list', {}, {} as never, policy);
    expect(listed.isError).toBeUndefined();
    expect(store.getRecentActions(OWNER_ID)[0]?.action).toBe('list_dialogs');

    // The acting tools go through the same router into the same policy layer:
    // the stop list, not a stub, is what turns them away.
    for (const name of ['messages_sendText', 'messages_clickInlineButton', 'wait_for_reply']) {
      const result = await handleToolCall(name, { chatId: '424242', text: 'x', buttonIndex: 0 }, {} as never, policy);
      expect({ name, isError: result.isError === true }).toEqual({ name, isError: true });
      expect({ name, text: result.content[0]?.text.includes('stop list') })
        .toEqual({ name, text: true });
    }
    expect(store.getRecentActions(OWNER_ID).filter((row) => row.result === 'blocked_by_stoplist'))
      .toHaveLength(3);
    store.close();
  });
});
