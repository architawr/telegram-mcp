import * as path from 'node:path';

/**
 * The daemon socket lives next to the session file, inside the same 0700
 * directory as the session and its singleton lock: only processes of the
 * owner's own macOS user can reach it, exactly as only they can read the
 * session file itself. Daemon and proxy derive it from the same config.json
 * value, so they always agree on it.
 */
export function daemonSocketPath(sessionPath: string): string {
  return path.join(path.dirname(sessionPath), 'telegram-mcp.sock');
}
