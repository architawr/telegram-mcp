import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';

const launcher = process.env.TELEGRAM_MCP_LAUNCHER
  ?? `${process.env.HOME}/Library/Application Support/TelegramMCP/launcher.sh`;
const child = spawn('/bin/bash', [launcher], { stdio: ['pipe', 'pipe', 'pipe'] });
const pending = new Map<number, {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}>();
let requestId = 0;
let terminalError: Error | null = null;

function rejectAll(error: Error): void {
  terminalError = error;
  for (const waiter of pending.values()) {
    clearTimeout(waiter.timer);
    waiter.reject(error);
  }
  pending.clear();
}

child.once('error', (error) => rejectAll(new Error(`Telegram MCP child failed: ${error.message}`)));
child.once('exit', (code, signal) => {
  if (pending.size > 0) {
    rejectAll(new Error(`Telegram MCP exited before replying (code=${code}, signal=${signal})`));
  }
});

const errors: string[] = [];
createInterface({ input: child.stderr }).on('line', (line) => errors.push(line));
createInterface({ input: child.stdout }).on('line', (line) => {
  let message: any;
  try {
    message = JSON.parse(line);
  } catch {
    rejectAll(new Error(`Telegram MCP returned non-JSON stdout: ${line.slice(0, 200)}`));
    return;
  }
  if (typeof message.id !== 'number') return;
  const waiter = pending.get(message.id);
  if (!waiter) return;
  pending.delete(message.id);
  clearTimeout(waiter.timer);
  if (message.error) waiter.reject(new Error(JSON.stringify(message.error)));
  else waiter.resolve(message.result);
});

function request(method: string, params?: Record<string, unknown>, timeoutMs = 60_000): Promise<any> {
  if (terminalError) return Promise.reject(terminalError);
  const id = ++requestId;
  const payload: Record<string, unknown> = { jsonrpc: '2.0', id, method };
  if (params) payload.params = params;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Timed out after ${timeoutMs} ms waiting for MCP response to ${method}`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(`${JSON.stringify(payload)}\n`, (error) => {
      if (!error) return;
      const waiter = pending.get(id);
      if (!waiter) return;
      pending.delete(id);
      clearTimeout(waiter.timer);
      waiter.reject(error);
    });
  });
}

function notify(method: string, params?: Record<string, unknown>): void {
  const payload: Record<string, unknown> = { jsonrpc: '2.0', method };
  if (params) payload.params = params;
  child.stdin.write(`${JSON.stringify(payload)}\n`);
}

async function waitForClose(milliseconds: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  const closePromise = once(child, 'close').then(() => true);
  const timeoutPromise = new Promise<false>((resolve) => setTimeout(() => resolve(false), milliseconds));
  return Promise.race([closePromise, timeoutPromise]);
}

try {
  const initialized = await request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'telegram-mcp-live-smoke', version: '1.0.0' },
  });
  notify('notifications/initialized');
  const listed = await request('tools/list', undefined, 15_000);
  const names = listed.tools.map((tool: any) => tool.name).sort();
  // Destructive capabilities are absent from this build rather than refused, so
  // an advertised name here means somebody re-added one.
  const forbidden = names.filter((name: string) => /delete|remove|leave|logout|block|forward|edit|markRead/i.test(name));
  if (forbidden.length > 0) throw new Error(`Forbidden tool is advertised: ${forbidden.join(', ')}`);
  const required = [
    'dialogs_list',
    'messages_getHistory',
    'messages_search',
    'messages_sendText',
    'messages_sendFile',
    'messages_clickInlineButton',
    'wait_for_reply',
  ];
  const missing = required.filter((name) => !names.includes(name));
  if (missing.length > 0) throw new Error(`Tool is not advertised: ${missing.join(', ')}`);
  // The removed confirmation argument must not come back anywhere.
  const withConfirmation = listed.tools
    .filter((tool: any) => tool?.inputSchema?.properties && 'confirmation' in tool.inputSchema.properties)
    .map((tool: any) => tool.name);
  if (withConfirmation.length > 0) {
    throw new Error(`Tool still takes a confirmation argument: ${withConfirmation.join(', ')}`);
  }
  const authorization = await request('tools/call', {
    name: 'telegram_authorization_status',
    arguments: {},
  });
  const accountStatus = await request('tools/call', {
    name: 'telegram_account_status',
    arguments: {},
  });

  process.stdout.write(`${JSON.stringify({
    ok: true,
    protocolVersion: initialized.protocolVersion,
    serverInfo: initialized.serverInfo,
    tools: names,
    authorization: JSON.parse(authorization.content[0].text),
    accountStatus: JSON.parse(accountStatus.content[0].text),
    serverLog: errors.filter((line) => /ready|verified|failed/i.test(line)),
  }, null, 2)}\n`);
} finally {
  const closeStarted = waitForClose(3000);
  child.stdin.end();
  if (!(await closeStarted)) {
    const killed = waitForClose(3000);
    child.kill('SIGTERM');
    if (!(await killed)) child.kill('SIGKILL');
  }
}
