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
import { dlopen, FFIType, ptr } from 'bun:ffi';
import { IS_WINDOWS } from '../platform.js';

type LockData = {
  pid: number;
  token: string;
  startedAt: string;
};

/** An OS-level exclusive hold on one file, released by the OS when the process dies. */
interface ExclusiveHold {
  release(): void;
}

// ---------------------------------------------------------------- POSIX: flock

const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;

let posixFlock: ((fd: number, operation: number) => number) | null = null;
function flock(fd: number, operation: number): number {
  if (!posixFlock) {
    const library = process.platform === 'darwin' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6';
    const { symbols } = dlopen(library, {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    });
    posixFlock = (fd, op) => symbols.flock(fd, op) as number;
  }
  return posixFlock(fd, operation);
}

function holdPosix(fd: number): ExclusiveHold | null {
  if (flock(fd, LOCK_EX | LOCK_NB) !== 0) return null;
  return { release: () => { flock(fd, LOCK_UN); } };
}

// ------------------------------------------------- Windows: no-share file handle

const GENERIC_READ = 0x80000000;
const OPEN_ALWAYS = 4;
const FILE_ATTRIBUTE_NORMAL = 0x80;
const INVALID_HANDLE_VALUE = 0xffffffffffffffffn;

type Kernel32 = {
  CreateFileW: (...args: unknown[]) => number | bigint;
  CloseHandle: (handle: bigint) => number;
};
let kernel32: Kernel32 | null = null;
function windowsApi(): Kernel32 {
  if (!kernel32) {
    const { symbols } = dlopen('kernel32.dll', {
      CreateFileW: {
        args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr],
        returns: FFIType.u64,
      },
      CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
    });
    kernel32 = symbols as unknown as Kernel32;
  }
  return kernel32;
}

/**
 * Windows has no advisory flock, but a handle opened with share mode 0 is
 * exclusive: every other open of the same file fails with a sharing violation
 * until the handle is closed or the process exits.
 */
function holdWindows(lockPath: string): ExclusiveHold | null {
  const api = windowsApi();
  const wide = Buffer.from(`${lockPath}\0`, 'utf16le');
  const handle = BigInt(api.CreateFileW(ptr(wide), GENERIC_READ, 0, null, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, null));
  if (handle === INVALID_HANDLE_VALUE || handle === 0n) return null;
  return { release: () => { api.CloseHandle(handle); } };
}

// ---------------------------------------------------------------------- lock

/**
 * Guarantees one process per Telegram session file. The lock is taken on a
 * file next to the session and is released by the operating system when the
 * owner dies, so a crash never leaves a stale lock behind.
 */
export class SingletonLock {
  private released = false;

  private constructor(
    private readonly hold: ExclusiveHold,
    private readonly lockPath: string,
    private readonly fd: number | null,
  ) {}

  static acquire(lockDirectory: string): SingletonLock {
    mkdirSync(lockDirectory, { recursive: true, mode: 0o700 });
    if (!IS_WINDOWS) chmodSync(lockDirectory, 0o700);
    const lockPath = path.join(lockDirectory, 'telegram-mcp.lock');

    if (IS_WINDOWS) {
      // The locked file cannot be opened again while held, so the owner
      // record lives beside it; it is informational only.
      const ownerPath = path.join(lockDirectory, 'telegram-mcp.lock.owner');
      const hold = holdWindows(lockPath);
      if (!hold) throw alreadyRunning(ownerPath);
      writeOwner(ownerPath);
      return new SingletonLock(hold, lockPath, null);
    }

    const fd = openSync(lockPath, 'a+', 0o600);
    chmodSync(lockPath, 0o600);
    const hold = holdPosix(fd);
    if (!hold) {
      closeSync(fd);
      throw alreadyRunning(lockPath);
    }
    ftruncateSync(fd, 0);
    writeFileSync(fd, `${JSON.stringify(ownerData())}\n`, { encoding: 'utf8' });
    fsyncSync(fd);
    return new SingletonLock(hold, lockPath, fd);
  }

  release(): void {
    if (this.released) return;
    this.released = true;
    try {
      this.hold.release();
    } finally {
      if (this.fd !== null) {
        try { closeSync(this.fd); } catch {}
      }
    }
  }

  get path(): string {
    return this.lockPath;
  }
}

function ownerData(): LockData {
  return { pid: process.pid, token: randomUUID(), startedAt: new Date().toISOString() };
}

function writeOwner(ownerPath: string): void {
  try {
    writeFileSync(ownerPath, `${JSON.stringify(ownerData())}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch {}
}

function alreadyRunning(recordPath: string): Error {
  let owner = '';
  try {
    const existing = JSON.parse(readFileSync(recordPath, 'utf8')) as Partial<LockData>;
    if (typeof existing.pid === 'number') owner = ` in PID ${existing.pid}`;
  } catch {}
  return new Error(
    `Telegram MCP is already running${owner}. Only one process may use this Telegram session.`,
  );
}
