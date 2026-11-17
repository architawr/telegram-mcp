import * as net from 'node:net';
import * as path from 'node:path';

/**
 * The one module allowed to import node:net, and only for Unix domain sockets
 * between the agent-session proxy and the daemon on this Mac. Both helpers
 * take a filesystem path and nothing else: there is no host, no port and no
 * way to reach the network through them (DESIGN §4.1 still holds — the only
 * egress of this process is MTProto).
 */
function requireSocketPath(socketPath: string): string {
  if (typeof socketPath !== 'string' || !path.isAbsolute(socketPath) || socketPath.includes('\0')) {
    throw new Error(`A local socket must be an absolute filesystem path: ${String(socketPath)}`);
  }
  return socketPath;
}

export type LocalSocket = net.Socket;
export type LocalSocketServer = net.Server;

export function listenLocalSocket(
  socketPath: string,
  onConnection: (socket: LocalSocket) => void,
): Promise<LocalSocketServer> {
  const target = requireSocketPath(socketPath);
  const server = net.createServer(onConnection);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ path: target, exclusive: true }, () => {
      server.off('error', reject);
      resolve(server);
    });
  });
}

export function connectLocalSocket(socketPath: string): LocalSocket {
  return net.createConnection({ path: requireSocketPath(socketPath) });
}
