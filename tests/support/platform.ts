import { test } from 'bun:test';

/** Runs only where POSIX permission bits, symlinks and bash are part of the contract. */
export const posixTest = process.platform === 'win32' ? test.skip : test;
export const IS_WINDOWS = process.platform === 'win32';
