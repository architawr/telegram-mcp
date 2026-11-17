import { connectLocalSocket, type LocalSocket } from './local-socket.js';
import type { Readable, Writable } from 'node:stream';

export type ProxyOptions = {
  socketPath: string;
  input: Readable;
  output: Writable;
  /** How long requests wait for the daemon before they are answered with an error. */
  connectTimeoutMs?: number;
  /** Pause between connection attempts. */
  retryIntervalMs?: number;
  log?: (message: string) => void;
};

type JsonRpcMessage = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
};

const DAEMON_DOWN =
  'The Telegram MCP daemon is not running. Start it with: launchctl kickstart gui/$(id -u)/local.telegram-mcp — or re-run install.sh.';
const CONNECTION_LOST =
  'The connection to the Telegram MCP daemon was lost while this request was running, so its outcome is unknown. If it was a send or a click, check the chat before repeating it.';

function parse(line: string): JsonRpcMessage | null {
  try {
    const value = JSON.parse(line);
    return typeof value === 'object' && value !== null ? value : null;
  } catch {
    return null;
  }
}

function idKey(id: string | number): string {
  return `${typeof id}:${String(id)}`;
}

/**
 * Pipes one agent session's stdio MCP stream into the daemon socket.
 *
 * Messages are passed through unchanged. The proxy reads them only to keep the
 * session alive across a daemon restart: it remembers the client's
 * `initialize` handshake, replays it on a new connection (swallowing the
 * duplicate response), and answers requests that were in flight on the lost
 * connection with an explicit "outcome unknown" error instead of leaving the
 * agent waiting forever. Nothing is retried.
 *
 * Resolves with the exit code once the agent closes its end.
 */
export function runProxy(options: ProxyOptions): Promise<number> {
  const connectTimeoutMs = options.connectTimeoutMs ?? 30_000;
  const retryIntervalMs = options.retryIntervalMs ?? 500;
  const log = options.log ?? ((message: string) => process.stderr.write(`TELEGRAM_MCP proxy: ${message}\n`));

  let socket: LocalSocket | null = null;
  let connected = false;
  let everConnected = false;
  let inputEnded = false;
  let finished = false;
  let downSince: number | null = Date.now();
  let gaveUp = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let inputBuffer = '';
  let socketBuffer = '';
  let initializeLine: string | null = null;
  let initializedLine: string | null = null;
  let replayCounter = 0;
  const replayIds = new Set<string>();
  const pending = new Map<string, string | number>();
  const queue: string[] = [];

  let resolveExit: (code: number) => void = () => {};
  const exit = new Promise<number>((resolve) => { resolveExit = resolve; });

  const writeOut = (line: string) => {
    options.output.write(`${line}\n`);
  };

  const answerError = (id: string | number, message: string) => {
    writeOut(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message } }));
  };

  const finish = (code: number) => {
    if (finished) return;
    finished = true;
    if (retryTimer) clearTimeout(retryTimer);
    socket?.end();
    resolveExit(code);
  };

  const failQueued = (message: string) => {
    for (const line of queue.splice(0)) {
      const parsed = parse(line);
      if (parsed && parsed.method && parsed.id !== undefined && parsed.id !== null) {
        pending.delete(idKey(parsed.id));
        answerError(parsed.id, message);
      }
    }
  };

  const sendToDaemon = (line: string) => {
    if (connected && socket) {
      socket.write(`${line}\n`);
      return;
    }
    if (gaveUp) {
      const parsed = parse(line);
      if (parsed && parsed.method && parsed.id !== undefined && parsed.id !== null) {
        pending.delete(idKey(parsed.id));
        answerError(parsed.id, DAEMON_DOWN);
      }
      return;
    }
    queue.push(line);
  };

  const handleInputLine = (line: string) => {
    if (!line.trim()) return;
    const message = parse(line);
    if (message?.method === 'initialize') initializeLine = line;
    if (message?.method === 'notifications/initialized') initializedLine = line;
    if (message?.method && message.id !== undefined && message.id !== null) {
      pending.set(idKey(message.id), message.id);
    }
    sendToDaemon(line);
  };

  const handleSocketLine = (line: string) => {
    if (!line.trim()) return;
    const message = parse(line);
    if (message && !message.method && message.id !== undefined && message.id !== null) {
      const key = idKey(message.id);
      if (replayIds.delete(key)) return;
      pending.delete(key);
    }
    writeOut(line);
  };

  const scheduleConnect = () => {
    if (finished || retryTimer) return;
    if (!gaveUp && downSince !== null && Date.now() - downSince >= connectTimeoutMs) {
      gaveUp = true;
      log(`daemon unreachable at ${options.socketPath}`);
      failQueued(DAEMON_DOWN);
    }
    retryTimer = setTimeout(() => {
      retryTimer = null;
      connect();
    }, gaveUp ? Math.max(retryIntervalMs, 2_000) : retryIntervalMs);
  };

  const connect = () => {
    if (finished) return;
    const attempt = connectLocalSocket(options.socketPath);
    let opened = false;
    attempt.once('connect', () => {
      opened = true;
      socket = attempt;
      connected = true;
      gaveUp = false;
      const wasReconnect = everConnected && initializeLine !== null;
      everConnected = true;
      downSince = null;
      if (wasReconnect && initializeLine) {
        // The daemon side is a fresh MCP session: replay the handshake under an
        // id of our own and drop its answer, the agent already has one.
        const replay = JSON.parse(initializeLine);
        replayCounter += 1;
        replay.id = `telegram-proxy-replay-${replayCounter}`;
        replayIds.add(idKey(replay.id));
        attempt.write(`${JSON.stringify(replay)}\n`);
        if (initializedLine) attempt.write(`${initializedLine}\n`);
        log('reconnected to the daemon');
      }
      for (const line of queue.splice(0)) attempt.write(`${line}\n`);
    });
    attempt.on('data', (chunk) => {
      socketBuffer += chunk.toString('utf8');
      let newline: number;
      while ((newline = socketBuffer.indexOf('\n')) >= 0) {
        const line = socketBuffer.slice(0, newline).replace(/\r$/, '');
        socketBuffer = socketBuffer.slice(newline + 1);
        handleSocketLine(line);
      }
    });
    attempt.on('error', () => {});
    attempt.on('close', () => {
      if (socket === attempt) socket = null;
      connected = false;
      socketBuffer = '';
      if (finished) return;
      if (inputEnded) {
        finish(0);
        return;
      }
      if (opened) {
        log('connection to the daemon lost');
        for (const [key, id] of pending) {
          pending.delete(key);
          answerError(id, CONNECTION_LOST);
        }
        downSince = Date.now();
      }
      scheduleConnect();
    });
  };

  options.input.on('data', (chunk: Buffer | string) => {
    inputBuffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let newline: number;
    while ((newline = inputBuffer.indexOf('\n')) >= 0) {
      const line = inputBuffer.slice(0, newline).replace(/\r$/, '');
      inputBuffer = inputBuffer.slice(newline + 1);
      handleInputLine(line);
    }
  });
  options.input.on('end', () => {
    inputEnded = true;
    if (!connected) finish(0);
    else socket?.end();
  });
  options.input.on('close', () => {
    inputEnded = true;
    if (!connected) finish(0);
    else socket?.end();
  });

  connect();
  return exit;
}
