import { removeTemporary } from './support/platform.js';
import { afterEach, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { Database } from 'bun:sqlite';
import { tl, type TelegramClient } from '@mtcute/bun';
import { AccountStatus } from '../source/policy/account-status.js';
import { DeliveryStore } from '../source/store/delivery-store.js';
import { TelegramPolicy } from '../source/policy/telegram-policy.js';
import { floodWaitDeadline, floodWaitSeconds, rawFloodWaitDeadline } from '../source/policy/flood-wait.js';
import { handleAccountTools } from '../source/tools/account-tools.js';
import { handleToolCall, registerTools } from '../source/tools/index.js';
import { SingletonLock } from '../source/server/singleton-lock.js';
import { hardenedRpcMiddlewares, hardenedTelegramClientPolicy } from '../source/server/rpc-middlewares.js';

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    removeTemporary(directory);
  }
});

function temporaryDatabase(): string {
  const directory = mkdtempSync(join(tmpdir(), 'telegram-mcp-test-'));
  temporaryDirectories.push(directory);
  return join(directory, 'campaigns.sqlite');
}

const OWNER_ID = '100200300';
const LIMITS = {
  soft: { minIntervalMs: 10, dailyMax: 1000 },
  cold: { minIntervalMs: 10, dailyMax: 30 },
  lookup: { minIntervalMs: 5000, dailyMax: 100 },
  settings: { minIntervalMs: 2000, dailyMax: 200 },
};

function fakeClient(options: { ownerId?: number; beforeGetMe?: () => Promise<void> } = {}) {
  const sent: string[] = [];
  const client = {
    getMe: async () => {
      await options.beforeGetMe?.();
      return { id: options.ownerId ?? Number(OWNER_ID), username: 'example_owner', displayName: 'Owner' };
    },
    sendText: async (_peerId: number, text: string) => {
      sent.push(text);
      return { id: 9000 + sent.length };
    },
  };
  return { client: client as unknown as TelegramClient, sent };
}

function accountFixture(options: Parameters<typeof fakeClient>[0] = {}, databasePath = temporaryDatabase()) {
  const { client, sent } = fakeClient(options);
  const store = new DeliveryStore(databasePath);
  const policy = new TelegramPolicy({
    client, store, ownerId: OWNER_ID, limits: LIMITS, stopList: { chatIds: [], usernames: [] },
  });
  const account = new AccountStatus({
    policy, store, limits: LIMITS, expectedOwnerId: OWNER_ID, ownerUsername: 'example_owner', ownerDisplayName: 'Owner',
  });
  return { account, policy, sent, store };
}

test('hardened RPC middleware returns FLOOD_WAIT without sleeping or retrying', async () => {
  const observed: Array<{ code: number; message: string }> = [];
  const policy = hardenedTelegramClientPolicy((code, message) => observed.push({ code, message }));
  expect(policy.disableUpdates).toBe(true);
  expect(policy.network.middlewares).toHaveLength(4);
  const middlewares = hardenedRpcMiddlewares((code, message) => observed.push({ code, message }));
  let rpcCalls = 0;
  const controller = new AbortController();
  const context = {
    request: { _: 'messages.sendMessage' },
    manager: {
      teardownSignal: controller.signal,
      _log: { warn: () => undefined },
      params: { isPremium: false },
      getPrimaryDcId: () => 2,
    },
    params: undefined,
  } as any;
  const finalRpc = async () => {
    rpcCalls++;
    return { _: 'mt_rpc_error', errorCode: 420, errorMessage: 'FLOOD_WAIT_1' };
  };
  const dispatch = async (index: number): Promise<unknown> => {
    const middleware = middlewares[index];
    return middleware ? middleware(context, () => dispatch(index + 1)) : finalRpc();
  };

  const startedAt = Date.now();
  const result = await dispatch(0) as { errorMessage: string };
  expect(result.errorMessage).toBe('FLOOD_WAIT_1');
  expect(rpcCalls).toBe(1);
  expect(observed).toEqual([{ code: 420, message: 'FLOOD_WAIT_1' }]);
  expect(Date.now() - startedAt).toBeLessThan(500);
});

test('shared RPC policy classifies startup FLOOD_WAIT before the runtime exists', () => {
  const exact = tl.RpcError.fromTl({ errorCode: 420, errorMessage: 'FLOOD_WAIT_17' });
  expect(floodWaitSeconds(exact)).toBe(17);
  expect(floodWaitDeadline(exact, 1_000)).toBe(19_000);
  expect(rawFloodWaitDeadline(420, 'FLOOD_WAIT_17', 1_000)).toBe(19_000);
  expect(floodWaitSeconds(new tl.RpcError(420, 'UNKNOWN_FLOOD'))).toBe(3600);
  expect(floodWaitSeconds(new Error('FLOOD_WAIT_17'))).toBeNull();
});

test('an account-wide reservation atomically enforces the pace and the daily limit', () => {
  const store = new DeliveryStore(temporaryDatabase());
  const now = Date.now();
  const limits = { ...LIMITS, soft: { minIntervalMs: 1500, dailyMax: 1 }, cold: { minIntervalMs: 1500, dailyMax: 1 } };
  const request = (peerId: string, at: number) => ({
    ownerId: OWNER_ID, now: at, rateClass: 'soft' as const, limits, peerId,
  });
  const first = store.reserveDelivery(request('12345', now));
  if (first.status !== 'reserved') throw new Error('Expected reservation');
  store.markSent(first.attemptId);

  expect(store.reserveDelivery(request('12346', now)).status).toBe('wait');
  expect(store.reserveDelivery(request('12346', now + 1500)).status).toBe('daily-limit');
  expect(store.countAttemptedSince(now - 1, OWNER_ID)).toBe(1);
  store.close();
});

test('the authorization-status tool turns a FLOOD_WAIT into the account-wide stop', async () => {
  let getMeCalls = 0;
  const { account, store } = accountFixture({
    beforeGetMe: async () => {
      getMeCalls++;
      throw tl.RpcError.fromTl({ errorCode: 420, errorMessage: 'FLOOD_WAIT_45' });
    },
  });
  const result = await handleAccountTools('telegram_authorization_status', {}, account);
  expect(result.isError).toBe(true);
  const control = account.integrityStatus().accountDeliveryControl as any;
  expect(control.blockedUntil).toBeGreaterThan(Date.now());
  expect(control.blockReason).toContain('FLOOD_WAIT');
  // The second call is refused locally: Telegram is not asked during the wait.
  const second = await handleAccountTools('telegram_authorization_status', {}, account);
  expect(second.isError).toBe(true);
  expect(getMeCalls).toBe(1);
  store.close();
});

test('a wrong Telegram account fails closed', async () => {
  const { account, store } = accountFixture({ ownerId: 999 });
  const result = await handleAccountTools('telegram_authorization_status', {}, account);
  expect(result.isError).toBe(true);
  expect(result.content[0]?.text).toContain('account mismatch');
  store.close();
});

test('a send interrupted by a crash becomes ambiguous and is not repeated', () => {
  const databasePath = temporaryDatabase();
  const first = new DeliveryStore(databasePath);
  const reservation = first.reserveDelivery({
    ownerId: OWNER_ID, now: Date.now(), rateClass: 'soft', limits: LIMITS, peerId: '12345',
  });
  expect(reservation.status).toBe('reserved');
  first.close();

  const reopened = new DeliveryStore(databasePath);
  expect(reopened.getGlobalDeliveryControl(OWNER_ID).inFlightAttemptId).toBeNull();
  expect(reopened.countAttemptedSince(0, OWNER_ID)).toBe(1);
  reopened.close();
  const raw = new Database(databasePath);
  expect(raw.query('SELECT outcome FROM delivery_attempts').all()).toEqual([{ outcome: 'ambiguous' }]);
  raw.close();
});

test('the advertised surface is exactly what this build serves', () => {
  const names = registerTools().map((tool) => tool.name);
  expect(names).toEqual([
    'telegram_authorization_status',
    'telegram_account_status',
    'dialogs_list',
    'dialogs_getInfo',
    'messages_getHistory',
    'messages_search',
    'messages_getRecent',
    // Stage 4 brought the acting half back, through the policy layer.
    'messages_sendText',
    'messages_clickInlineButton',
    // One attachment in, one file out, on the same terms as text.
    'messages_getMedia',
    'messages_sendFile',
    'wait_for_reply',
    // Stage 7: the phone check, on a budget of its own.
    'contacts_lookupPhone',
    // Stage 8: the owner's folders and mute state — interface settings, each
    // reversible by another tool of the set, none of them destructive.
    'folders_list',
    'folders_create',
    'folders_addChat',
    'folders_detachChat',
    'chats_getMuteState',
    'chats_mute',
    'chats_unmute',
  ]);
});

test("this build has no tool that can widen an agent's own reach", () => {
  // The guard `direct outbound tools are not advertised` became once the tools
  // came back in stage 4. What it protects is unchanged: a destructive verb, a
  // way to write the stop list, or a confirmation argument pretending to be a
  // gate must all be absent from the advertised surface (DESIGN §6.5, §11).
  const names = registerTools().map((tool) => tool.name);
  expect(names.filter((name) => /delete|remove|leave|logout|block|forward|edit|markRead|report|deactivate/i.test(name))).toEqual([]);
  expect(names.filter((name) => /suppress|stoplist|stop_list|unsuppress/i.test(name))).toEqual([]);
  expect(names.filter((name) => /campaign|bulk|broadcast/i.test(name))).toEqual([]);
});

test('the stop list still holds rows no tool can add or remove', async () => {
  // The effective list is the union of config.json and that table (DESIGN §8).
  const store = new DeliveryStore(temporaryDatabase());
  store.suppress('100200300', '12345', 'Owner recorded this opt-out by hand');
  const policy = new TelegramPolicy({
    client: fakeClient().client,
    store,
    ownerId: '100200300',
    limits: { soft: { minIntervalMs: 1000, dailyMax: 1000 }, cold: { minIntervalMs: 5000, dailyMax: 30 }, lookup: { minIntervalMs: 5000, dailyMax: 100 }, settings: { minIntervalMs: 2000, dailyMax: 200 } },
    stopList: { chatIds: ['999'], usernames: [] },
  });

  expect(policy.isStopListed({ id: '12345' })).toBe(true);
  expect(policy.isStopListed({ id: '999' })).toBe(true);
  expect(policy.isStopListed({ id: '4471' })).toBe(false);
  expect(store.isStopped('100200300', '12345')).toBe(true);

  const result = await handleToolCall('messages_sendText', {
    chatId: '12345',
    text: 'Must not reach a suppressed recipient',
  }, {} as AccountStatus, policy);
  expect('isError' in result && result.isError).toBe(true);
  expect(result.content[0]?.text).toContain('stop list');
  store.close();
});

test('a 3.x database keeps its campaign history, and nothing resumes it', () => {
  // 4.0 removed campaigns. An installation that ran one must open without
  // losing a row — and a campaign left running must simply never send again.
  const databasePath = temporaryDatabase();
  const legacy = new Database(databasePath);
  legacy.run(`CREATE TABLE campaigns (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL, purpose TEXT NOT NULL, consent_basis TEXT NOT NULL, manifest_hash TEXT NOT NULL, state TEXT NOT NULL, created_at INTEGER NOT NULL, authorized_at INTEGER, expires_at INTEGER, expires_in_minutes INTEGER NOT NULL, min_interval_ms INTEGER NOT NULL, max_consecutive_failures INTEGER NOT NULL, total_jobs INTEGER NOT NULL, stop_reason TEXT) STRICT`);
  legacy.run(`CREATE TABLE campaign_jobs (campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE, ordinal INTEGER NOT NULL, peer_id TEXT NOT NULL, username TEXT, display_name TEXT NOT NULL, reference TEXT, text TEXT NOT NULL, payload_hash TEXT NOT NULL, state TEXT NOT NULL, telegram_message_id INTEGER, attempted_at INTEGER, sent_at INTEGER, error TEXT, PRIMARY KEY (campaign_id, ordinal), UNIQUE (campaign_id, peer_id)) STRICT`);
  legacy.run(`CREATE TABLE suppressed_recipients (owner_id TEXT NOT NULL, peer_id TEXT NOT NULL, reason TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (owner_id, peer_id)) STRICT`);
  legacy.run(`INSERT INTO campaigns VALUES ('c1','100200300','Old','Purpose','Consent','hash','running',1,1,9999999999999,120,3000,3,2,NULL)`);
  legacy.run(`INSERT INTO campaign_jobs VALUES ('c1',0,'12345',NULL,'First',NULL,'Sent text','h0','sent',77,1,1,NULL)`);
  legacy.run(`INSERT INTO campaign_jobs VALUES ('c1',1,'12346',NULL,'Second',NULL,'Never sent','h1','pending',NULL,NULL,NULL,NULL)`);
  legacy.run(`INSERT INTO suppressed_recipients VALUES ('100200300','777','Recorded by the previous build',1)`);
  const rows = (db: Database) => ({
    campaigns: db.query('SELECT * FROM campaigns').all(),
    jobs: db.query('SELECT * FROM campaign_jobs ORDER BY ordinal').all(),
  });
  const before = rows(legacy);
  legacy.close();
  chmodSync(databasePath, 0o600);

  const { sent, store } = accountFixture({}, databasePath);
  expect(store.isStopped(OWNER_ID, '777')).toBe(true);
  expect(store.integrityCheck()).toBe('ok');
  store.close();
  const after = new Database(databasePath);
  expect(rows(after)).toEqual(before);
  after.close();
  expect(sent).toEqual([]);
});

test('the router serves the account status and knows no campaign tool', async () => {
  const { account, policy, store } = accountFixture();
  const status = await handleToolCall('telegram_account_status', {}, account, policy);
  expect(status.isError).toBeUndefined();
  const parsed = JSON.parse(status.content[0]!.text!);
  expect(parsed.expectedOwnerId).toBe(OWNER_ID);
  expect(parsed.databaseIntegrity).toBe('ok');
  // Secrets never appear in a tool response (DESIGN §10).
  expect(status.content[0]!.text).not.toMatch(/apiHash|api_hash|session/i);

  for (const name of ['campaign_prepare', 'campaign_start', 'campaign_status', 'campaign_pause', 'campaign_cancel']) {
    await expect(handleToolCall(name, {}, account, policy)).rejects.toThrow('Unknown tool');
  }
  store.close();
});

test('the macOS authorizer is gone from the codebase', () => {
  for (const file of readdirSync(join(import.meta.dir, '..', 'source'), { recursive: true }) as string[]) {
    if (!file.endsWith('.ts')) continue;
    const contents = readFileSync(join(import.meta.dir, '..', 'source', file), 'utf8');
    expect({ file, osascript: contents.includes('osascript') }).toEqual({ file, osascript: false });
    expect({ file, dialog: /display dialog|CampaignAuthorizer/.test(contents) }).toEqual({ file, dialog: false });
  }
});

test('no tool takes a confirmation argument any more', () => {
  // It was never a barrier: the agent typed "SEND" to itself. Keeping it would
  // advertise a gate that does not exist (DESIGN §6.3).
  for (const tool of registerTools()) {
    expect({ tool: tool.name, keys: Object.keys(tool.inputSchema.properties ?? {}) })
      .toEqual({ tool: tool.name, keys: Object.keys(tool.inputSchema.properties ?? {}).filter((key) => key !== 'confirmation') });
  }
});

test('a direct send is served by the policy layer instead of a refusal stub', async () => {
  // The inverse of what this file asserted before stage 4: the call is no
  // longer answered "absent" by the router. It reaches policy — and policy is
  // what refuses it, because this recipient is on the owner stop list.
  const store = new DeliveryStore(temporaryDatabase());
  const { client } = fakeClient();
  const policy = new TelegramPolicy({
    client,
    store,
    ownerId: '100200300',
    limits: { soft: { minIntervalMs: 1000, dailyMax: 1000 }, cold: { minIntervalMs: 5000, dailyMax: 30 }, lookup: { minIntervalMs: 5000, dailyMax: 100 }, settings: { minIntervalMs: 2000, dailyMax: 200 } },
    stopList: { chatIds: ['12345'], usernames: [] },
  });

  const result = await handleToolCall('messages_sendText', {
    chatId: '12345',
    text: 'Bypass attempt',
    confirmation: 'SEND',
  }, {} as AccountStatus, policy);

  expect('isError' in result && result.isError).toBe(true);
  expect(result.content[0]?.text).not.toContain('absent');
  expect(result.content[0]?.text).toContain('stop list');
  expect(store.getRecentActions('100200300')[0]?.result).toBe('blocked_by_stoplist');
  store.close();
});

test('singleton lock refuses a second process owner and is reusable after release', () => {
  const directory = mkdtempSync(join(tmpdir(), 'telegram-mcp-lock-test-'));
  temporaryDirectories.push(directory);
  const first = SingletonLock.acquire(directory);
  expect(() => SingletonLock.acquire(directory)).toThrow('already running');
  first.release();
  const second = SingletonLock.acquire(directory);
  second.release();
});

test('singleton advisory lock excludes a separate process', () => {
  const directory = mkdtempSync(join(tmpdir(), 'telegram-mcp-lock-process-test-'));
  temporaryDirectories.push(directory);
  const first = SingletonLock.acquire(directory);
  const probe = spawnSync('bun', [
    '-e',
    `import { SingletonLock } from './source/server/singleton-lock.ts';
     try { SingletonLock.acquire(process.argv[1]); process.exit(2); }
     catch (error) { process.stderr.write(String(error)); process.exit(0); }`,
    directory,
  ], {
    cwd: join(import.meta.dir, '..'),
    encoding: 'utf8',
  });
  expect(probe.status).toBe(0);
  expect(probe.stderr).toContain('already running');
  first.release();
});

test('forced self-test failure exits nonzero', () => {
  const result = spawnSync('bun', ['source/main.ts', '--self-test'], {
    cwd: join(import.meta.dir, '..'),
    env: { ...process.env, TELEGRAM_MCP_SELF_TEST_FORCE_FAILURE: '1' },
    encoding: 'utf8',
  });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain('Forced self-test failure');
});
