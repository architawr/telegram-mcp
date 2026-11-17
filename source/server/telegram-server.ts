import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { SocksProxyTcpTransport, TelegramClient } from '@mtcute/bun';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as env from '../env.js';
import { createMcpServer, RuntimeUnavailableError, type TelegramRuntime } from './mcp-endpoint.js';
import { CampaignManager } from '../campaign/campaign-manager.js';
import { CampaignStore } from '../campaign/store.js';
import { floodWaitDeadline, rawFloodWaitDeadline } from '../campaign/rpc-policy.js';
import { TelegramPolicy } from '../policy/telegram-policy.js';
import { SingletonLock } from './singleton-lock.js';
import { hardenedTelegramClientPolicy } from './rpc-middlewares.js';

/** The directory whose singleton lock guards the Telegram session. */
export function canonicalSessionDirectory(): string {
  // The lock follows the canonical Telegram session directory, not the
  // configurable campaign-state path, so changing statePath cannot bypass it.
  return fs.realpathSync(path.dirname(env.SESSION_PATH));
}

/**
 * The connected Telegram account: client, durable store, policy layer and
 * campaign manager. It does not take the singleton lock itself — whoever owns
 * the process (stdio server or daemon) must hold it for the whole lifetime of
 * the process before calling start().
 */
export class TelegramCore implements TelegramRuntime {
  private closed = false;

  private constructor(
    private readonly telegramClient: TelegramClient,
    readonly campaignManager: CampaignManager,
    readonly policy: TelegramPolicy,
    readonly username: string,
  ) {}

  static async start(): Promise<TelegramCore> {
    // Consult the durable account-wide control before connect/getMe. Restarting
    // the process must not generate another Telegram RPC during FLOOD_WAIT.
    const campaignStore = new CampaignStore(path.join(env.STATE_PATH, 'campaigns.sqlite'));
    const startupControl = campaignStore.getGlobalDeliveryControl(env.OWNER_ID);
    if (startupControl.blockedUntil > Date.now()) {
      campaignStore.close();
      throw new FloodWaitStartupError(
        `${startupControl.blockReason || 'Telegram account RPCs are temporarily blocked'}; refusing to connect until ${new Date(startupControl.blockedUntil).toISOString()}`,
        startupControl.blockedUntil,
      );
    }

    let policy: TelegramPolicy | null = null;
    let storeOpen = true;
    const socksHost = env.SOCKS_HOST;
    const socksPort = env.SOCKS_PORT;
    const clientOptions: ConstructorParameters<typeof TelegramClient>[0] = {
      apiId: env.API_ID,
      apiHash: env.API_HASH,
      storage: env.SESSION_PATH,
      logLevel: 0,
      // Delivery policy belongs to CampaignManager. Automatic retries would
      // hide FLOOD_WAIT from its persistent account-wide hard stop and could
      // keep an ambiguous request alive after our timeout.
      ...hardenedTelegramClientPolicy((errorCode, errorMessage) => {
        const blockedUntil = rawFloodWaitDeadline(errorCode, errorMessage);
        if (blockedUntil === null || !storeOpen) return;
        const message = `Telegram API error ${errorCode}: ${errorMessage}`.slice(0, 500);
        try {
          if (policy) {
            policy.applyObservedFloodWait(message, blockedUntil);
          } else {
            campaignStore.applyGlobalFloodWait(env.OWNER_ID, message, blockedUntil);
          }
        } catch (observerError) {
          console.error('TELEGRAM_MCP: failed to persist observed FLOOD_WAIT:', observerError);
        }
      }),
      ...(socksHost && socksPort
        ? { transport: new SocksProxyTcpTransport({ host: socksHost, port: socksPort }) }
        : {}),
    };
    console.error('TELEGRAM_MCP: connecting, storage=' + env.SESSION_PATH);
    const telegramClient = new TelegramClient(clientOptions);
    // The policy layer owns the client from here on: the stop list, the pace
    // classes and the journal all hang off it, and nothing else may reach
    // Telegram past it (DESIGN §4.1).
    policy = new TelegramPolicy({
      client: telegramClient,
      store: campaignStore,
      ownerId: env.OWNER_ID,
      limits: env.LIMITS,
      stopList: env.STOP_LIST,
    });
    const startedPolicy = policy;

    // Headless flow: never ask for phone/code/password on the MCP JSON-RPC stdin.
    // A missing or revoked session fails closed and must be re-authorized separately.
    let user: Awaited<ReturnType<TelegramPolicy['getMe']>>;
    try {
      await telegramClient.connect();
      user = await startedPolicy.getMe();
      if (String(user.id) !== env.OWNER_ID) {
        throw new Error(
          `Telegram account mismatch: expected ${env.OWNER_ID}, connected ${String(user.id)}`,
        );
      }
    } catch (error) {
      const blockedUntil = floodWaitDeadline(error);
      if (blockedUntil !== null) {
        const message = error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500);
        campaignStore.applyGlobalFloodWait(env.OWNER_ID, message, blockedUntil);
      }
      storeOpen = false;
      campaignStore.close();
      try {
        await telegramClient.disconnect();
      } catch {}
      if (blockedUntil !== null) {
        throw new FloodWaitStartupError(
          error instanceof Error ? error.message : String(error),
          blockedUntil,
        );
      }
      throw error;
    }
    const campaignManager = new CampaignManager(
      telegramClient,
      campaignStore,
      {
        expectedOwnerId: env.OWNER_ID,
        ownerUsername: user.username || null,
        ownerDisplayName: user.displayName || null,
        maxCampaignMessages: env.LIMITS.maxCampaignRecipients,
        limits: env.LIMITS,
        policy: startedPolicy,
      },
    );
    return new TelegramCore(telegramClient, campaignManager, startedPolicy, String(user.username || user.id));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.campaignManager.close();
    } catch (error) {
      console.error('TELEGRAM_MCP: campaign cleanup failed:', error);
    }
    try {
      await this.telegramClient.disconnect();
    } catch (error) {
      console.error('TELEGRAM_MCP: Telegram cleanup failed:', error);
    }
  }
}

/** Startup refused because of an active FLOOD_WAIT; carries its deadline. */
export class FloodWaitStartupError extends Error {
  constructor(message: string, readonly blockedUntil: number) {
    super(message);
  }
}

/**
 * Legacy single-process mode: one agent session, one process, stdio. Kept for
 * `telegram-mcp --stdio`; the installed launcher talks to the daemon instead.
 */
export class TelegramServer {
  private readonly server: Server;
  private core: TelegramCore | null = null;
  private singletonLock: SingletonLock | null = null;
  private cleanupPromise: Promise<void> | null = null;

  constructor() {
    this.server = createMcpServer(() => {
      if (!this.core) {
        throw new RuntimeUnavailableError('Telegram client not connected yet — wait a few seconds and retry');
      }
      return this.core;
    });
    this.setupErrorHandling();
  }

  private setupErrorHandling() {
    process.on('SIGINT', async () => {
      await this.cleanup();
      process.exit(0);
    });

    process.on('SIGTERM', async () => {
      await this.cleanup();
      process.exit(0);
    });

    process.stdin.on('end', () => {
      void this.cleanup(false);
    });

    this.server.onclose = () => {
      void this.cleanup(false);
    };

    process.on('exit', () => {
      this.singletonLock?.release();
    });
  }

  private async cleanup(closeServer = true) {
    if (this.cleanupPromise) return this.cleanupPromise;
    this.cleanupPromise = (async () => {
      const core = this.core;
      this.core = null;
      await core?.close();
      if (closeServer) {
        try {
          await this.server.close();
        } catch (error) {
          console.error('TELEGRAM_MCP: MCP cleanup failed:', error);
        }
      }
      this.singletonLock?.release();
    })();
    return this.cleanupPromise;
  }

  async start() {
    this.singletonLock = SingletonLock.acquire(canonicalSessionDirectory());
    this.core = await TelegramCore.start();

    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    console.error(`TELEGRAM_MCP: ready, verified user=${this.core.username}`);
  }
}
