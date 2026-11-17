import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  ftruncateSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import * as path from 'node:path';
import { dlopen, FFIType } from 'bun:ffi';

const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;
const systemLibrary = dlopen('/usr/lib/libSystem.B.dylib', {
  flock: {
    args: [FFIType.i32, FFIType.i32],
    returns: FFIType.i32,
  },
});

type LockData = {
  pid: number;
  token: string;
  startedAt: string;
};

export class SingletonLock {
  private released = false;

  private constructor(
    private readonly fd: number,
    private readonly lockPath: string,
  ) {}

  static acquire(lockDirectory: string): SingletonLock {
    mkdirSync(lockDirectory, { recursive: true, mode: 0o700 });
    chmodSync(lockDirectory, 0o700);
    const lockPath = path.join(lockDirectory, 'telegram-mcp.lock');
    const fd = openSync(lockPath, 'a+', 0o600);
    chmodSync(lockPath, 0o600);

    if (systemLibrary.symbols.flock(fd, LOCK_EX | LOCK_NB) !== 0) {
      let owner = '';
      try {
        const existing = JSON.parse(readFileSync(lockPath, 'utf8')) as Partial<LockData>;
        if (typeof existing.pid === 'number') owner = ` in PID ${existing.pid}`;
      } catch {}
      closeSync(fd);
      throw new Error(
        `Telegram MCP is already running${owner}. Only one process may use this Telegram session. Close the other dedicated Telegram task first.`,
      );
    }

    const data: LockData = {
      pid: process.pid,
      token: randomUUID(),
      startedAt: new Date().toISOString(),
    };
    ftruncateSync(fd, 0);
    writeFileSync(fd, `${JSON.stringify(data)}\n`, { encoding: 'utf8' });
    fsyncSync(fd);
    return new SingletonLock(fd, lockPath);
  }

  release(): void {
    if (this.released) return;
    this.released = true;
    try {
      systemLibrary.symbols.flock(this.fd, LOCK_UN);
    } finally {
      try { closeSync(this.fd); } catch {}
    }
  }

  get path(): string {
    return this.lockPath;
  }
}
