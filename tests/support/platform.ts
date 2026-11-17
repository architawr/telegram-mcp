import { test } from 'bun:test';

/** Runs only where POSIX permission bits, symlinks and bash are part of the contract. */
export const posixTest = process.platform === 'win32' ? test.skip : test;
export const IS_WINDOWS = process.platform === 'win32';

import { rmSync } from 'node:fs';
import { relative, sep } from 'node:path';

/**
 * Removes a test's temporary directory. On Windows a SQLite file that a test
 * left open cannot be deleted (EBUSY); the OS cleans the temp directory later,
 * so that is not a failure of the test.
 */
export function removeTemporary(directory: string): void {
  try {
    rmSync(directory, { recursive: true, force: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!IS_WINDOWS || (code !== 'EBUSY' && code !== 'EPERM')) throw error;
  }
}

/** A repository-relative path with forward slashes on every platform. */
export function repoPath(root: string, file: string): string {
  return relative(root, file).split(sep).join('/');
}
