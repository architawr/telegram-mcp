import { removeTemporary } from './support/platform.js';
import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { tl, type TelegramClient } from '@mtcute/bun';
import { CampaignManager } from '../source/campaign/campaign-manager.js';
import { buildManifest, canonicalManifestJson } from '../source/campaign/manifest.js';
import { CampaignStore } from '../source/campaign/store.js';
import { TelegramPolicy } from '../source/policy/telegram-policy.js';
import { floodWaitDeadline, floodWaitSeconds, rawFloodWaitDeadline } from '../source/campaign/rpc-policy.js';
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

function fakeClient(options?: {
  ownerId?: number;
  peerType?: 'user' | 'chat';
  peerIsBot?: boolean;
  /** Lookups (numeric id or bare username) that resolve as bots. */
  bots?: Array<string | number>;
  /** Peers this account already has a dialog with, so a pace class is decidable. */
  dialogs?: Array<{ id: number; username?: string | null }>;
  getPeersGate?: Promise<void>;
  beforeGetMe?: () => Promise<void>;
  sendError?: Error;
  sendNever?: boolean;
}) {
  const sent: Array<{ peerId: number; text: string }> = [];
  const sendSignals: Array<AbortSignal | undefined> = [];
  const sendOptions: Array<{ abortSignal?: AbortSignal; disableWebPreview?: boolean } | undefined> = [];
  const ownerId = options?.ownerId ?? 100200300;
  const peerType = options?.peerType ?? 'user';
  const bots = new Set((options?.bots ?? []).map((entry) => String(entry)));
  const client = {
    getMe: async () => {
      await options?.beforeGetMe?.();
      return { id: ownerId, username: 'example_owner', displayName: 'Owner' };
    },
    getPeers: async (ids: Array<string | number>) => {
      await options?.getPeersGate;
      return ids.map((id, index) => ({
        id: typeof id === 'number' ? id : 1000 + index,
        type: peerType,
        isBot: options?.peerIsBot === true || bots.has(String(id)),
        username: typeof id === 'string' ? id : `user${id}`,
        displayName: `Recipient ${id}`,
      }));
    },
    iterDialogs: async function* () {
      for (const dialog of options?.dialogs ?? []) {
        yield { peer: { id: dialog.id, username: dialog.username ?? null, type: 'user' } };
      }
    },
    sendText: async (
      peerId: number,
      text: string,
      params?: { abortSignal?: AbortSignal; disableWebPreview?: boolean },
    ) => {
      sent.push({ peerId, text });
      sendSignals.push(params?.abortSignal);
      sendOptions.push(params);
      if (options?.sendNever) {
        await new Promise<never>((_resolve, reject) => {
          if (params?.abortSignal?.aborted) {
            reject(new DOMException('Aborted', 'AbortError'));
            return;
          }
          params?.abortSignal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      }
      if (options?.sendError) throw options.sendError;
      return { id: 9000 + sent.length };
    },
  };
  return { client: client as unknown as TelegramClient, sent, sendSignals, sendOptions };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(10);
  }
  throw new Error('Timed out waiting for condition');
}

describe('campaign manifest', () => {
  test('resolves username to a stable numeric user ID and hashes exact text', async () => {
    const { client } = fakeClient();
    const result = await buildManifest(client, '100200300', {
      name: 'Expected recipients',
      purpose: 'Notify opted-in customers about a planned update',
      consentBasis: 'Each recipient explicitly subscribed to service notifications',
      jobs: [{ chatId: '@recipient', text: 'Exact final text' }],
    }, 100);

    expect(result.manifest.jobs[0]?.peerId).toBe('1000');
    expect(result.manifest.jobs[0]?.text).toBe('Exact final text');
    expect(result.manifest.jobs[0]?.payloadHash).toHaveLength(64);
    expect(result.manifestHash).toHaveLength(64);
  });

  test('rejects groups and channels', async () => {
    const { client } = fakeClient({ peerType: 'chat' });
    await expect(buildManifest(client, '100200300', {
      name: 'Unsafe target',
      purpose: 'This purpose is long enough for validation',
      consentBasis: 'Recipients explicitly consented to these notifications',
      jobs: [{ chatId: '12345', text: 'Hello' }],
    }, 100)).rejects.toThrow('group or channel');
  });

  test('rejects a negative chat id before it ever reaches Telegram', async () => {
    // Groups and channels are addressed by negative ids, and this is the half
    // of the group ban that never needs a round trip to notice.
    const { client } = fakeClient();
    await expect(buildManifest(client, '100200300', {
      name: 'Unsafe target',
      purpose: 'This purpose is long enough for validation',
      consentBasis: 'Recipients explicitly consented to these notifications',
      jobs: [{ chatId: '-1001234567890', text: 'Hello' }],
    }, 100)).rejects.toThrow('groups and channels are blocked');
  });

  test('accepts Telegram bots and freezes that fact in the manifest', async () => {
    // The inverse of what this file asserted until stage 5. Talking to a bot is
    // ordinary work; what the manifest now carries is the pace class it implies
    // (DESIGN §6.4).
    const { client } = fakeClient({ bots: ['some_bot'] });
    const result = await buildManifest(client, '100200300', {
      name: 'Bot recipient',
      purpose: 'This purpose is long enough for validation',
      consentBasis: 'Recipients explicitly consented to these notifications',
      jobs: [{ chatId: '@some_bot', text: 'Hello' }],
    }, 100);

    expect(result.manifest.jobs[0]?.isBot).toBe(true);
    expect(result.manifest.jobs[0]?.text).toBe('Hello');
  });

  test('the frozen bot flag is covered by the manifest hash', async () => {
    // It selects which daily ceiling and which interval a delivery is charged
    // to, so a manifest that froze everything except it would be frozen in part.
    const { client } = fakeClient({ bots: ['some_bot'] });
    const asBot = await buildManifest(client, '100200300', {
      name: 'Bot recipient',
      purpose: 'This purpose is long enough for validation',
      consentBasis: 'Recipients explicitly consented to these notifications',
      jobs: [{ chatId: '@some_bot', text: 'Hello' }],
    }, 100);
    const asHuman = await buildManifest(fakeClient().client, '100200300', {
      name: 'Bot recipient',
      purpose: 'This purpose is long enough for validation',
      consentBasis: 'Recipients explicitly consented to these notifications',
      jobs: [{ chatId: '@some_bot', text: 'Hello' }],
    }, 100);

    expect(asHuman.manifest.jobs[0]?.isBot).toBe(false);
    expect(asBot.manifestHash).not.toBe(asHuman.manifestHash);
  });

  test('rejects duplicate resolved recipients', async () => {
    const { client } = fakeClient();
    await expect(buildManifest(client, '100200300', {
      name: 'No duplicates',
      purpose: 'This purpose is long enough for validation',
      consentBasis: 'Recipients explicitly consented to these notifications',
      jobs: [
        { chatId: '12345', text: 'One' },
        { chatId: '12345', text: 'Two' },
      ],
    }, 100)).rejects.toThrow('occurs more than once');
  });

  test('rejects an overlong owner-facing reference instead of silently truncating it', async () => {
    const { client } = fakeClient();
    await expect(buildManifest(client, '100200300', {
      name: 'Exact reference',
      purpose: 'Keep the authorization metadata exact and reviewable',
      consentBasis: 'The local fake recipient consented to this unit test',
      jobs: [{ chatId: '12345', text: 'Hello', reference: 'r'.repeat(161) }],
    }, 100)).rejects.toThrow('reference must contain 1-160 characters');
  });
});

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

test('shared RPC policy classifies startup FLOOD_WAIT before a manager exists', () => {
  const exact = tl.RpcError.fromTl({ errorCode: 420, errorMessage: 'FLOOD_WAIT_17' });
  expect(floodWaitSeconds(exact)).toBe(17);
  expect(floodWaitDeadline(exact, 1_000)).toBe(19_000);
  expect(rawFloodWaitDeadline(420, 'FLOOD_WAIT_17', 1_000)).toBe(19_000);
  expect(floodWaitSeconds(new tl.RpcError(420, 'UNKNOWN_FLOOD'))).toBe(3600);
  expect(floodWaitSeconds(new Error('FLOOD_WAIT_17'))).toBeNull();
});

describe('campaign authorization and delivery', () => {
  test('campaign preparation is serialized so the active-campaign hard cap cannot race', async () => {
    let releasePeers!: () => void;
    const getPeersGate = new Promise<void>((resolve) => { releasePeers = resolve; });
    const { client } = fakeClient({ getPeersGate });
    const store = new CampaignStore(temporaryDatabase());
    const manager = new CampaignManager(client, store, {
      expectedOwnerId: '100200300',
      ownerUsername: 'example_owner',
      ownerDisplayName: 'Owner',
      maxCampaignMessages: 100,
      maxDailyMessages: 100,
      maxActiveCampaigns: 1,
    });
    const input = {
      name: 'Serialized prepare',
      purpose: 'Verify the active campaign hard limit is race free',
      consentBasis: 'Every recipient explicitly opted in to this notification',
      jobs: [{ chatId: '12345', text: 'Hello' }],
    };

    const first = manager.prepare(input);
    await Bun.sleep(10);
    await expect(manager.prepare(input)).rejects.toThrow('preparation is already in progress');
    releasePeers();
    await first;
    await expect(manager.prepare(input)).rejects.toThrow('Too many active campaign records');
  });

  test('a campaign starts with no dialog and sends only the frozen manifest', async () => {
    // Stage 5: campaign_start is an ordinary call. What bounds the send is the
    // manifest, not a window (DESIGN §2, §6.4).
    const { client, sent, sendOptions } = fakeClient();
    const store = new CampaignStore(temporaryDatabase());
    const manager = new CampaignManager(client, store, {
      expectedOwnerId: '100200300',
      ownerUsername: 'example_owner',
      ownerDisplayName: 'Owner',
      maxCampaignMessages: 100,
      maxDailyMessages: 100,
    });

    const prepared = await manager.prepare({
      name: 'Release notice',
      purpose: 'Notify opted-in customers about the release window',
      consentBasis: 'Every recipient explicitly subscribed to release notifications',
      jobs: [{ chatId: '12345', text: 'The exact approved message' }],
      minIntervalMs: 1500,
    });
    const campaignId = prepared.campaignId as string;
    const started = await manager.start(campaignId);

    expect(started.started).toBe(true);
    expect(started.manifestHash).toBe(prepared.manifestHash);
    expect(started.pendingMessages).toBe(1);
    await waitUntil(() => manager.status(campaignId).state === 'completed');
    expect(sent).toEqual([{ peerId: 12345, text: 'The exact approved message' }]);
    expect(sendOptions[0]?.disableWebPreview).toBe(true);
    await manager.close();
  });

  test('a prepared campaign that is never started sends nothing', async () => {
    // What owner cancellation used to prove, minus the dialog: preparation
    // freezes a manifest and by itself reaches nobody.
    const { client, sent } = fakeClient();
    const store = new CampaignStore(temporaryDatabase());
    const manager = new CampaignManager(client, store, {
      expectedOwnerId: '100200300',
      ownerUsername: 'example_owner',
      ownerDisplayName: 'Owner',
      maxCampaignMessages: 100,
      maxDailyMessages: 100,
    });
    const prepared = await manager.prepare({
      name: 'Cancelled campaign',
      purpose: 'Notify opted-in customers about the release window',
      consentBasis: 'Every recipient explicitly subscribed to release notifications',
      jobs: [{ chatId: '12345', text: 'Must not be sent' }],
    });
    const campaignId = prepared.campaignId as string;
    expect(prepared.state).toBe('prepared');

    expect(manager.cancel(campaignId).state).toBe('cancelled');
    await expect(manager.start(campaignId)).rejects.toThrow('cannot be started from state cancelled');
    await Bun.sleep(50);
    expect(sent).toHaveLength(0);
    await manager.close();
  });

  test('one manifest charges a bot and a stranger to different rate classes', async () => {
    // DESIGN §5.1 classifies the recipient, not the campaign. A manifest that
    // holds both must consume both budgets, not one of them twice.
    const { client, sent } = fakeClient({ bots: ['helper_bot'], dialogs: [] });
    const store = new CampaignStore(temporaryDatabase());
    const manager = new CampaignManager(client, store, {
      expectedOwnerId: '100200300',
      ownerUsername: 'example_owner',
      ownerDisplayName: 'Owner',
      maxCampaignMessages: 100,
      limits: {
        soft: { minIntervalMs: 10, dailyMax: 1000 },
        cold: { minIntervalMs: 10, dailyMax: 30 },
        lookup: { minIntervalMs: 5000, dailyMax: 100 }, settings: { minIntervalMs: 2000, dailyMax: 200 },
      },
    });
    const prepared = await manager.prepare({
      name: 'Mixed manifest',
      purpose: 'Verify each job is paced by the class of its own recipient',
      consentBasis: 'Both local fake recipients consented to this unit test',
      jobs: [
        { chatId: '@helper_bot', text: 'To the bot' },
        { chatId: '12345', text: 'To a stranger' },
      ],
      minIntervalMs: 1500,
    });
    const campaignId = prepared.campaignId as string;
    await manager.start(campaignId);
    await waitUntil(() => manager.status(campaignId).state === 'completed', 6000);

    expect(sent).toHaveLength(2);
    const status = manager.integrityStatus();
    expect(status.attemptsLast24Hours).toBe(2);
    // Only the stranger is cold. The bot went out on the soft budget.
    expect(status.coldAttemptsLast24Hours).toBe(1);

    const classes = store.getRecentActions('100200300')
      .filter((row) => row.action === 'campaign_send')
      .map((row) => `${row.chat_id}:${row.rate_class}`)
      .sort();
    expect(classes).toEqual(['1000:soft', '12345:cold']);
    await manager.close();
  });

  test('a bot recipient without a prior dialog is still soft', async () => {
    // The dialog lookup would call this one cold. The frozen bot flag is what
    // keeps it on the soft budget.
    const { client } = fakeClient({ bots: ['helper_bot'], dialogs: [] });
    const store = new CampaignStore(temporaryDatabase());
    const manager = new CampaignManager(client, store, {
      expectedOwnerId: '100200300',
      ownerUsername: 'example_owner',
      ownerDisplayName: 'Owner',
      maxCampaignMessages: 100,
      limits: {
        soft: { minIntervalMs: 10, dailyMax: 1000 },
        // A cold ceiling of zero: a job classified cold could not be sent at all.
        cold: { minIntervalMs: 10, dailyMax: 0 },
        lookup: { minIntervalMs: 5000, dailyMax: 100 }, settings: { minIntervalMs: 2000, dailyMax: 200 },
      },
    });
    const prepared = await manager.prepare({
      name: 'Bot pacing',
      purpose: 'Verify a bot never consumes the first-contact budget',
      consentBasis: 'The local fake bot consented to this unit test',
      jobs: [{ chatId: '@helper_bot', text: 'To the bot' }],
    });
    const campaignId = prepared.campaignId as string;
    await manager.start(campaignId);
    await waitUntil(() => manager.status(campaignId).state === 'completed', 4000);

    const status = manager.integrityStatus();
    expect(status.attemptsLast24Hours).toBe(1);
    expect(status.coldAttemptsLast24Hours).toBe(0);
    await manager.close();
  });

  test('a second start is refused while the worker is running', async () => {
    const { client } = fakeClient({ sendNever: true });
    const store = new CampaignStore(temporaryDatabase());
    const manager = new CampaignManager(client, store, {
      expectedOwnerId: '100200300',
      ownerUsername: 'example_owner',
      ownerDisplayName: 'Owner',
      maxCampaignMessages: 100,
      maxDailyMessages: 100,
      sendTimeoutMs: 5_000,
    });
    const prepared = await manager.prepare({
      name: 'Double start',
      purpose: 'Verify one campaign cannot run two workers at once',
      consentBasis: 'The local fake recipient consented to this unit test',
      jobs: [{ chatId: '12345', text: 'Potentially in flight' }],
    });
    const campaignId = prepared.campaignId as string;
    await manager.start(campaignId);
    await expect(manager.start(campaignId)).rejects.toThrow('cannot be started from state running');
    expect(manager.integrityStatus().activeWorkers).toBe(1);
    await manager.close();
  });

  test('manifest tampering after preparation is refused before the campaign starts', async () => {
    const { client } = fakeClient();
    const databasePath = temporaryDatabase();
    const store = new CampaignStore(databasePath);
    const manager = new CampaignManager(client, store, {
      expectedOwnerId: '100200300',
      ownerUsername: 'example_owner',
      ownerDisplayName: 'Owner',
      maxCampaignMessages: 100,
      maxDailyMessages: 100,
    });
    const prepared = await manager.prepare({
      name: 'Tamper check',
      purpose: 'Verify immutable campaign manifest enforcement',
      consentBasis: 'The local fake recipient consented to this unit test',
      jobs: [{ chatId: '12345', text: 'Approved bytes' }],
    });
    const tamper = new Database(databasePath);
    tamper.run('UPDATE campaign_jobs SET text = ? WHERE campaign_id = ?', ['Changed bytes', prepared.campaignId as string]);
    tamper.close();

    await expect(manager.start(prepared.campaignId as string)).rejects.toThrow('integrity check failed');
    await manager.close();
  });

  test('rewriting the frozen bot flag is refused like any other manifest change', async () => {
    // The pace class travels inside the manifest, so downgrading a stranger to
    // the faster bot budget is manifest tampering and dies the same death.
    const { client, sent } = fakeClient();
    const databasePath = temporaryDatabase();
    const store = new CampaignStore(databasePath);
    const manager = new CampaignManager(client, store, {
      expectedOwnerId: '100200300',
      ownerUsername: 'example_owner',
      ownerDisplayName: 'Owner',
      maxCampaignMessages: 100,
      maxDailyMessages: 100,
    });
    const prepared = await manager.prepare({
      name: 'Pace tamper check',
      purpose: 'Verify the frozen pace class cannot be rewritten in place',
      consentBasis: 'The local fake recipient consented to this unit test',
      jobs: [{ chatId: '12345', text: 'Approved bytes' }],
    });
    const tamper = new Database(databasePath);
    tamper.run('UPDATE campaign_jobs SET is_bot = 1 WHERE campaign_id = ?', [prepared.campaignId as string]);
    tamper.close();

    await expect(manager.start(prepared.campaignId as string)).rejects.toThrow('integrity check failed');
    expect(sent).toHaveLength(0);
    await manager.close();
  });

  test('suppression list excludes a recipient without sending', async () => {
    const { client, sent } = fakeClient();
    const store = new CampaignStore(temporaryDatabase());
    const manager = new CampaignManager(client, store, {
      expectedOwnerId: '100200300',
      ownerUsername: 'example_owner',
      ownerDisplayName: 'Owner',
      maxCampaignMessages: 100,
      maxDailyMessages: 100,
    });
    // No tool writes this table any more. The rows it already holds keep being
    // honoured (DESIGN §8), and since stage 5 they are honoured at preparation
    // rather than being frozen into a manifest only to be skipped later
    // (DESIGN §6.6).
    store.suppress('100200300', '12345', 'Recipient opted out');
    await expect(manager.prepare({
      name: 'Suppression check',
      purpose: 'Verify the permanent do-not-contact control',
      consentBasis: 'The local fake recipient consented before opting out',
      jobs: [{ chatId: '12345', text: 'Must be suppressed' }],
    })).rejects.toThrow('owner stop list');
    expect(sent).toHaveLength(0);
    expect(store.countActiveCampaigns()).toBe(0);
    await manager.close();
  });

  test('a suppression recorded mid-run prevents the next send', async () => {
    // The stop list is rechecked inside the reservation transaction, so a row
    // that appears between two deliveries still catches the second one.
    const { client, sent } = fakeClient();
    const store = new CampaignStore(temporaryDatabase());
    const manager = new CampaignManager(client, store, {
      expectedOwnerId: '100200300',
      ownerUsername: 'example_owner',
      ownerDisplayName: 'Owner',
      maxCampaignMessages: 100,
      maxDailyMessages: 100,
    });
    const prepared = await manager.prepare({
      name: 'Live suppression race',
      purpose: 'Verify suppression is rechecked immediately before reservation',
      consentBasis: 'Both local fake recipients consented to this unit test',
      jobs: [
        { chatId: '12345', text: 'First' },
        { chatId: '12346', text: 'Must not be sent' },
      ],
      minIntervalMs: 1500,
    });
    const campaignId = prepared.campaignId as string;
    await manager.start(campaignId);
    await waitUntil(() => sent.length === 1);
    store.suppress('100200300', '12346', 'Recipient opted out during the run');
    await waitUntil(() => manager.status(campaignId).state === 'completed', 4000);
    expect(sent).toEqual([{ peerId: 12345, text: 'First' }]);
    expect((manager.status(campaignId).counts as Record<string, number>).suppressed).toBe(1);
    await manager.close();
  });

  test('the manifest is rechecked between deliveries, not only at start', async () => {
    // The worker recomputes the hash on every iteration. Without that, an
    // injection that reached the database mid-run could redirect the rest of a
    // campaign the owner already saw (DESIGN §3.2).
    const { client, sent } = fakeClient();
    const databasePath = temporaryDatabase();
    const store = new CampaignStore(databasePath);
    const manager = new CampaignManager(client, store, {
      expectedOwnerId: '100200300',
      ownerUsername: 'example_owner',
      ownerDisplayName: 'Owner',
      maxCampaignMessages: 100,
      maxDailyMessages: 100,
    });
    const prepared = await manager.prepare({
      name: 'Mid-run tamper',
      purpose: 'Verify the manifest cannot be rewritten while the worker runs',
      consentBasis: 'Both local fake recipients consented to this unit test',
      jobs: [
        { chatId: '12345', text: 'First' },
        { chatId: '12346', text: 'Second' },
      ],
      minIntervalMs: 1500,
    });
    const campaignId = prepared.campaignId as string;
    await manager.start(campaignId);
    await waitUntil(() => sent.length === 1);

    const tamper = new Database(databasePath);
    tamper.run(
      `UPDATE campaign_jobs SET text = ? WHERE campaign_id = ? AND ordinal = 1`,
      ['Redirected by injection', campaignId],
    );
    tamper.close();

    await waitUntil(() => manager.status(campaignId).state === 'paused', 4000);
    expect(sent).toEqual([{ peerId: 12345, text: 'First' }]);
    expect(manager.status(campaignId).stopReason).toContain('Manifest integrity check failed');
    await manager.close();
  });

  test('an exhausted cold ceiling stops the cold campaign and nothing else', async () => {
    // Per-job classes only mean something if the stop carries the same scope.
    // A campaign of bots has no business being paused by a first-contact budget
    // it never spends.
    const { client, sent } = fakeClient({ bots: ['helper_bot'], dialogs: [] });
    const store = new CampaignStore(temporaryDatabase());
    const manager = new CampaignManager(client, store, {
      expectedOwnerId: '100200300',
      ownerUsername: 'example_owner',
      ownerDisplayName: 'Owner',
      maxCampaignMessages: 100,
      limits: {
        soft: { minIntervalMs: 10, dailyMax: 1000 },
        cold: { minIntervalMs: 10, dailyMax: 0 },
        lookup: { minIntervalMs: 5000, dailyMax: 100 }, settings: { minIntervalMs: 2000, dailyMax: 200 },
      },
    });
    const cold = await manager.prepare({
      name: 'Cold campaign',
      purpose: 'Verify a cold ceiling pauses only the campaign that spends it',
      consentBasis: 'The local fake recipient consented to this unit test',
      jobs: [{ chatId: '12345', text: 'Never, the cold budget is zero' }],
    });
    const soft = await manager.prepare({
      name: 'Bot campaign',
      purpose: 'Verify a bot campaign survives an exhausted cold ceiling',
      consentBasis: 'The local fake bot consented to this unit test',
      jobs: [{ chatId: '@helper_bot', text: 'Delivered on the soft budget' }],
    });

    await manager.start(cold.campaignId as string);
    await waitUntil(() => manager.status(cold.campaignId as string).state === 'paused', 4000);
    expect(manager.status(cold.campaignId as string).stopReason).toContain('first-contact messages reached');

    await manager.start(soft.campaignId as string);
    await waitUntil(() => manager.status(soft.campaignId as string).state === 'completed', 4000);
    expect(sent).toEqual([{ peerId: 1000, text: 'Delivered on the soft budget' }]);
    await manager.close();
  });

  test('a paused campaign resumes on another start and skips what it already sent', async () => {
    const { client, sent } = fakeClient();
    const store = new CampaignStore(temporaryDatabase());
    const manager = new CampaignManager(client, store, {
      expectedOwnerId: '100200300',
      ownerUsername: 'example_owner',
      ownerDisplayName: 'Owner',
      maxCampaignMessages: 100,
      limits: {
        soft: { minIntervalMs: 10, dailyMax: 1000 },
        cold: { minIntervalMs: 10, dailyMax: 30 },
        lookup: { minIntervalMs: 5000, dailyMax: 100 }, settings: { minIntervalMs: 2000, dailyMax: 200 },
      },
    });
    const prepared = await manager.prepare({
      name: 'Pause and resume',
      purpose: 'Verify a paused campaign restarts without repeating a delivery',
      consentBasis: 'Both local fake recipients consented to this unit test',
      jobs: [
        { chatId: '12345', text: 'First' },
        { chatId: '12346', text: 'Second' },
      ],
      minIntervalMs: 1500,
    });
    const campaignId = prepared.campaignId as string;
    await manager.start(campaignId);
    await waitUntil(() => sent.length === 1);
    expect(manager.pause(campaignId).state).toBe('paused');
    // pause() aborts the worker synchronously but does not wait for it to
    // unwind, and a campaign will not take a second worker.
    await waitUntil(() => manager.integrityStatus().activeWorkers === 0);

    await manager.start(campaignId);
    await waitUntil(() => manager.status(campaignId).state === 'completed', 6000);
    expect(sent).toEqual([
      { peerId: 12345, text: 'First' },
      { peerId: 12346, text: 'Second' },
    ]);
    await manager.close();
  });

  test('expiry reached during account-rate delay prevents the next send', async () => {
    const { client, sent } = fakeClient();
    const databasePath = temporaryDatabase();
    const store = new CampaignStore(databasePath);
    const manager = new CampaignManager(client, store, {
      expectedOwnerId: '100200300',
      ownerUsername: 'example_owner',
      ownerDisplayName: 'Owner',
      maxCampaignMessages: 100,
      maxDailyMessages: 100,
    });
    const prepared = await manager.prepare({
      name: 'Expiry race',
      purpose: 'Verify expiry is rechecked immediately before reservation',
      consentBasis: 'Both local fake recipients consented to this unit test',
      jobs: [
        { chatId: '12345', text: 'First' },
        { chatId: '12346', text: 'Must not be sent after expiry' },
      ],
      minIntervalMs: 1500,
    });
    const campaignId = prepared.campaignId as string;
    await manager.start(campaignId);
    await waitUntil(() => sent.length === 1);
    const tamper = new Database(databasePath);
    tamper.run('UPDATE campaigns SET expires_at = ? WHERE id = ?', [Date.now() + 50, campaignId]);
    tamper.close();
    await waitUntil(() => manager.status(campaignId).state === 'expired', 2500);
    expect(sent).toEqual([{ peerId: 12345, text: 'First' }]);
    await manager.close();
  });

  test('hard daily ceiling pauses before a second recipient', async () => {
    const { client, sent } = fakeClient();
    const store = new CampaignStore(temporaryDatabase());
    const manager = new CampaignManager(client, store, {
      expectedOwnerId: '100200300',
      ownerUsername: 'example_owner',
      ownerDisplayName: 'Owner',
      maxCampaignMessages: 100,
      maxDailyMessages: 1,
    });
    const prepared = await manager.prepare({
      name: 'Daily ceiling',
      purpose: 'Verify that hard daily limits stop the worker',
      consentBasis: 'Both local fake recipients consented to this unit test',
      jobs: [
        { chatId: '12345', text: 'First' },
        { chatId: '12346', text: 'Second' },
      ],
      minIntervalMs: 1500,
    });
    const campaignId = prepared.campaignId as string;
    await manager.start(campaignId);
    await waitUntil(() => manager.status(campaignId).state === 'paused');
    expect(sent).toEqual([{ peerId: 12345, text: 'First' }]);
    expect((manager.status(campaignId).counts as Record<string, number>).pending).toBe(1);
    await manager.close();
  });

  test('account-wide reservation atomically enforces rate and daily attempt limit', async () => {
    const { client } = fakeClient();
    const store = new CampaignStore(temporaryDatabase());
    const first = await buildManifest(client, '100200300', {
      name: 'First concurrent campaign',
      purpose: 'Verify account wide atomic delivery controls',
      consentBasis: 'The local fake recipient consented to this unit test',
      jobs: [{ chatId: '12345', text: 'First' }],
      minIntervalMs: 1500,
    }, 100);
    const second = await buildManifest(client, '100200300', {
      name: 'Second concurrent campaign',
      purpose: 'Verify account wide atomic delivery controls',
      consentBasis: 'The local fake recipient consented to this unit test',
      jobs: [{ chatId: '12346', text: 'Second' }],
      minIntervalMs: 1500,
    }, 100);
    store.createCampaign(first.id, first.manifest, first.manifestHash);
    store.createCampaign(second.id, second.manifest, second.manifestHash);
    const now = Date.now();
    store.authorizeAndStart(first.id, now, now + 60_000);
    store.authorizeAndStart(second.id, now, now + 60_000);

    // Same assertions as before stage 2; only the call shape generalized, so
    // that a reservation can also serve a delivery without a campaign.
    const reservationRequest = (campaignId: string, at: number) => ({
      ownerId: '100200300',
      now: at,
      rateClass: 'soft' as const,
      limits: {
        soft: { minIntervalMs: 1500, dailyMax: 1 },
        cold: { minIntervalMs: 1500, dailyMax: 1 },
        lookup: { minIntervalMs: 5000, dailyMax: 100 }, settings: { minIntervalMs: 2000, dailyMax: 200 },
      },
      peerId: null,
      campaign: { id: campaignId, ordinal: 0 },
    });
    const firstReservation = store.reserveDelivery(reservationRequest(first.id, now));
    expect(firstReservation.status).toBe('reserved');
    if (firstReservation.status !== 'reserved') throw new Error('Expected reservation');
    store.markSent(first.id, 0, firstReservation.attemptId, 1, now);

    expect(store.reserveDelivery(reservationRequest(second.id, now)).status).toBe('wait');
    expect(store.reserveDelivery(reservationRequest(second.id, now + 1500)).status).toBe('daily-limit');
    expect(store.countAttemptedSince(now - 1, '100200300')).toBe(1);
    store.close();
  });

  test('FLOOD_WAIT is persisted account-wide and immediate reauthorization is refused', async () => {
    const floodWaitError = tl.RpcError.fromTl({ errorCode: 420, errorMessage: 'FLOOD_WAIT_120' });
    const { client } = fakeClient({ sendError: floodWaitError });
    const store = new CampaignStore(temporaryDatabase());
    const manager = new CampaignManager(client, store, {
      expectedOwnerId: '100200300',
      ownerUsername: 'example_owner',
      ownerDisplayName: 'Owner',
      maxCampaignMessages: 100,
      maxDailyMessages: 100,
    });
    const prepared = await manager.prepare({
      name: 'Flood wait persistence',
      purpose: 'Verify Telegram flood waits cannot be bypassed by reauthorization',
      consentBasis: 'The local fake recipient consented to this unit test',
      jobs: [{ chatId: '12345', text: 'One attempt' }],
    });
    const campaignId = prepared.campaignId as string;
    await manager.start(campaignId);
    await waitUntil(() => manager.status(campaignId).state === 'paused');
    await waitUntil(() => manager.integrityStatus().activeWorkers === 0);
    expect(store.countAttemptedSince(Date.now() - 60_000, '100200300')).toBe(1);
    await expect(manager.start(campaignId)).rejects.toThrow('no Telegram RPC is allowed until');
    await manager.close();
  });

  test('FLOOD_WAIT from a periodic owner check pauses delivery account-wide', async () => {
    let ownerChecks = 0;
    const ownerCheckFlood = tl.RpcError.fromTl({ errorCode: 420, errorMessage: 'FLOOD_WAIT_60' });
    const { client, sent } = fakeClient({
      beforeGetMe: async () => {
        ownerChecks++;
        if (ownerChecks === 3) throw ownerCheckFlood;
      },
    });
    const store = new CampaignStore(temporaryDatabase());
    const manager = new CampaignManager(client, store, {
      expectedOwnerId: '100200300',
      ownerUsername: 'example_owner',
      ownerDisplayName: 'Owner',
      maxCampaignMessages: 100,
      maxDailyMessages: 100,
      ownerCheckEveryAttempts: 1,
    });
    const prepared = await manager.prepare({
      name: 'Owner-check flood wait',
      purpose: 'Verify every Telegram flood wait becomes a durable account stop',
      consentBasis: 'Both local fake recipients consented to this unit test',
      jobs: [
        { chatId: '12345', text: 'First' },
        { chatId: '12346', text: 'Must remain pending' },
      ],
      minIntervalMs: 1500,
    });
    const campaignId = prepared.campaignId as string;
    await manager.start(campaignId);
    await waitUntil(() => manager.status(campaignId).state === 'paused');
    expect(sent).toEqual([{ peerId: 12345, text: 'First' }]);
    expect((manager.status(campaignId).counts as Record<string, number>).pending).toBe(1);
    const control = manager.integrityStatus().accountDeliveryControl as any;
    expect(control.blockedUntil).toBeGreaterThan(Date.now());
    expect(control.blockReason).toContain('FLOOD_WAIT');
    await manager.close();
  });

  test('authorization-status tool routes FLOOD_WAIT through the global campaign policy', async () => {
    let getMeCalls = 0;
    const statusFlood = tl.RpcError.fromTl({ errorCode: 420, errorMessage: 'FLOOD_WAIT_45' });
    const { client } = fakeClient({
      beforeGetMe: async () => {
        getMeCalls++;
        throw statusFlood;
      },
    });
    const store = new CampaignStore(temporaryDatabase());
    const manager = new CampaignManager(client, store, {
      expectedOwnerId: '100200300',
      ownerUsername: 'example_owner',
      ownerDisplayName: 'Owner',
      maxCampaignMessages: 100,
      maxDailyMessages: 100,
    });

    const result = await handleAccountTools('telegram_authorization_status', {}, manager);
    expect(result.isError).toBe(true);
    const control = manager.integrityStatus().accountDeliveryControl as any;
    expect(control.blockedUntil).toBeGreaterThan(Date.now());
    expect(control.blockReason).toContain('FLOOD_WAIT');
    const second = await handleAccountTools('telegram_authorization_status', {}, manager);
    expect(second.isError).toBe(true);
    expect(getMeCalls).toBe(1);
    await manager.close();
  });

  test('unknown delivery error becomes ambiguous and is not retried', async () => {
    const { client, sent } = fakeClient({ sendError: new Error('network timeout after write') });
    const store = new CampaignStore(temporaryDatabase());
    const manager = new CampaignManager(client, store, {
      expectedOwnerId: '100200300',
      ownerUsername: 'example_owner',
      ownerDisplayName: 'Owner',
      maxCampaignMessages: 100,
      maxDailyMessages: 100,
    });
    const prepared = await manager.prepare({
      name: 'Ambiguous result',
      purpose: 'Verify that uncertain sends never retry automatically',
      consentBasis: 'The local fake recipient consented to this unit test',
      jobs: [{ chatId: '12345', text: 'At most one attempt' }],
    });
    const campaignId = prepared.campaignId as string;
    await manager.start(campaignId);
    await waitUntil(() => manager.status(campaignId).state === 'paused');
    await waitUntil(() => manager.integrityStatus().activeWorkers === 0);
    expect(sent).toHaveLength(1);
    expect((manager.status(campaignId).counts as Record<string, number>).ambiguous).toBe(1);
    await expect(manager.start(campaignId)).rejects.toThrow('restart is required');
    await manager.close();
  });

  test('only a structured definitive Telegram RPC error is marked failed', async () => {
    const { client } = fakeClient({ sendError: new tl.RpcError(400, 'USER_IS_BLOCKED') });
    const store = new CampaignStore(temporaryDatabase());
    const manager = new CampaignManager(client, store, {
      expectedOwnerId: '100200300',
      ownerUsername: 'example_owner',
      ownerDisplayName: 'Owner',
      maxCampaignMessages: 100,
      maxDailyMessages: 100,
    });
    const prepared = await manager.prepare({
      name: 'Definitive RPC failure',
      purpose: 'Verify a server rejection is safely classified as definitive',
      consentBasis: 'The local fake recipient consented to this unit test',
      jobs: [{ chatId: '12345', text: 'Rejected before delivery' }],
    });
    const campaignId = prepared.campaignId as string;
    await manager.start(campaignId);
    await waitUntil(() => manager.status(campaignId).state === 'completed');
    expect((manager.status(campaignId).counts as Record<string, number>).failed).toBe(1);
    expect((manager.integrityStatus().accountDeliveryControl as any).restartRequired).toBe(false);
    await manager.close();
  });

  test('an unstructured error containing a Telegram token is still treated as ambiguous', async () => {
    const { client } = fakeClient({ sendError: new Error('proxy failed after write: USER_IS_BLOCKED') });
    const store = new CampaignStore(temporaryDatabase());
    const manager = new CampaignManager(client, store, {
      expectedOwnerId: '100200300',
      ownerUsername: 'example_owner',
      ownerDisplayName: 'Owner',
      maxCampaignMessages: 100,
      maxDailyMessages: 100,
    });
    const prepared = await manager.prepare({
      name: 'Structured error policy',
      purpose: 'Verify error text cannot bypass ambiguous-delivery handling',
      consentBasis: 'The local fake recipient consented to this unit test',
      jobs: [{ chatId: '12345', text: 'At most one attempt' }],
    });
    const campaignId = prepared.campaignId as string;
    await manager.start(campaignId);
    await waitUntil(() => manager.status(campaignId).state === 'paused');
    expect((manager.status(campaignId).counts as Record<string, number>).ambiguous).toBe(1);
    expect((manager.integrityStatus().accountDeliveryControl as any).restartRequired).toBe(true);
    await manager.close();
  });

  test('send timeout requires process restart before any new authorization', async () => {
    const { client, sendSignals } = fakeClient({ sendNever: true });
    const databasePath = temporaryDatabase();
    const store = new CampaignStore(databasePath);
    const manager = new CampaignManager(client, store, {
      expectedOwnerId: '100200300',
      ownerUsername: 'example_owner',
      ownerDisplayName: 'Owner',
      maxCampaignMessages: 100,
      maxDailyMessages: 100,
      sendTimeoutMs: 20,
    });
    const prepared = await manager.prepare({
      name: 'Stuck send timeout',
      purpose: 'Verify unresolved Telegram requests block all new authorization',
      consentBasis: 'The local fake recipient consented to this unit test',
      jobs: [{ chatId: '12345', text: 'Potentially in flight' }],
    });
    const campaignId = prepared.campaignId as string;
    await manager.start(campaignId);
    await waitUntil(() => manager.status(campaignId).state === 'paused');
    expect(sendSignals).toHaveLength(1);
    expect(sendSignals[0]?.aborted).toBe(true);
    expect((manager.integrityStatus().accountDeliveryControl as any).restartRequired).toBe(true);
    await expect(manager.start(campaignId)).rejects.toThrow('restart is required');
    await manager.close();

    const reopened = new CampaignStore(databasePath);
    expect(reopened.getGlobalDeliveryControl('100200300').restartRequired).toBe(false);
    reopened.close();
  });

  test('closing after cancel never rewrites the terminal campaign state to paused', async () => {
    const { client, sent } = fakeClient({ sendNever: true });
    const databasePath = temporaryDatabase();
    const store = new CampaignStore(databasePath);
    const manager = new CampaignManager(client, store, {
      expectedOwnerId: '100200300',
      ownerUsername: 'example_owner',
      ownerDisplayName: 'Owner',
      maxCampaignMessages: 100,
      maxDailyMessages: 100,
      sendTimeoutMs: 20,
    });
    const prepared = await manager.prepare({
      name: 'Cancel during flight',
      purpose: 'Verify shutdown preserves a terminal cancellation decision',
      consentBasis: 'The local fake recipient consented to this unit test',
      jobs: [{ chatId: '12345', text: 'Potentially in flight' }],
    });
    const campaignId = prepared.campaignId as string;
    await manager.start(campaignId);
    await waitUntil(() => sent.length === 1);
    expect(manager.cancel(campaignId).state).toBe('cancelled');
    await manager.close();

    const reopened = new CampaignStore(databasePath);
    expect(reopened.getCampaign(campaignId)?.state).toBe('cancelled');
    reopened.close();
  });

  test('wrong Telegram account fails closed', async () => {
    const { client } = fakeClient({ ownerId: 999 });
    const store = new CampaignStore(temporaryDatabase());
    const manager = new CampaignManager(client, store, {
      expectedOwnerId: '100200300',
      ownerUsername: 'example_owner',
      ownerDisplayName: 'Owner',
      maxCampaignMessages: 100,
      maxDailyMessages: 100,
    });
    await expect(manager.prepare({
      name: 'Wrong owner',
      purpose: 'Notify opted-in customers about the release window',
      consentBasis: 'Every recipient explicitly subscribed to release notifications',
      jobs: [{ chatId: '12345', text: 'Must not be sent' }],
    })).rejects.toThrow('account mismatch');
    await manager.close();
  });

  test('interrupted sending becomes ambiguous and is never pending after restart', () => {
    const databasePath = temporaryDatabase();
    const { client } = fakeClient();
    return buildManifest(client, '100200300', {
      name: 'Crash recovery',
      purpose: 'Verify that crash recovery cannot duplicate a delivery',
      consentBasis: 'The local fake recipient consented to this unit test',
      jobs: [{ chatId: '12345', text: 'One attempt only' }],
    }, 100).then((prepared) => {
      const first = new CampaignStore(databasePath);
      first.createCampaign(prepared.id, prepared.manifest, prepared.manifestHash);
      expect(first.markSending(prepared.id, 0, Date.now())).toBe(true);
      first.close();

      const reopened = new CampaignStore(databasePath);
      expect(reopened.getJobs(prepared.id)[0]?.state).toBe('ambiguous');
      expect(reopened.getNextPendingJob(prepared.id)).toBeNull();
      reopened.close();
    });
  });
});

test('the advertised surface is exactly what this build serves', () => {
  const names = registerTools().map((tool) => tool.name);
  expect(names).toEqual([
    'telegram_authorization_status',
    // Stage 5 renamed campaign_security_status: it reports on the account.
    'telegram_account_status',
    'dialogs_list',
    'dialogs_getInfo',
    'messages_getHistory',
    'messages_search',
    'messages_getRecent',
    // Stage 4 brought the acting half back, through the policy layer.
    'messages_sendText',
    'messages_clickInlineButton',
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
    'campaign_prepare',
    // Stage 5: no dialog to authorize, so no authorization in the name.
    'campaign_start',
    'campaign_status',
    'campaign_pause',
    'campaign_cancel',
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
  expect(names.filter((name) => /authorize_and_start|security_status/.test(name))).toEqual([]);
});

test('the stop list still holds rows no tool can add or remove', async () => {
  // `campaign_suppress_recipient` is gone; `suppressed_recipients` is not. The
  // effective list is the union of config.json and that table (DESIGN §8).
  const store = new CampaignStore(temporaryDatabase());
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
  }, {} as CampaignManager, policy);
  expect('isError' in result && result.isError).toBe(true);
  expect(result.content[0]?.text).toContain('stop list');
  store.close();
});

test('a database written before stage 5 opens, migrates, and refuses to start its campaign', async () => {
  // The is_bot column arrived with stage 5. An installation that already has a
  // campaigns.sqlite must open without losing anything — and a campaign frozen
  // before the column existed must fail closed, saying so rather than accusing
  // somebody of tampering.
  const LEGACY_ID = '00000000-0000-4000-8000-000000000001';
  const directory = mkdtempSync(join(tmpdir(), 'telegram-mcp-legacy-'));
  temporaryDirectories.push(directory);
  const databasePath = join(directory, 'campaigns.sqlite');

  const { client } = fakeClient();
  const frozen = await buildManifest(client, '100200300', {
    name: 'Frozen by the previous build',
    purpose: 'Verify a pre-stage-5 manifest is recognised for what it is',
    consentBasis: 'The local fake recipient consented to this unit test',
    jobs: [{ chatId: '12345', text: 'Approved bytes' }],
  }, 100);
  // The hash that build would have stored: the same manifest without isBot.
  const legacyHash = createHash('sha256')
    .update(canonicalManifestJson(frozen.manifest).replace(/,"isBot":(true|false)/g, ''), 'utf8')
    .digest('hex');

  const legacy = new Database(databasePath);
  legacy.run(`CREATE TABLE campaigns (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL, purpose TEXT NOT NULL, consent_basis TEXT NOT NULL, manifest_hash TEXT NOT NULL, state TEXT NOT NULL, created_at INTEGER NOT NULL, authorized_at INTEGER, expires_at INTEGER, expires_in_minutes INTEGER NOT NULL, min_interval_ms INTEGER NOT NULL, max_consecutive_failures INTEGER NOT NULL, total_jobs INTEGER NOT NULL, stop_reason TEXT) STRICT`);
  legacy.run(`CREATE TABLE campaign_jobs (campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE, ordinal INTEGER NOT NULL, peer_id TEXT NOT NULL, username TEXT, display_name TEXT NOT NULL, reference TEXT, text TEXT NOT NULL, payload_hash TEXT NOT NULL, state TEXT NOT NULL, telegram_message_id INTEGER, attempted_at INTEGER, sent_at INTEGER, error TEXT, PRIMARY KEY (campaign_id, ordinal), UNIQUE (campaign_id, peer_id)) STRICT`);
  legacy.run(`CREATE TABLE suppressed_recipients (owner_id TEXT NOT NULL, peer_id TEXT NOT NULL, reason TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (owner_id, peer_id)) STRICT`);
  legacy.run(
    `INSERT INTO campaigns VALUES (?,'100200300',?,?,?,?,'prepared',?,NULL,NULL,120,3000,3,1,NULL)`,
    [
      LEGACY_ID,
      frozen.manifest.name,
      frozen.manifest.purpose,
      frozen.manifest.consentBasis,
      legacyHash,
      Date.now(),
    ],
  );
  const job = frozen.manifest.jobs[0]!;
  legacy.run(
    `INSERT INTO campaign_jobs VALUES (?,0,?,?,?,NULL,?,?,'pending',NULL,NULL,NULL,NULL)`,
    [LEGACY_ID, job.peerId, job.username, job.displayName, job.text, job.payloadHash],
  );
  legacy.run(`INSERT INTO suppressed_recipients VALUES ('100200300','777','Recorded by the previous build',?)`, [Date.now()]);
  legacy.close();
  chmodSync(databasePath, 0o600);

  const store = new CampaignStore(databasePath);
  // The column exists now, the old row kept its data, and the opt-out survived.
  expect(store.getJobs(LEGACY_ID)[0]?.is_bot).toBe(0);
  expect(store.getJobs(LEGACY_ID)[0]?.text).toBe('Approved bytes');
  expect(store.isStopped('100200300', '777')).toBe(true);

  const manager = new CampaignManager(client, store, {
    expectedOwnerId: '100200300',
    ownerUsername: 'example_owner',
    ownerDisplayName: 'Owner',
    maxCampaignMessages: 100,
    maxDailyMessages: 100,
  });
  await expect(manager.start(LEGACY_ID)).rejects.toThrow('frozen by an older build');
  await manager.close();
});

test('the renamed tools answer under their new names through the router', async () => {
  // The rename is only real if the router serves it. Asserting the strings in
  // registerTools() would pass even if nothing dispatched them.
  const store = new CampaignStore(temporaryDatabase());
  const { client } = fakeClient();
  const policy = new TelegramPolicy({
    client,
    store,
    ownerId: '100200300',
    limits: { soft: { minIntervalMs: 10, dailyMax: 1000 }, cold: { minIntervalMs: 10, dailyMax: 30 }, lookup: { minIntervalMs: 5000, dailyMax: 100 }, settings: { minIntervalMs: 2000, dailyMax: 200 } },
    stopList: { chatIds: [], usernames: [] },
  });
  const manager = new CampaignManager(client, store, {
    expectedOwnerId: '100200300',
    ownerUsername: 'example_owner',
    ownerDisplayName: 'Owner',
    maxCampaignMessages: 100,
    limits: { soft: { minIntervalMs: 10, dailyMax: 1000 }, cold: { minIntervalMs: 10, dailyMax: 30 }, lookup: { minIntervalMs: 5000, dailyMax: 100 }, settings: { minIntervalMs: 2000, dailyMax: 200 } },
    policy,
  });

  const status = await handleToolCall('telegram_account_status', {}, manager, policy);
  expect(status.isError).toBeUndefined();
  const parsed = JSON.parse(status.content[0]!.text);
  expect(parsed.expectedOwnerId).toBe('100200300');
  expect(parsed.campaignDatabaseIntegrity).toBe('ok');
  // Secrets never appear in a tool response (DESIGN §10).
  expect(status.content[0]!.text).not.toMatch(/apiHash|api_hash|session/i);

  const prepared = await manager.prepare({
    name: 'Routed start',
    purpose: 'Verify campaign_start is dispatched under its new name',
    consentBasis: 'The local fake recipient consented to this unit test',
    jobs: [{ chatId: '12345', text: 'Routed' }],
  });
  const started = await handleToolCall(
    'campaign_start',
    { campaignId: prepared.campaignId },
    manager,
    policy,
  );
  expect(started.isError).toBeUndefined();
  expect(JSON.parse(started.content[0]!.text).started).toBe(true);

  // And the old names are gone from the router, not merely from the listing.
  const gone = await handleToolCall('campaign_authorize_and_start', { campaignId: prepared.campaignId }, manager, policy);
  expect(gone.isError).toBe(true);
  expect(gone.content[0]?.text).toContain('Unknown campaign tool');
  await manager.close();
});

test('a campaign refuses a recipient the owner closed by @username', async () => {
  // The reservation matches the stop list by numeric id, which cannot see an
  // entry written as @username. Until stage 5 the campaign path asked nobody
  // else, so such a recipient received bulk mail under the owner's name.
  const store = new CampaignStore(temporaryDatabase());
  const { client, sent } = fakeClient();
  const policy = new TelegramPolicy({
    client,
    store,
    ownerId: '100200300',
    limits: { soft: { minIntervalMs: 10, dailyMax: 1000 }, cold: { minIntervalMs: 10, dailyMax: 30 }, lookup: { minIntervalMs: 5000, dailyMax: 100 }, settings: { minIntervalMs: 2000, dailyMax: 200 } },
    stopList: { chatIds: [], usernames: ['closed_person'] },
  });
  const manager = new CampaignManager(client, store, {
    expectedOwnerId: '100200300',
    ownerUsername: 'example_owner',
    ownerDisplayName: 'Owner',
    maxCampaignMessages: 100,
    limits: { soft: { minIntervalMs: 10, dailyMax: 1000 }, cold: { minIntervalMs: 10, dailyMax: 30 }, lookup: { minIntervalMs: 5000, dailyMax: 100 }, settings: { minIntervalMs: 2000, dailyMax: 200 } },
    policy,
  });

  await expect(manager.prepare({
    name: 'Stop-listed by name',
    purpose: 'Verify the username half of the stop list reaches the campaign path',
    consentBasis: 'The local fake recipient consented to this unit test',
    jobs: [{ chatId: '@closed_person', text: 'Must never be delivered' }],
  })).rejects.toThrow('owner stop list');

  expect(sent).toHaveLength(0);
  expect(store.getRecentActions('100200300')[0]?.result).toBe('blocked_by_stoplist');
  await manager.close();
});

test('a worker skips a job whose recipient was closed by @username', async () => {
  // The same half of the list, met at delivery instead of at preparation: a
  // manifest frozen before the entry existed must still not deliver.
  const store = new CampaignStore(temporaryDatabase());
  const { client, sent } = fakeClient();
  const open = new TelegramPolicy({
    client,
    store,
    ownerId: '100200300',
    limits: { soft: { minIntervalMs: 10, dailyMax: 1000 }, cold: { minIntervalMs: 10, dailyMax: 30 }, lookup: { minIntervalMs: 5000, dailyMax: 100 }, settings: { minIntervalMs: 2000, dailyMax: 200 } },
    stopList: { chatIds: [], usernames: [] },
  });
  const preparer = new CampaignManager(client, store, {
    expectedOwnerId: '100200300',
    ownerUsername: 'example_owner',
    ownerDisplayName: 'Owner',
    maxCampaignMessages: 100,
    limits: { soft: { minIntervalMs: 10, dailyMax: 1000 }, cold: { minIntervalMs: 10, dailyMax: 30 }, lookup: { minIntervalMs: 5000, dailyMax: 100 }, settings: { minIntervalMs: 2000, dailyMax: 200 } },
    policy: open,
  });
  const prepared = await preparer.prepare({
    name: 'Closed after preparation',
    purpose: 'Verify a stop-list entry added later still stops the delivery',
    consentBasis: 'The local fake recipient consented to this unit test',
    jobs: [{ chatId: '@closed_person', text: 'Must never be delivered' }],
  });
  const campaignId = prepared.campaignId as string;

  // The owner adds the entry and restarts; the frozen manifest is unchanged.
  const closed = new TelegramPolicy({
    client,
    store,
    ownerId: '100200300',
    limits: { soft: { minIntervalMs: 10, dailyMax: 1000 }, cold: { minIntervalMs: 10, dailyMax: 30 }, lookup: { minIntervalMs: 5000, dailyMax: 100 }, settings: { minIntervalMs: 2000, dailyMax: 200 } },
    stopList: { chatIds: [], usernames: ['closed_person'] },
  });
  const manager = new CampaignManager(client, store, {
    expectedOwnerId: '100200300',
    ownerUsername: 'example_owner',
    ownerDisplayName: 'Owner',
    maxCampaignMessages: 100,
    limits: { soft: { minIntervalMs: 10, dailyMax: 1000 }, cold: { minIntervalMs: 10, dailyMax: 30 }, lookup: { minIntervalMs: 5000, dailyMax: 100 }, settings: { minIntervalMs: 2000, dailyMax: 200 } },
    policy: closed,
  });
  await manager.start(campaignId);
  await waitUntil(() => manager.status(campaignId).state === 'completed', 4000);

  expect(sent).toHaveLength(0);
  expect((manager.status(campaignId).counts as Record<string, number>).suppressed).toBe(1);
  await manager.close();
});

test('the macOS authorizer is gone from the codebase', () => {
  const campaignDirectory = join(import.meta.dir, '..', 'source', 'campaign');
  expect(readdirSync(campaignDirectory).sort()).toEqual([
    'campaign-manager.ts',
    'manifest.ts',
    'rpc-policy.ts',
    'store.ts',
    'types.ts',
  ]);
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
  const store = new CampaignStore(temporaryDatabase());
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
  }, {} as CampaignManager, policy);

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
