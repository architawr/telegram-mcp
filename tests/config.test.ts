import { IS_WINDOWS, posixTest, removeTemporary } from './support/platform.js';
import { daemonSocketPath } from '../source/server/socket-path.js';
import { afterEach, expect, test } from 'bun:test';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { configPathFromEnvironment, loadConfig } from '../source/config.js';

const PROJECT_DIRECTORY = join(import.meta.dir, '..');
const API_ID = '7654321';
const API_HASH = 'a'.repeat(32);
const temporaryDirectories: string[] = [];

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop()!;
    removeTemporary(directory);
  }
});

function temporaryDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

function validDocument(): Record<string, unknown> {
  return {
    ownerId: '100200300',
    sessionPath: './session/session',
    statePath: './state',
    secrets: { apiIdFile: './secrets/api_id', apiHashFile: './secrets/api_hash' },
    limits: {
      soft: { minIntervalMs: 1000, dailyMax: 1000 },
      cold: { minIntervalMs: 5000, dailyMax: 30 },
    },
    stopList: { chatIds: [], usernames: [] },
  };
}

function installation(
  overrides: Record<string, unknown> = {},
  options: { mode?: number; raw?: string } = {},
): { directory: string; configPath: string } {
  const directory = temporaryDirectory('telegram-mcp-config-test-');
  const configPath = join(directory, 'config.json');
  const raw = options.raw ?? JSON.stringify({ ...validDocument(), ...overrides }, null, 2);
  writeFileSync(configPath, raw);
  chmodSync(configPath, options.mode ?? 0o600);
  return { directory, configPath };
}

/** A full installation layout: credentials, session, and a valid config.json. */
function authorizedInstallation(overrides: Record<string, unknown> = {}): {
  directory: string;
  configPath: string;
} {
  const { directory, configPath } = installation(overrides);
  mkdirSync(join(directory, 'secrets'), { mode: 0o700 });
  mkdirSync(join(directory, 'session'), { mode: 0o700 });
  writeFileSync(join(directory, 'secrets', 'api_id'), `${API_ID}\n`, { mode: 0o600 });
  writeFileSync(join(directory, 'secrets', 'api_hash'), `${API_HASH}\n`, { mode: 0o600 });
  writeFileSync(join(directory, 'session', 'session'), 'not a real session', { mode: 0o600 });
  chmodSync(join(directory, 'secrets', 'api_id'), 0o600);
  chmodSync(join(directory, 'secrets', 'api_hash'), 0o600);
  chmodSync(join(directory, 'session', 'session'), 0o600);
  return { directory, configPath };
}

test('relative paths resolve against the configuration directory, not the working directory', () => {
  const { directory, configPath } = installation();
  const decoy = temporaryDirectory('telegram-mcp-config-decoy-');
  mkdirSync(join(decoy, 'session'), { recursive: true });
  mkdirSync(join(decoy, 'state'), { recursive: true });

  const previousWorkingDirectory = process.cwd();
  let config;
  try {
    process.chdir(decoy);
    config = loadConfig(configPath);
  } finally {
    process.chdir(previousWorkingDirectory);
  }

  expect(config.configDirectory).toBe(directory);
  expect(config.sessionPath).toBe(join(directory, 'session', 'session'));
  expect(config.statePath).toBe(join(directory, 'state'));
  expect(config.secrets.apiIdFile).toBe(join(directory, 'secrets', 'api_id'));
  expect(config.secrets.apiHashFile).toBe(join(directory, 'secrets', 'api_hash'));
  expect(config.sessionPath.startsWith(decoy)).toBe(false);
});

test('an absolute path in the configuration is used as written', () => {
  const elsewhere = temporaryDirectory('telegram-mcp-config-elsewhere-');
  const { configPath } = installation({ statePath: join(elsewhere, 'state') });
  expect(loadConfig(configPath).statePath).toBe(join(elsewhere, 'state'));
});

test('the loaded configuration keeps the owner ID and every limit', () => {
  const { configPath } = installation();
  const config = loadConfig(configPath);
  expect(config.ownerId).toBe('100200300');
  expect(config.limits.soft).toEqual({ minIntervalMs: 1000, dailyMax: 1000 });
  expect(config.limits.cold).toEqual({ minIntervalMs: 5000, dailyMax: 30 });
});

test('a 3.x configuration with the retired campaign limit still loads, and the limit is ignored', () => {
  const limits = { ...(validDocument().limits as Record<string, unknown>), maxCampaignRecipients: 500 };
  const { configPath } = installation({ limits });
  expect(Object.keys(loadConfig(configPath).limits).sort()).toEqual(['cold', 'lookup', 'settings', 'soft']);
});

test('an installation written before the lookup class keeps working on its defaults', () => {
  // config.json of stages 1-6 has no `lookup` section. Refusing to start over a
  // key the owner never had a chance to write would take his account offline for
  // a feature he did not ask for; the documented defaults apply instead.
  const { configPath } = installation();
  expect(loadConfig(configPath).limits.lookup).toEqual({ minIntervalMs: 5000, dailyMax: 100 });
});

test('the owner own lookup numbers are honoured when he writes them', () => {
  const { configPath } = installation({
    limits: {
      ...(validDocument().limits as object),
      lookup: { minIntervalMs: 9000, dailyMax: 40 },
    },
  });
  expect(loadConfig(configPath).limits.lookup).toEqual({ minIntervalMs: 9000, dailyMax: 40 });
});

test('a lookup limit outside its safe range is refused like any other', () => {
  const base = validDocument().limits as Record<string, unknown>;
  for (const lookup of [
    { minIntervalMs: 0, dailyMax: 100 },
    { minIntervalMs: 5000, dailyMax: 0 },
    { minIntervalMs: 5000, dailyMax: 1000000 },
  ]) {
    const { configPath } = installation({ limits: { ...base, lookup } });
    expect(() => loadConfig(configPath)).toThrow('must be an integer between');
  }
  const { configPath: typo } = installation({
    limits: { ...base, lookup: { minIntervalMs: 5000, dailyMax: 100, dailyMaximum: 1 } },
  });
  expect(() => loadConfig(typo)).toThrow('unknown configuration key "limits.lookup.dailyMaximum"');
});

test('an installation written before folders and mute keeps working on the settings defaults', () => {
  // config.json of stages 1-7 has no `settings` section; refusing to start over a
  // key the owner never had a chance to write would take his account offline.
  const { configPath } = installation();
  expect(loadConfig(configPath).limits.settings).toEqual({ minIntervalMs: 2000, dailyMax: 200 });
});

test('the owner own settings numbers are honoured, and out-of-range or misspelled ones are refused', () => {
  const base = validDocument().limits as Record<string, unknown>;
  const { configPath } = installation({ limits: { ...base, settings: { minIntervalMs: 3000, dailyMax: 50 } } });
  expect(loadConfig(configPath).limits.settings).toEqual({ minIntervalMs: 3000, dailyMax: 50 });

  for (const settings of [
    { minIntervalMs: 0, dailyMax: 200 },
    { minIntervalMs: 2000, dailyMax: 0 },
  ]) {
    const { configPath: bad } = installation({ limits: { ...base, settings } });
    expect(() => loadConfig(bad)).toThrow('must be an integer between');
  }
  const { configPath: typo } = installation({
    limits: { ...base, settings: { minIntervalMs: 2000, dailyMax: 200, dailyMaximum: 1 } },
  });
  expect(() => loadConfig(typo)).toThrow('unknown configuration key "limits.settings.dailyMaximum"');
});

test('a missing configuration file is refused with the path in the error', () => {
  const directory = temporaryDirectory('telegram-mcp-config-absent-');
  const missing = join(directory, 'config.json');
  expect(() => loadConfig(missing)).toThrow('missing or unreadable');
  expect(() => loadConfig(missing)).toThrow(missing);
});

test('a malformed configuration file is refused as invalid JSON', () => {
  const { configPath } = installation({}, { raw: '{ "ownerId": "100200300", ' });
  expect(() => loadConfig(configPath)).toThrow('is not valid JSON');
});

test('a configuration that is not a JSON object is refused', () => {
  const { configPath } = installation({}, { raw: '[]' });
  expect(() => loadConfig(configPath)).toThrow('must be a JSON object');
});

posixTest('a symlinked configuration file is refused', () => {
  const { configPath: realConfig } = installation();
  const directory = temporaryDirectory('telegram-mcp-config-symlink-');
  const linkPath = join(directory, 'config.json');
  symlinkSync(realConfig, linkPath);
  expect(() => loadConfig(linkPath)).toThrow('not a symlink');
});

posixTest('a configuration readable by group or other users is refused', () => {
  const { configPath } = installation({}, { mode: 0o644 });
  expect(() => loadConfig(configPath)).toThrow('must not be accessible by group or other users');
});

test('an unknown configuration key is refused instead of being ignored', () => {
  const { configPath } = installation({ stoplist: { chatIds: [], usernames: [] } });
  expect(() => loadConfig(configPath)).toThrow('unknown configuration key "stoplist"');
});

test('an unknown nested configuration key is refused', () => {
  const { configPath } = installation({
    limits: { ...(validDocument().limits as object), hot: { minIntervalMs: 1, dailyMax: 1 } },
  });
  expect(() => loadConfig(configPath)).toThrow('unknown configuration key "limits.hot"');
});

test('the owner ID must be a positive numeric Telegram user ID', () => {
  for (const ownerId of ['', '0', '-100200300', 'example_owner', '00100200300', 100200300.5]) {
    const { configPath } = installation({ ownerId });
    expect(() => loadConfig(configPath)).toThrow('ownerId must be');
  }
  const { configPath: numeric } = installation({ ownerId: 100200300 });
  expect(loadConfig(numeric).ownerId).toBe('100200300');
});

test('a missing required section is refused', () => {
  for (const key of ['ownerId', 'sessionPath', 'statePath', 'secrets', 'limits', 'stopList']) {
    const document = validDocument();
    delete document[key];
    const { configPath } = installation({}, { raw: JSON.stringify(document) });
    expect(() => loadConfig(configPath)).toThrow(new RegExp(`${key}`));
  }
});

test('limits outside their safe range are refused', () => {
  const base = validDocument().limits as Record<string, unknown>;
  const cases: Record<string, unknown>[] = [
    { ...base, soft: { minIntervalMs: 0, dailyMax: 1000 } },
    { ...base, soft: { minIntervalMs: 1000, dailyMax: 0 } },
    { ...base, cold: { minIntervalMs: 5000, dailyMax: 1000000 } },
  ];
  for (const limits of cases) {
    const { configPath } = installation({ limits });
    expect(() => loadConfig(configPath)).toThrow('must be an integer between');
  }
});

test('a path containing a newline is refused so the launcher contract stays parseable', () => {
  const { configPath } = installation({ statePath: './state\n./evil' });
  expect(() => loadConfig(configPath)).toThrow('must not contain NUL, CR or LF characters');
});

test('the stop list is normalized and deduplicated', () => {
  const { configPath } = installation({
    stopList: {
      chatIds: ['100200300', -1001234567890, '100200300'],
      usernames: ['@Example_Owner', 'example_owner', ' SomeHelper_bot '],
    },
  });
  const config = loadConfig(configPath);
  expect(config.stopList.chatIds).toEqual(['100200300', '-1001234567890']);
  expect(config.stopList.usernames).toEqual(['example_owner', 'somehelper_bot']);
});

test('a malformed stop list entry is refused', () => {
  const invalid: Record<string, unknown>[] = [
    { chatIds: '100200300', usernames: [] },
    { chatIds: ['@example_owner'], usernames: [] },
    { chatIds: [], usernames: 'example_owner' },
    { chatIds: [], usernames: ['@ab'] },
    { chatIds: [], usernames: ['bad name'] },
  ];
  for (const stopList of invalid) {
    const { configPath } = installation({ stopList });
    expect(() => loadConfig(configPath)).toThrow('stopList');
  }
});

test('the configuration path variable is required', () => {
  expect(() => configPathFromEnvironment({})).toThrow('TELEGRAM_MCP_CONFIG must point to');
  expect(configPathFromEnvironment({ TELEGRAM_MCP_CONFIG: '/tmp/config.json' })).toBe(resolve('/tmp/config.json'));
});

test('--config on the command line wins over the environment variable', () => {
  expect(configPathFromEnvironment({ TELEGRAM_MCP_CONFIG: '/tmp/a.json' }, ['bun', 'main', '--config', '/tmp/b.json']))
    .toBe(resolve('/tmp/b.json'));
  expect(() => configPathFromEnvironment({}, ['bun', 'main', '--config'])).toThrow('--config needs a path');
});

test('--print-paths reports the resolved installation paths to the launcher', () => {
  const { directory, configPath } = installation();
  const result = spawnSync('bun', ['source/main.ts', '--print-paths'], {
    cwd: PROJECT_DIRECTORY,
    env: { ...process.env, TELEGRAM_MCP_CONFIG: configPath },
    encoding: 'utf8',
  });
  expect(result.status).toBe(0);
  expect(result.stdout).toBe(
    `apiIdFile=${join(directory, 'secrets', 'api_id')}\n` +
    `apiHashFile=${join(directory, 'secrets', 'api_hash')}\n` +
    `sessionPath=${join(directory, 'session', 'session')}\n` +
    `statePath=${join(directory, 'state')}\n` +
    `socketPath=${daemonSocketPath(join(directory, 'session', 'session'))}\n`,
  );
});

test('--print-paths fails loudly on a broken configuration', () => {
  const { configPath } = installation({}, { raw: 'not json' });
  const result = spawnSync('bun', ['source/main.ts', '--print-paths'], {
    cwd: PROJECT_DIRECTORY,
    env: { ...process.env, TELEGRAM_MCP_CONFIG: configPath },
    encoding: 'utf8',
  });
  expect(result.status).not.toBe(0);
  expect(result.stdout).toBe('');
  expect(result.stderr).toContain('is not valid JSON');
});

test('the runtime environment is built from the configuration and never echoes secrets', () => {
  const { directory, configPath } = authorizedInstallation({
    stopList: { chatIds: ['-1001234567890'], usernames: ['@Spam_bot'] },
  });
  const result = spawnSync('bun', [
    '-e',
    `const env = await import('./source/env.ts');
     process.stdout.write(JSON.stringify({
       ownerId: env.OWNER_ID,
       sessionPath: env.SESSION_PATH,
       statePath: env.STATE_PATH,
       limits: env.LIMITS,
       stopList: env.STOP_LIST,
     }));`,
  ], {
    cwd: PROJECT_DIRECTORY,
    env: { ...process.env, TELEGRAM_MCP_CONFIG: configPath },
    encoding: 'utf8',
  });

  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  const summary = JSON.parse(result.stdout);
  expect(summary.ownerId).toBe('100200300');
  expect(summary.sessionPath).toBe(join(directory, 'session', 'session'));
  expect(summary.statePath).toBe(join(directory, 'state'));
  expect(summary.limits.cold).toEqual({ minIntervalMs: 5000, dailyMax: 30 });
  expect(summary.stopList).toEqual({ chatIds: ['-1001234567890'], usernames: ['spam_bot'] });
  // The state directory is created for a freshly copied installation, privately.
  expect(existsSync(join(directory, 'state'))).toBe(true);
  if (!IS_WINDOWS) expect(statSync(join(directory, 'state')).mode & 0o077).toBe(0);
  expect(result.stdout).not.toContain(API_HASH);
  expect(result.stdout).not.toContain(API_ID);
});

posixTest('the runtime refuses credential files that group or other users can read', () => {
  const { directory, configPath } = authorizedInstallation();
  chmodSync(join(directory, 'secrets', 'api_hash'), 0o644);
  const result = spawnSync('bun', [
    '-e',
    `await import('./source/env.ts');`,
  ], {
    cwd: PROJECT_DIRECTORY,
    env: { ...process.env, TELEGRAM_MCP_CONFIG: configPath },
    encoding: 'utf8',
  });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain('must not be accessible by group or other users');
  expect(result.stderr).not.toContain(API_HASH);
});

posixTest('launcher.sh drives the installation from config.json and knows no account', () => {
  const { directory, configPath } = authorizedInstallation();
  // Deliberately loose modes: the launcher is expected to tighten them.
  chmodSync(configPath, 0o644);
  chmodSync(join(directory, 'secrets', 'api_id'), 0o644);
  chmodSync(join(directory, 'session', 'session'), 0o644);
  copyFileSync(join(PROJECT_DIRECTORY, 'scripts', 'macos', 'launcher.sh'), join(directory, 'launcher.sh'));
  chmodSync(join(directory, 'launcher.sh'), 0o700);

  // Stands in for the compiled runtime: it answers --print-paths with the real
  // loader and otherwise only reports the environment it was executed with, so
  // no test ever reaches Telegram.
  mkdirSync(join(directory, 'current'), { mode: 0o700 });
  const stub = join(directory, 'current', 'telegram-mcp');
  writeFileSync(stub, [
    '#!/bin/sh',
    `if [ "$1" = "--print-paths" ]; then exec "${process.execPath}" "${join(PROJECT_DIRECTORY, 'source', 'main.ts')}" --print-paths; fi`,
    'printf \'config=%s socks=%s mode=%s\\n\' "$TELEGRAM_MCP_CONFIG" "${TELEGRAM_SOCKS_HOST-unset}" "$1"',
    '',
  ].join('\n'));
  chmodSync(stub, 0o700);

  const result = spawnSync('bash', [join(directory, 'launcher.sh'), '--daemon'], {
    env: {
      ...process.env,
      // An agent host must not be able to repoint the runtime at another config.
      TELEGRAM_MCP_CONFIG: '/etc/passwd',
      TELEGRAM_SOCKS_HOST: 'evil.example',
    },
    encoding: 'utf8',
  });

  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  // The launcher passed its own installation-local configuration, not the one
  // the calling host tried to impose.
  expect(result.stdout).toBe(`config=${configPath} socks=unset mode=--daemon\n`);
  expect(statSync(configPath).mode & 0o777).toBe(0o600);
  expect(statSync(join(directory, 'secrets', 'api_id')).mode & 0o777).toBe(0o600);
  expect(statSync(join(directory, 'session', 'session')).mode & 0o777).toBe(0o600);
  expect(statSync(join(directory, 'secrets')).mode & 0o777).toBe(0o700);
  expect(existsSync(join(directory, 'state'))).toBe(true);
  expect(statSync(join(directory, 'state')).mode & 0o777).toBe(0o700);

  const launcher = readFileSync(join(PROJECT_DIRECTORY, 'scripts', 'macos', 'launcher.sh'), 'utf8');
  expect(launcher).not.toContain('TELEGRAM_EXPECTED_USER_ID');
  expect(launcher).not.toMatch(/\d{6,}/);
});

posixTest('launcher.sh without arguments is the per-session proxy and touches no secret', () => {
  const { directory, configPath } = authorizedInstallation();
  chmodSync(join(directory, 'secrets', 'api_id'), 0o644);
  copyFileSync(join(PROJECT_DIRECTORY, 'scripts', 'macos', 'launcher.sh'), join(directory, 'launcher.sh'));
  chmodSync(join(directory, 'launcher.sh'), 0o700);
  mkdirSync(join(directory, 'current'), { mode: 0o700 });
  const stub = join(directory, 'current', 'telegram-mcp');
  writeFileSync(stub, [
    '#!/bin/sh',
    'printf \'config=%s socks=%s mode=%s\\n\' "$TELEGRAM_MCP_CONFIG" "${TELEGRAM_SOCKS_HOST-unset}" "$1"',
    '',
  ].join('\n'));
  chmodSync(stub, 0o700);

  const result = spawnSync('bash', [join(directory, 'launcher.sh')], {
    env: { ...process.env, TELEGRAM_MCP_CONFIG: '/etc/passwd', TELEGRAM_SOCKS_HOST: 'evil.example' },
    encoding: 'utf8',
  });
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  expect(result.stdout).toBe(`config=${configPath} socks=unset mode=--connect\n`);
  // The proxy never resolves credential paths, so it does not touch their modes.
  expect(statSync(join(directory, 'secrets', 'api_id')).mode & 0o777).toBe(0o644);

  const unknown = spawnSync('bash', [join(directory, 'launcher.sh'), '--bogus'], { encoding: 'utf8' });
  expect(unknown.status).toBe(2);
});
