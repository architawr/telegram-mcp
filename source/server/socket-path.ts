import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { IS_WINDOWS } from '../platform.js';

/**
 * Where the daemon listens. Daemon and proxy derive it from the same
 * config.json value, so they always agree on it.
 *
 * - macOS / Linux: a Unix socket next to the session file, inside the same
 *   0700 directory as the session and its lock — only the owner's own user can
 *   reach it, exactly as only they can read the session file.
 * - Windows: a named pipe whose name is derived from the session directory, so
 *   two installations never share one. A pipe created without an explicit
 *   security descriptor grants write access only to its creator, SYSTEM and
 *   administrators.
 */
export function daemonSocketPath(sessionPath: string, windows: boolean = IS_WINDOWS): string {
  if (windows) {
    const directory = path.win32.resolve(path.win32.dirname(sessionPath)).toLowerCase();
    const digest = createHash('sha256').update(directory).digest('hex').slice(0, 16);
    return `\\\\.\\pipe\\telegram-mcp-${digest}`;
  }
  return path.posix.join(path.posix.dirname(sessionPath), 'telegram-mcp.sock');
}

export function isNamedPipe(socketPath: string): boolean {
  return socketPath.startsWith('\\\\.\\pipe\\');
}
