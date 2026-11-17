import * as os from 'node:os';
import * as path from 'node:path';

/**
 * Everything that differs between operating systems lives here, so the rest of
 * the runtime asks a question ("are POSIX modes meaningful?") instead of
 * testing `process.platform` all over the tree.
 */
export const IS_WINDOWS = process.platform === 'win32';

/**
 * POSIX permission bits and file owners are the protection invariant on macOS
 * and Linux. On Windows they are synthetic (`stat.mode` is derived from the
 * read-only flag, `uid` is 0): access is governed by NTFS ACLs instead, and the
 * per-user profile directories the installation lives in are private to that
 * user by default. Checking the bits there would refuse every file.
 */
export const ENFORCES_POSIX_MODES = !IS_WINDOWS;

/** Default per-user installation directory. */
export function defaultInstallDirectory(env: NodeJS.ProcessEnv = process.env): string {
  if (IS_WINDOWS) {
    const base = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(base, 'TelegramMCP');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'TelegramMCP');
  }
  const base = env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(base, 'telegram-mcp');
}

/** The command a user runs to (re)start the daemon on this platform. */
export function daemonRestartHint(): string {
  if (IS_WINDOWS) return 'schtasks /Run /TN TelegramMCP (or re-run install.ps1)';
  if (process.platform === 'darwin') return 'launchctl kickstart -k gui/$(id -u)/local.telegram-mcp (or re-run install.sh)';
  return 'telegram-mcp --daemon';
}
