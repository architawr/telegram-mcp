import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { chmodSync, lstatSync, unlinkSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import type { HttpConfig } from '../config.js';
import { MAX_MEDIA_BYTES, type MediaStore } from '../media/media-store.js';

export interface HttpEndpointOptions {
  config: HttpConfig;
  media: MediaStore;
  /** Builds one MCP endpoint per request; all of them share one runtime. */
  createServer: () => Server;
  /** Addresses of this machine; replaced in tests. */
  ownAddresses?: () => string[];
}

/**
 * MCP and file transfer for agents on other machines.
 *
 * It listens on a Unix socket, never on a port, and that is the security of it:
 * only root and this user can open the socket, so a request can only come from
 * `tailscale serve`, and only then can its identity headers be believed. A port
 * on 127.0.0.1 would let any other service on the host claim to be the owner.
 *
 * Tailscale names the owner of the calling *device*. This server is itself one of
 * the owner's devices, so any local service that opened the tailnet address
 * would be introduced as the owner. Requests from this machine's own addresses
 * are therefore refused; what may use the account here has `--connect`.
 *
 * Tailscale identity is ambient, like a cookie: any page open in the owner's
 * browser could make it send a request here. Agents never send an Origin header
 * and browsers cannot omit it, so a request that carries one is refused.
 */
export function startHttpEndpoint(options: HttpEndpointOptions): { stop(): Promise<void> } {
  const { socketPath } = options.config;
  removeStaleSocket(socketPath);
  const listener = {
    unix: socketPath,
    // wait_for_reply holds a request open for minutes, and Bun's default cuts a
    // silent one after ten seconds. It honours this on a Unix socket too; only
    // its type says otherwise.
    idleTimeout: 0,
    maxRequestBodySize: MAX_MEDIA_BYTES,
    fetch: (request: Request) => handleHttpRequest(request, options),
    error: () => problem(500, 'Internal error'),
  };
  const server = Bun.serve(listener as unknown as Parameters<typeof Bun.serve>[0]);
  chmodSync(socketPath, 0o600);
  return {
    async stop() {
      await server.stop(true);
      removeStaleSocket(socketPath);
    },
  };
}

export async function handleHttpRequest(request: Request, options: HttpEndpointOptions): Promise<Response> {
  const refusal = refuse(request, options);
  if (refusal) return refusal;

  const url = new URL(request.url);
  if (url.pathname === '/mcp') {
    // Stateless: a restart of this server never strands a client on a dead
    // session, and nothing here sends a message the client did not ask for.
    if (request.method !== 'POST') return problem(405, 'Use POST');
    const transport = new WebStandardStreamableHTTPServerTransport({});
    const server = options.createServer();
    await server.connect(transport);
    // A client that hung up leaves nothing behind. A send already on its way
    // still completes and is journalled, as with any lost connection.
    request.signal.addEventListener('abort', () => { void server.close().catch(() => {}); }, { once: true });
    return transport.handleRequest(request);
  }
  if (url.pathname === '/files' && (request.method === 'POST' || request.method === 'PUT')) {
    return receiveFile(request, url, options.media);
  }
  const download = /^\/files\/([^/]+)$/.exec(url.pathname);
  if (download && request.method === 'GET') {
    const file = options.media.get(download[1]);
    if (!file) return problem(404, 'No such file, or it has expired');
    return new Response(Bun.file(file.path), {
      headers: {
        'content-type': file.mime,
        'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store',
      },
    });
  }
  return problem(404, 'Not found');
}

function refuse(request: Request, { config, ownAddresses = localAddresses }: HttpEndpointOptions): Response | null {
  if (request.headers.has('origin') || request.headers.has('sec-fetch-site')) {
    return problem(403, 'Browsers are not served');
  }
  // Serve replaces the X-Forwarded-* and Tailscale-* headers of the caller. With
  // a Unix socket behind it, Host is always "localhost".
  if (request.headers.get('x-forwarded-host')?.toLowerCase() !== new URL(config.publicUrl).host) {
    return problem(403, 'Unexpected host');
  }
  const caller = request.headers.get('x-forwarded-for')?.trim();
  const callerLower = caller?.toLowerCase();
  if (!caller || !callerLower || caller.includes(',') || ownAddresses().some((a) => a.toLowerCase() === callerLower)) {
    return problem(403, 'Services on this server are not served');
  }
  // Absent for a tagged device and for anything arriving from the internet.
  const loginHeader = request.headers.get('tailscale-user-login');
  if (loginHeader === null) {
    if (!(config.allowedTaggedIps ?? []).includes(callerLower)) {
      return problem(403, 'This Tailscale login is not allowed');
    }
    return null;
  }
  const login = loginHeader.trim().toLowerCase();
  if (!login || !config.allowedLogins.includes(login)) return problem(403, 'This Tailscale login is not allowed');
  return null;
}

async function receiveFile(request: Request, url: URL, store: MediaStore): Promise<Response> {
  if (!request.body) return problem(400, 'Send the file as the request body');
  if (Number(request.headers.get('content-length') ?? 0) > MAX_MEDIA_BYTES) return problem(413, 'File is too large');
  const { id, path } = store.allocate();
  const sink = Bun.file(path).writer();
  try {
    let received = 0;
    for await (const chunk of request.body) {
      received += chunk.byteLength;
      if (received > MAX_MEDIA_BYTES) throw new RangeError('File is too large');
      sink.write(chunk);
      await sink.flush();
    }
    await sink.end();
    if (received === 0) throw new TypeError('The file is empty');
    const name = url.searchParams.get('name') ?? 'file';
    // What `curl --data-binary` declares about everything says nothing.
    const declared = request.headers.get('content-type') ?? '';
    const mime = !declared || declared.startsWith('application/x-www-form-urlencoded') ? Bun.file(name).type : declared;
    const file = store.commit(id, { direction: 'outgoing', name, mime });
    return Response.json({
      fileId: file.id, name: file.name, bytes: file.size, expiresAt: new Date(file.expiresAt).toISOString(),
    });
  } catch (error) {
    await Promise.resolve(sink.end()).catch(() => {});
    store.discard(id);
    if (error instanceof RangeError) return problem(413, error.message);
    if (error instanceof TypeError) return problem(400, error.message);
    throw error;
  }
}

function problem(status: number, message: string): Response {
  return Response.json({ error: message }, { status });
}

function localAddresses(): string[] {
  return Object.values(networkInterfaces()).flatMap((entries) => (entries ?? []).map((entry) => entry.address));
}

function removeStaleSocket(socketPath: string): void {
  try {
    if (!lstatSync(socketPath).isSocket()) throw new Error(`Refusing to replace a non-socket file at ${socketPath}`);
    unlinkSync(socketPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}
