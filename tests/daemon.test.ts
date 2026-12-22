import { IS_WINDOWS, posixTest, removeTemporary } from './support/platform.js';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createMcpServer } from '../source/server/mcp-endpoint.js';
import { TelegramDaemon, defaultRetryDelayMs, type DaemonRuntime } from '../source/server/daemon.js';
import { runProxy } from '../source/server/socket-proxy.js';
import { daemonSocketPath } from '../source/server/socket-path.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

let pipeCounter = 0;
/** A fresh socket address: a file in a temp directory, or a named pipe on Windows. */
function socketAddress(directory: string, name = 's.sock'): string {
  if (IS_WINDOWS) return `\\\\.\\pipe\\tgd-test-${process.pid}-${++pipeCounter}`;
  return join(directory, name);
}

function socketDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'tgd-'));
  cleanups.push(() => removeTemporary(directory));
  return directory;
}

function fakeRuntime(): DaemonRuntime {
  let closed = false;
  return {
    // Tool calls in these tests never get past the unknown-tool check, so the
    // policy and the account report are never touched.
    account: {} as DaemonRuntime['account'],
    policy: {} as DaemonRuntime['policy'],
    username: 'fake',
    close: async () => { closed = true; void closed; },
  };
}

async function startDaemon(socketPath: string, startRuntime: () => Promise<DaemonRuntime>, retryDelayMs?: () => number) {
  const daemon = new TelegramDaemon({
    socketPath,
    startRuntime,
    createServer: createMcpServer,
    ...(retryDelayMs ? { retryDelayMs } : {}),
    log: () => {},
  });
  await daemon.start();
  cleanups.push(() => daemon.stop());
  return daemon;
}

/** One agent session: a proxy on in-memory stdio, with a line-reading client. */
function agentSession(socketPath: string, connectTimeoutMs = 2_000) {
  const input = new PassThrough();
  const output = new PassThrough();
  const received: any[] = [];
  const waiters: Array<{ id: unknown; resolve: (message: any) => void }> = [];
  let buffer = '';
  output.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let newline: number;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const message = JSON.parse(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      received.push(message);
      const index = waiters.findIndex((waiter) => waiter.id === message.id);
      if (index >= 0) waiters.splice(index, 1)[0]?.resolve(message);
    }
  });
  const exit = runProxy({ socketPath, input, output, connectTimeoutMs, retryIntervalMs: 50, log: () => {} });
  let nextId = 1;
  const request = (method: string, params: Record<string, unknown> = {}) => {
    const id = nextId++;
    const answer = new Promise<any>((resolve) => waiters.push({ id, resolve }));
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return answer;
  };
  const notify = (method: string) => input.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`);
  const initialize = async () => {
    const answer = await request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    });
    notify('notifications/initialized');
    return answer;
  };
  const close = async () => {
    input.end();
    await exit;
  };
  cleanups.push(close);
  return { request, initialize, close, received, exit };
}

describe('shared daemon', () => {
  test('several agent sessions use one daemon at the same time', async () => {
    const socketPath = socketAddress(socketDirectory());
    let starts = 0;
    await startDaemon(socketPath, async () => { starts += 1; return fakeRuntime(); });

    const sessions = [agentSession(socketPath), agentSession(socketPath), agentSession(socketPath)];
    const handshakes = await Promise.all(sessions.map((session) => session.initialize()));
    for (const handshake of handshakes) {
      expect(handshake.result.serverInfo.name).toBe('telegram-mcp');
    }
    const lists = await Promise.all(sessions.map((session) => session.request('tools/list')));
    for (const list of lists) {
      expect(list.result.tools.map((tool: { name: string }) => tool.name)).toContain('messages_sendText');
    }
    // One Telegram connection for all of them.
    expect(starts).toBe(1);
  });

  posixTest('the socket is private to the owner and only replaces a stale socket', async () => {
    const directory = socketDirectory();
    const socketPath = join(directory, 's.sock');
    await startDaemon(socketPath, async () => fakeRuntime());
    expect(statSync(socketPath).mode & 0o777).toBe(0o600);

    const notASocket = join(directory, 'file.sock');
    writeFileSync(notASocket, 'keep me');
    const daemon = new TelegramDaemon({
      socketPath: notASocket,
      startRuntime: async () => fakeRuntime(),
      createServer: createMcpServer,
      log: () => {},
    });
    await expect(daemon.start()).rejects.toThrow('Refusing to replace a non-socket file');
  });

  test('tools are listed while Telegram is connecting, and a call says why it cannot run', async () => {
    const socketPath = socketAddress(socketDirectory());
    let release: (runtime: DaemonRuntime) => void = () => {};
    await startDaemon(socketPath, () => new Promise((resolve) => { release = resolve; }));

    const session = agentSession(socketPath);
    await session.initialize();
    const list = await session.request('tools/list');
    expect(list.result.tools.length).toBeGreaterThan(0);

    const early = await session.request('tools/call', { name: 'telegram_authorization_status', arguments: {} });
    expect(JSON.stringify(early)).toContain('still connecting');

    release(fakeRuntime());
    await Bun.sleep(20);
    const later = await session.request('tools/call', { name: 'no_such_tool', arguments: {} });
    expect(JSON.stringify(later)).not.toContain('still connecting');
  });

  test('a FLOOD_WAIT at startup is reported with its deadline and retried after it', async () => {
    const socketPath = socketAddress(socketDirectory());
    const blockedUntil = Date.now() + 60_000;
    let attempts = 0;
    await startDaemon(
      socketPath,
      async () => {
        attempts += 1;
        throw Object.assign(new Error('Telegram FLOOD_WAIT is active'), { blockedUntil });
      },
      () => 60_000,
    );
    const session = agentSession(socketPath);
    await session.initialize();
    const answer = await session.request('tools/call', { name: 'dialogs_list', arguments: {} });
    expect(JSON.stringify(answer)).toContain('Telegram is not connected: Telegram FLOOD_WAIT is active');
    expect(JSON.stringify(answer)).toContain('Next connection attempt at');
    expect(attempts).toBe(1);

    const now = 1_000_000;
    expect(defaultRetryDelayMs({ blockedUntil: now + 21_000 }, 1, now)).toBe(22_000);
    expect(defaultRetryDelayMs(new Error('network'), 1, now)).toBe(5_000);
    expect(defaultRetryDelayMs(new Error('network'), 20, now)).toBe(300_000);
  });

  // Re-listening on the same pipe name inside one process fails in Bun on
  // Windows; a real daemon restart is a new process.
  posixTest('a daemon restart does not drop the agent session', async () => {
    const socketPath = socketAddress(socketDirectory());
    const first = new TelegramDaemon({
      socketPath,
      startRuntime: async () => fakeRuntime(),
      createServer: createMcpServer,
      log: () => {},
    });
    await first.start();

    const session = agentSession(socketPath);
    await session.initialize();
    expect((await session.request('tools/list')).result.tools.length).toBeGreaterThan(0);

    await first.stop();
    // A request written before the proxy sees the close is answered as "outcome
    // unknown", which the next test covers. Linux reports the close a tick later.
    await Bun.sleep(50);
    await startDaemon(socketPath, async () => fakeRuntime());

    // No new initialize from the agent: the proxy replays the handshake and
    // swallows the duplicate answer.
    const list = await session.request('tools/list');
    expect(list.result.tools.length).toBeGreaterThan(0);
    const initializeAnswers = session.received.filter((message) => message.result?.serverInfo);
    expect(initializeAnswers).toHaveLength(1);
  });

  test('a request in flight when the daemon goes away is answered as unknown, not retried', async () => {
    const socketPath = socketAddress(socketDirectory());
    let release: (runtime: DaemonRuntime) => void = () => {};
    const daemon = new TelegramDaemon({
      socketPath,
      startRuntime: async () => fakeRuntime(),
      createServer: (runtime) => {
        const server = createMcpServer(runtime);
        // Hold every tool call open so the restart lands in the middle of it.
        const handlers = (server as unknown as { _requestHandlers: Map<string, unknown> })._requestHandlers;
        handlers.set('tools/call', () => new Promise((resolve) => { release = resolve as never; }));
        return server;
      },
      log: () => {},
    });
    await daemon.start();
    const session = agentSession(socketPath);
    await session.initialize();
    const pending = session.request('tools/call', { name: 'messages_sendText', arguments: {} });
    await Bun.sleep(20);
    await daemon.stop();
    const answer = await pending;
    expect(answer.error.message).toContain('outcome is unknown');
    void release;
  });

  test('without a daemon the agent gets an explicit error instead of hanging', async () => {
    const socketPath = socketAddress(socketDirectory());
    const session = agentSession(socketPath, 200);
    const answer = await session.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    });
    expect(answer.error.message).toContain('daemon is not running');
  });

  test('daemon and proxy agree on the socket next to the session file', () => {
    expect(daemonSocketPath('/x/TelegramMCP/session/session', false)).toBe('/x/TelegramMCP/session/telegram-mcp.sock');
  });

  test('on Windows the daemon listens on a per-installation named pipe', () => {
    const a = daemonSocketPath('C:\\Users\\u\\AppData\\Local\\TelegramMCP\\session\\session', true);
    const b = daemonSocketPath('D:\\other\\session\\session', true);
    expect(a).toMatch(/^\\\\\.\\pipe\\telegram-mcp-[0-9a-f]{16}$/);
    expect(a).not.toBe(b);
    // The same directory spelled differently is still the same installation.
    expect(daemonSocketPath('c:\\users\\u\\appdata\\local\\telegrammcp\\session\\session', true)).toBe(a);
  });
});
