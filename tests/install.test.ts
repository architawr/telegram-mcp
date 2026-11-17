import { IS_WINDOWS } from './support/platform.js';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

const PROJECT_DIRECTORY = join(import.meta.dir, '..');
const INSTALLER = join(PROJECT_DIRECTORY, 'install.sh');
const REGISTER = join(PROJECT_DIRECTORY, 'scripts', 'register-claude-code.sh');
const LAUNCHER = '/opt/telegram-mcp/launcher.sh';

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function temporaryHome(): string {
  const directory = mkdtempSync(join(tmpdir(), 'telegram-mcp-claude-code-'));
  temporaryDirectories.push(directory);
  return directory;
}

/**
 * The registration is driven here exactly as install.sh drives it, only against
 * a throwaway config file. `CLAUDE_CONFIG_DIR` is what keeps the `claude` CLI
 * inside that file too, so nothing in this suite can reach the real
 * `~/.claude.json` — and `withoutCli` exercises the fallback merge that runs
 * where the CLI is not on PATH at all.
 */
function register(configPath: string, options: { withoutCli?: boolean; serverName?: string } = {}) {
  return spawnSync('/bin/bash', [REGISTER, configPath, LAUNCHER, options.serverName ?? 'telegram'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: join(configPath, '..'),
      CLAUDE_CONFIG_DIR: join(configPath, '..'),
      ...(options.withoutCli ? { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' } : {}),
    },
  });
}

function write(configPath: string, document: unknown): void {
  writeFileSync(configPath, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 });
}

function read(configPath: string): any {
  return JSON.parse(readFileSync(configPath, 'utf8'));
}

/**
 * A config shaped like the real one: other servers, and settings around them.
 * `theme` is a value the CLI accepts — it rewrites this file as a whole and
 * strips values it considers invalid, which the registration refuses to pass
 * over in silence.
 */
function ownerConfig(): Record<string, unknown> {
  return {
    theme: 'light',
    numStartups: 41,
    mcpServers: {
      'someone-elses-server': { type: 'stdio', command: '/usr/bin/true', args: ['--keep'], env: {} },
    },
    projects: { '/srv/project': { mcpServers: {} } },
  };
}

// The installer and the registration helper are bash: macOS and Linux only.
describe.skipIf(IS_WINDOWS)('the installer knows the host the real consumer runs in', () => {
  test('--help offers the claude-code target next to the other two', () => {
    const help = spawnSync('/bin/bash', [INSTALLER, '--help'], { encoding: 'utf8', cwd: PROJECT_DIRECTORY });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('--target=claude-code');
    expect(help.stdout).toContain('user scope');
  });

  test('an unknown target is refused and the usage names claude-code', () => {
    const bogus = spawnSync('/bin/bash', [INSTALLER, '--target=claude-desktop-code'], {
      encoding: 'utf8',
      cwd: PROJECT_DIRECTORY,
    });
    expect(bogus.status).toBe(2);
    expect(bogus.stderr).toContain('Invalid --target');
    expect(bogus.stderr).toContain('claude-code');
  });

  test('install.sh delegates the registration to the script this suite drives', () => {
    const installer = readFileSync(INSTALLER, 'utf8');
    expect(installer).toContain('scripts/register-claude-code.sh');
  });
});

describe.skipIf(IS_WINDOWS)('the Claude Code registration lands in user scope', () => {
  test('the entry appears in the top-level mcpServers, not under a project', () => {
    const home = temporaryHome();
    const configPath = join(home, '.claude.json');
    write(configPath, ownerConfig());

    const run = register(configPath);
    expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 0, stderr: '' });

    const document = read(configPath);
    expect(document.mcpServers.telegram).toMatchObject({ command: LAUNCHER, args: [] });
    // A registration under a project path would not survive the next worktree.
    expect(document.projects['/srv/project'].mcpServers).toEqual({});
  });

  test('a second run neither duplicates the entry nor fails', () => {
    const home = temporaryHome();
    const configPath = join(home, '.claude.json');
    write(configPath, ownerConfig());

    expect(register(configPath).status).toBe(0);
    const afterFirst = read(configPath);
    expect(register(configPath).status).toBe(0);
    const afterSecond = read(configPath);

    expect(Object.keys(afterSecond.mcpServers).filter((name) => name === 'telegram')).toHaveLength(1);
    expect(afterSecond.mcpServers).toEqual(afterFirst.mcpServers);
  });

  test('a stale entry is replaced rather than merged into', () => {
    const home = temporaryHome();
    const configPath = join(home, '.claude.json');
    const document = ownerConfig();
    (document.mcpServers as any).telegram = {
      type: 'stdio',
      command: '/old/launcher.sh',
      args: [],
      env: { API_HASH: 'must disappear' },
    };
    write(configPath, document);

    expect(register(configPath).status).toBe(0);

    const after = read(configPath);
    expect(after.mcpServers.telegram.command).toBe(LAUNCHER);
    expect(JSON.stringify(after)).not.toContain('must disappear');
  });

  test('the servers and settings of the owner survive untouched', () => {
    const home = temporaryHome();
    const configPath = join(home, '.claude.json');
    const before = ownerConfig();
    write(configPath, before);

    expect(register(configPath).status).toBe(0);

    const after = read(configPath);
    expect(after.mcpServers['someone-elses-server']).toEqual((before.mcpServers as any)['someone-elses-server']);
    // Every top-level key that was there is still there. The CLI may add keys
    // of its own; losing one is what must never happen.
    for (const key of Object.keys(before)) {
      expect({ key, present: key in after }).toEqual({ key, present: true });
    }
    expect(after.theme).toBe('light');
    expect(Object.keys(after.projects)).toEqual(['/srv/project']);
  });

  test('the previous file is backed up before anything is written', () => {
    const home = temporaryHome();
    const configPath = join(home, '.claude.json');
    write(configPath, ownerConfig());
    const original = readFileSync(configPath, 'utf8');

    expect(register(configPath).status).toBe(0);

    const backups = readdirSync(home).filter((name) => name.startsWith('.claude.json.bak-'));
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(home, backups[0]!), 'utf8')).toBe(original);
  });

  test('the written file stays readable by its owner alone', () => {
    const home = temporaryHome();
    const configPath = join(home, '.claude.json');
    write(configPath, ownerConfig());

    expect(register(configPath).status).toBe(0);
    expect(statSync(configPath).mode & 0o077).toBe(0);
  });

  test('a config that does not parse is refused, not overwritten', () => {
    const home = temporaryHome();
    const configPath = join(home, '.claude.json');
    const broken = '{ "mcpServers": { "other": { "command": "/keep" } ,,, }';
    writeFileSync(configPath, broken, { mode: 0o600 });

    const run = register(configPath, { withoutCli: true });

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('not valid JSON');
    expect(readFileSync(configPath, 'utf8')).toBe(broken);
  });

  test('a symlinked config is refused before it is followed', () => {
    const home = temporaryHome();
    const real = join(home, 'elsewhere.json');
    const configPath = join(home, '.claude.json');
    write(real, ownerConfig());
    symlinkSync(real, configPath);

    const run = register(configPath);

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('must not be a symlink');
    expect(read(real).mcpServers.telegram).toBeUndefined();
  });

  test('without the claude CLI on PATH the fallback writes the same registration', () => {
    const home = temporaryHome();
    const configPath = join(home, '.claude.json');
    write(configPath, ownerConfig());

    const run = register(configPath, { withoutCli: true });
    expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 0, stderr: '' });

    const after = read(configPath);
    expect(after.mcpServers.telegram).toEqual({ type: 'stdio', command: LAUNCHER, args: [], env: {} });
    expect(after.mcpServers['someone-elses-server'].args).toEqual(['--keep']);
    expect(after.theme).toBe('light');
  });

  test('a missing config file is created with just our entry', () => {
    const home = temporaryHome();
    const configPath = join(home, '.claude.json');

    expect(register(configPath, { withoutCli: true }).status).toBe(0);

    expect(read(configPath).mcpServers).toEqual({
      telegram: { type: 'stdio', command: LAUNCHER, args: [], env: {} },
    });
  });
});

test('the installer enables exactly the tools this build advertises', async () => {
  // The Codex allowlist is written by hand and the tool list is written in code;
  // stage 7 is where they drift, and a tool the installer forgets to enable is
  // a tool the owner does not have however well it is implemented.
  const { registerTools } = await import('../source/tools/index.js');
  const installer = readFileSync(INSTALLER, 'utf8');
  const declared = installer.match(/enabled_tools = \[(.*?)\]/s);
  expect(declared).not.toBeNull();
  const enabled = [...declared![1]!.matchAll(/\\"([a-zA-Z_]+)\\"/g)].map((match) => match[1]);
  expect(enabled).toEqual(registerTools().map((tool) => tool.name));
});
