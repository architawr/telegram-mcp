import { TelegramClient } from '@mtcute/bun';
import { chmodSync, existsSync, mkdirSync, statSync } from 'node:fs';
import * as path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { configPathFromEnvironment, loadConfig, readProtectedSecretFile } from './config.js';

/**
 * One-time interactive sign-in from a terminal: creates the session file that
 * the daemon later uses headlessly. The MCP server itself never asks for a
 * phone number, a login code or a 2FA password — only this command does, and
 * only on a TTY the owner is sitting at.
 *
 * It refuses to touch an existing session, so it cannot be used to swap the
 * account under a running installation.
 */
export async function runLogin(): Promise<number> {
  if (!process.stdin.isTTY) {
    process.stderr.write('telegram-mcp --login must be run from an interactive terminal.\n');
    return 2;
  }
  const config = loadConfig(configPathFromEnvironment());
  const apiIdRaw = readProtectedSecretFile(config.secrets.apiIdFile, 'secrets.apiIdFile');
  const apiHash = readProtectedSecretFile(config.secrets.apiHashFile, 'secrets.apiHashFile');
  const apiId = /^\d+$/.test(apiIdRaw) ? Number(apiIdRaw) : Number.NaN;
  if (!Number.isSafeInteger(apiId) || apiId <= 0 || !/^[0-9a-f]{32}$/i.test(apiHash)) {
    process.stderr.write('The API credential files contain invalid values (get them at https://my.telegram.org).\n');
    return 1;
  }

  const sessionPath = config.sessionPath;
  if (existsSync(sessionPath) && statSync(sessionPath).size > 0) {
    process.stderr.write(`A session already exists at ${sessionPath}; refusing to overwrite it.\n`);
    return 1;
  }
  mkdirSync(path.dirname(sessionPath), { recursive: true, mode: 0o700 });
  chmodSync(path.dirname(sessionPath), 0o700);

  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  const ask = (question: string) => prompt.question(question).then((answer) => answer.trim());
  const client = new TelegramClient({ apiId, apiHash, storage: sessionPath, logLevel: 1 });
  try {
    const user = await client.start({
      phone: () => ask('Phone number (international format, e.g. +15551234567): '),
      code: () => ask('Login code from Telegram: '),
      password: () => ask('Two-step verification password: '),
      codeSentCallback: () => { process.stderr.write('Telegram sent a login code.\n'); },
      invalidCodeCallback: (kind) => { process.stderr.write(`That ${kind} was not accepted, try again.\n`); },
    });
    chmodSync(sessionPath, 0o600);
    const id = String(user.id);
    process.stderr.write(`Signed in as ${user.username ? `@${user.username}` : user.displayName} (id ${id}).\n`);
    if (id !== config.ownerId) {
      process.stderr.write(
        `config.json pins ownerId ${config.ownerId}, but this session belongs to ${id}.\n` +
        `Set "ownerId": "${id}" in config.json before installing; the server refuses any other account.\n`,
      );
      return 3;
    }
    return 0;
  } finally {
    prompt.close();
    await client.disconnect().catch(() => {});
  }
}
