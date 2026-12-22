import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { chmodSync, lstatSync, unlinkSync } from 'node:fs';
import { isNamedPipe } from './socket-path.js';
import { listenLocalSocket, type LocalSocket, type LocalSocketServer } from './local-socket.js';
import { RuntimeUnavailableError, type RuntimeAccessor, type TelegramRuntime } from './mcp-endpoint.js';

/** A connected runtime the daemon owns and closes on shutdown. */
export type DaemonRuntime = TelegramRuntime & {
  close(): Promise<void>;
  username?: string;
};

export type DaemonOptions = {
  /** Unix socket the agent sessions connect to. Its directory must already be 0700. */
  socketPath: string;
  /** Connects to Telegram. Called again after a failure, never concurrently. */
  startRuntime: () => Promise<DaemonRuntime>;
  /** Builds one MCP endpoint per connected agent session. */
  createServer: (runtime: RuntimeAccessor) => Server;
  /** Delay before the next attempt after `startRuntime` failed. */
  retryDelayMs?: (error: unknown, attempt: number) => number;
  log?: (message: string) => void;
  now?: () => number;
};

// macOS caps sun_path at 104 bytes including the terminator.
const MAX_SOCKET_PATH_BYTES = 103;

/**
 * Waits out a FLOOD_WAIT recorded at startup instead of polling into it, and
 * otherwise backs off from 5 s up to 5 min. Startup itself never sends a
 * Telegram RPC while the durable block is active, so a retry is a local check.
 */
export function defaultRetryDelayMs(error: unknown, attempt: number, now = Date.now()): number {
  const blockedUntil = (error as { blockedUntil?: unknown } | null)?.blockedUntil;
  if (typeof blockedUntil === 'number' && Number.isFinite(blockedUntil)) {
    return Math.max(1_000, blockedUntil - now + 1_000);
  }
  return Math.min(300_000, 5_000 * 2 ** Math.max(0, attempt - 1));
}

/**
 * The single long-lived owner of the Telegram session.
 *
 * Every agent session (Claude Code, Claude Desktop, Codex) starts the launcher,
 * which no longer opens the session itself: it pipes MCP traffic into this
 * daemon's socket. The daemon holds the singleton lock for its whole life —
 * the lock is still what guarantees one process per session file — and serves
 * any number of agent sessions over one Telegram connection, one policy layer
 * and one pacing/journal store. Parallel agents therefore cannot multiply the
 * send rate: they queue on the same account-wide limits.
 *
 * The socket is bound before Telegram is reached, so an agent session always
 * connects and lists its tools; while Telegram is still connecting, blocked by
 * FLOOD_WAIT or failing, a tool call returns that reason instead of the MCP
 * server disappearing from the session.
 */
export class TelegramDaemon {
  private listener: LocalSocketServer | null = null;
  private runtime: DaemonRuntime | null = null;
  private lastError: unknown = null;
  private nextAttemptAt: number | null = null;
  private attempts = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private readonly sessions = new Set<{ socket: LocalSocket; server: Server }>();
  private readonly log: (message: string) => void;
  private readonly now: () => number;

  constructor(private readonly options: DaemonOptions) {
    this.log = options.log ?? ((message) => console.error(`TELEGRAM_MCP: ${message}`));
    this.now = options.now ?? Date.now;
  }

  get connectedSessions(): number {
    return this.sessions.size;
  }

  async start(): Promise<void> {
    const { socketPath } = this.options;
    const pipe = isNamedPipe(socketPath);
    if (!pipe && Buffer.byteLength(socketPath) > MAX_SOCKET_PATH_BYTES) {
      throw new Error(`Socket path is longer than macOS allows (${MAX_SOCKET_PATH_BYTES} bytes): ${socketPath}`);
    }
    // The caller holds the singleton lock, so a socket file left here belongs
    // to a dead daemon. Anything that is not a socket is not ours to delete.
    if (!pipe) try {
      const existing = lstatSync(socketPath);
      if (!existing.isSocket()) {
        throw new Error(`Refusing to replace a non-socket file at ${socketPath}`);
      }
      unlinkSync(socketPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }

    const listener = await listenLocalSocket(socketPath, (socket) => this.accept(socket));
    if (!pipe) chmodSync(socketPath, 0o600);
    this.listener = listener;
    this.log(`listening on ${socketPath}`);
    void this.connectTelegram();
  }

  /** The connected runtime, or a thrown reason an agent can read. */
  requireRuntime(): TelegramRuntime {
    if (this.runtime) return this.runtime;
    if (this.lastError === null) {
      throw new RuntimeUnavailableError('Telegram MCP is still connecting to Telegram — retry in a few seconds.');
    }
    const reason = this.lastError instanceof Error ? this.lastError.message : String(this.lastError);
    const next = this.nextAttemptAt === null ? '' : ` Next connection attempt at ${new Date(this.nextAttemptAt).toISOString()}.`;
    throw new RuntimeUnavailableError(`Telegram is not connected: ${reason}.${next}`);
  }

  private async connectTelegram(): Promise<void> {
    if (this.stopped || this.runtime) return;
    this.retryTimer = null;
    this.nextAttemptAt = null;
    this.attempts += 1;
    try {
      const runtime = await this.options.startRuntime();
      if (this.stopped) {
        await runtime.close();
        return;
      }
      this.runtime = runtime;
      this.lastError = null;
      this.attempts = 0;
      this.log(`ready, verified user=${runtime.username ?? 'unknown'}`);
    } catch (error) {
      this.lastError = error;
      const delay = (this.options.retryDelayMs ?? ((e, n) => defaultRetryDelayMs(e, n, this.now())))(error, this.attempts);
      this.nextAttemptAt = this.now() + delay;
      this.log(`Telegram connection failed (${error instanceof Error ? error.message : String(error)}); retrying in ${Math.round(delay / 1000)} s`);
      if (!this.stopped) {
        this.retryTimer = setTimeout(() => void this.connectTelegram(), delay);
      }
    }
  }

  private accept(socket: LocalSocket): void {
    if (this.stopped) {
      socket.destroy();
      return;
    }
    const server = this.options.createServer(() => this.requireRuntime());
    const session = { socket, server };
    this.sessions.add(session);
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      this.sessions.delete(session);
      server.close().catch(() => {});
      socket.destroy();
    };
    socket.on('error', close);
    socket.on('close', close);
    socket.on('end', close);
    server.onclose = close;
    server.connect(new StdioServerTransport(socket, socket)).catch((error) => {
      this.log(`agent session failed to start: ${error instanceof Error ? error.message : String(error)}`);
      close();
    });
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    for (const session of [...this.sessions]) {
      session.server.close().catch(() => {});
      session.socket.destroy();
    }
    this.sessions.clear();
    const listener = this.listener;
    this.listener = null;
    if (listener) {
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    }
    if (!isNamedPipe(this.options.socketPath)) {
      try {
        unlinkSync(this.options.socketPath);
      } catch {}
    }
    const runtime = this.runtime;
    this.runtime = null;
    await runtime?.close();
  }
}
