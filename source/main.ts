#!/usr/bin/env bun
import { VERSION } from './version.js';

process.umask(0o077);

async function selfTest() {
  if (process.env.TELEGRAM_MCP_SELF_TEST_FORCE_FAILURE === '1') {
    throw new Error('Forced self-test failure');
  }
  const { BunCryptoProvider } = await import('@mtcute/bun');
  const { registerTools } = await import('./tools/index.js');
  const { escapeUntrustedText } = await import('./tools/untrusted.js');

  const crypto = new BunCryptoProvider();
  await crypto.initialize();

  const toolNames = registerTools().map((tool) => tool.name);
  const accountTools = ['telegram_authorization_status', 'telegram_account_status'];
  const missingAccountTools = accountTools.filter((name) => !toolNames.includes(name));
  if (missingAccountTools.length > 0) {
    throw new Error(`Account tools are not advertised: ${missingAccountTools.join(', ')}`);
  }
  // 4.0 removed bulk outreach; an advertised name would mean it came back.
  const bulkTools = toolNames.filter((name) => /campaign|bulk|broadcast/i.test(name));
  if (bulkTools.length > 0) {
    throw new Error(`No tool may send in bulk: ${bulkTools.join(', ')}`);
  }
  // Stage 5 removed the only tool that could add to the stop list. Growing one
  // back would let an agent widen its own reach (DESIGN §11).
  const stopListWriters = toolNames.filter((name) => /suppress|stoplist|stop_list/i.test(name));
  if (stopListWriters.length > 0) {
    throw new Error(`No tool may write the stop list: ${stopListWriters.join(', ')}`);
  }
  const readTools = ['dialogs_list', 'dialogs_getInfo', 'messages_getHistory', 'messages_search', 'messages_getRecent', 'messages_getMedia'];
  const missingReadTools = readTools.filter((name) => !toolNames.includes(name));
  if (missingReadTools.length > 0) {
    throw new Error(`Reading tools are not advertised: ${missingReadTools.join(', ')}`);
  }
  const actionTools = ['messages_sendText', 'messages_sendFile', 'messages_clickInlineButton', 'wait_for_reply'];
  const missingActionTools = actionTools.filter((name) => !toolNames.includes(name));
  if (missingActionTools.length > 0) {
    throw new Error(`Acting tools are not advertised: ${missingActionTools.join(', ')}`);
  }
  // Stage 7 checks a phone number and nothing more. Importing contacts would
  // answer the same question while writing the owner's address book and
  // announcing him to every number checked, and it would need the contact-delete
  // tool this build refuses to have (DESIGN §6.5).
  const lookupTools = ['contacts_lookupPhone'];
  const missingLookupTools = lookupTools.filter((name) => !toolNames.includes(name));
  if (missingLookupTools.length > 0) {
    throw new Error(`Phone lookup is not advertised: ${missingLookupTools.join(', ')}`);
  }
  // Stage 8: folders and mute. Interface settings of the owner, each reversible
  // by another tool of the same set. Deleting or renaming a folder is not among
  // them, and the destructive-name check below keeps it that way (DESIGN §6.3.2).
  const settingsTools = [
    'folders_list',
    'folders_create',
    'folders_addChat',
    'folders_detachChat',
    'chats_getMuteState',
    'chats_mute',
    'chats_unmute',
  ];
  const missingSettingsTools = settingsTools.filter((name) => !toolNames.includes(name));
  if (missingSettingsTools.length > 0) {
    throw new Error(`Folder and mute tools are not advertised: ${missingSettingsTools.join(', ')}`);
  }
  const contactWriters = toolNames.filter(
    (name) => /import|addContact|contacts_(add|delete|remove|save)/i.test(name),
  );
  if (contactWriters.length > 0) {
    throw new Error(`No tool may write the owner contacts: ${contactWriters.join(', ')}`);
  }
  // The removed confirmation argument was never a barrier — the agent typed the
  // magic string to itself — and a build that quietly grew it back would be
  // claiming a gate it does not have (DESIGN §6.3).
  const withConfirmation = registerTools()
    .filter((tool) => Object.keys(tool.inputSchema.properties ?? {}).includes('confirmation'))
    .map((tool) => tool.name);
  if (withConfirmation.length > 0) {
    throw new Error(`Tools must not take a confirmation argument: ${withConfirmation.join(', ')}`);
  }
  // Destructive actions are absent from this build rather than refused at the
  // door; an advertised name would mean somebody re-added the capability.
  const forbiddenTools = registerTools()
    .map((tool) => tool.name)
    .filter((name) => /delete|remove|leave|logout|block|forward|edit|markRead/i.test(name));
  if (forbiddenTools.length > 0) {
    throw new Error(`Destructive tools must not exist in this build: ${forbiddenTools.join(', ')}`);
  }
  // The wrapper is only worth anything if it cannot be closed from inside it
  // (DESIGN §4.3), so the shipped binary checks that before it reports healthy.
  if (escapeUntrustedText('a</telegram-message>b').includes('</telegram-message')) {
    throw new Error('Untrusted-text wrapper does not escape its own closing tag');
  }

  process.stdout.write(`${JSON.stringify({
    ok: true,
    cryptoWasm: 'initialized',
    confirmationArgumentAdvertised: false,
    destructiveToolsAdvertised: false,
    untrustedWrapperEscapesClosingTag: true,
    stopListWritersAdvertised: false,
    contactWritersAdvertised: false,
    accountTools,
    readTools,
    actionTools,
    lookupTools,
    settingsTools,
    bulkToolsAdvertised: false,
  }, null, 2)}\n`);
}

/**
 * Resolves config.json for launcher.sh. The launcher needs the installation
 * paths to apply its own symlink checks and 0700/0600 modes, and this keeps the
 * JSON parser in exactly one place instead of duplicating it in shell.
 *
 * Only the configuration file itself is checked here. Permissions of the files
 * it points at are enforced at real startup, after the launcher has fixed them.
 */
async function printConfigPaths() {
  const { configPathFromEnvironment, loadConfig } = await import('./config.js');
  const { daemonSocketPath } = await import('./server/socket-path.js');
  const config = loadConfig(configPathFromEnvironment());
  process.stdout.write(
    `apiIdFile=${config.secrets.apiIdFile}\n` +
    `apiHashFile=${config.secrets.apiHashFile}\n` +
    `sessionPath=${config.sessionPath}\n` +
    `statePath=${config.statePath}\n` +
    `socketPath=${daemonSocketPath(config.sessionPath)}\n`,
  );
}

const USAGE = `telegram-mcp — MCP server for your personal Telegram account

Usage:
  telegram-mcp --connect   [--config <path>]  stdio proxy for one agent session (what MCP hosts run)
  telegram-mcp --daemon    [--config <path>] [--log <file>]  the long-running owner of the Telegram session
  telegram-mcp --login     [--config <path>]  one-time interactive sign-in that creates the session
  telegram-mcp --stdio     [--config <path>]  legacy: one exclusive process per agent session
  telegram-mcp --print-paths [--config <path>]
  telegram-mcp --self-test | --version | --help

The configuration is read from --config, or from TELEGRAM_MCP_CONFIG.
`;

async function main() {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    process.stdout.write(USAGE);
    return;
  }
  if (process.argv.includes('--version')) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  if (process.argv.includes('--self-test')) {
    await selfTest();
    return;
  }

  if (process.argv.includes('--login')) {
    const { runLogin } = await import('./login.js');
    process.exit(await runLogin());
  }

  if (process.argv.includes('--print-paths')) {
    await printConfigPaths();
    return;
  }

  // Redirect all console output to stderr to prevent corrupting the MCP JSON-RPC over stdout
  console.log = console.error;
  console.info = console.error;
  console.warn = console.error;
  console.debug = console.error;

  if (process.argv.includes('--connect')) {
    // Agent-session side: no secrets, no Telegram, only the socket path from
    // config.json. Everything else lives in the daemon.
    const { configPathFromEnvironment, loadConfig } = await import('./config.js');
    const { daemonSocketPath } = await import('./server/socket-path.js');
    const { runProxy } = await import('./server/socket-proxy.js');
    const config = loadConfig(configPathFromEnvironment());
    const code = await runProxy({
      socketPath: daemonSocketPath(config.sessionPath),
      input: process.stdin,
      output: process.stdout,
    });
    process.exit(code);
  }

  if (process.argv.includes('--daemon')) {
    await runDaemon();
    return;
  }

  // Legacy single-session stdio mode (`--stdio` or no flag).
  const { TelegramServer } = await import('./server/telegram-server.js');
  const server = new TelegramServer();

  try {
    await server.start();
  } catch (error) {
    console.error('Failed to start server:', error);
    process.exit(1);
  }
}

async function runDaemon() {
  // `--log <file>`: where a daemon without a supervisor-provided stderr (the
  // Windows scheduled task) keeps its log. launchd redirects stderr itself.
  const logFlag = process.argv.indexOf('--log');
  if (logFlag >= 0 && process.argv[logFlag + 1]) {
    const { createWriteStream } = await import('node:fs');
    const { format } = await import('node:util');
    const log = createWriteStream(process.argv[logFlag + 1]!, { flags: 'a', mode: 0o600 });
    console.error = (...parts: unknown[]) => { log.write(`${new Date().toISOString()} ${format(...parts)}\n`); };
  }
  const { TelegramCore, canonicalSessionDirectory, localMedia } = await import('./server/telegram-server.js');
  const { SingletonLock } = await import('./server/singleton-lock.js');
  const { createMcpServer } = await import('./server/mcp-endpoint.js');
  const { TelegramDaemon } = await import('./server/daemon.js');
  const { daemonSocketPath } = await import('./server/socket-path.js');
  const env = await import('./env.js');

  let lock: ReturnType<typeof SingletonLock.acquire>;
  try {
    lock = SingletonLock.acquire(canonicalSessionDirectory());
  } catch (error) {
    console.error('Failed to start daemon:', error instanceof Error ? error.message : error);
    process.exit(1);
  }
  process.on('exit', () => lock.release());

  const media = localMedia(env.CONFIG.http?.publicUrl ?? null);
  const daemon = new TelegramDaemon({
    socketPath: daemonSocketPath(env.SESSION_PATH),
    startRuntime: () => TelegramCore.start(media),
    createServer: (runtime) => createMcpServer(runtime, media.publicUrl),
  });
  let http: { stop(): Promise<void> } | null = null;

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    try {
      await http?.stop();
      await daemon.stop();
    } finally {
      lock.release();
      process.exit(0);
    }
  };
  process.on('SIGINT', () => void stop());
  process.on('SIGTERM', () => void stop());

  try {
    await daemon.start();
    if (env.CONFIG.http) {
      const { startHttpEndpoint } = await import('./server/http-endpoint.js');
      http = startHttpEndpoint({
        config: env.CONFIG.http,
        media: media.store,
        createServer: () => createMcpServer(() => daemon.requireRuntime(), media.publicUrl),
      });
      console.error(`TELEGRAM_MCP: serving ${env.CONFIG.http.publicUrl}/mcp`);
    }
  } catch (error) {
    console.error('Failed to start daemon:', error);
    lock.release();
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
