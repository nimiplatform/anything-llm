import http, { type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import {
  REMOTE_TUNNEL_STREAM_KIND,
  matchTunnelRoute,
  type RemoteTunnelRouteRule,
} from '@nimiplatform/kit/shell/electron/main';

export type ManifestTunnelRouteEntry = Readonly<{
  path: string;
  methods?: readonly string[];
  kind: 'http' | 'websocket';
}>;

/**
 * Canonical pc-app-tunnel route allowlist for AnythingLLM.
 * Must stay 1:1 with `remote_access.routes` in `nimi.app.yaml`.
 * Strictly excludes `/api/system/*`, `/api/mcp-servers/*`, `/api/v1/*`,
 * `/api/agent-skills/*`, `/api/community-hub/*`, `/api/experimental/*`,
 * `/api/admin/*`, and `/api/workspace/:slug/upload-link`.
 */
export const ANYTHINGLLM_MANIFEST_TUNNEL_ROUTES: readonly ManifestTunnelRouteEntry[] = Object.freeze([
  { path: '/api/ping', methods: ['GET'], kind: 'http' },
  { path: '/api/setup-complete', methods: ['GET'], kind: 'http' },
  { path: '/api/onboarding', methods: ['GET'], kind: 'http' },
  { path: '/api/workspaces', methods: ['GET'], kind: 'http' },
  { path: '/api/workspace/new', methods: ['POST'], kind: 'http' },
  { path: '/api/workspace/search', methods: ['POST'], kind: 'http' },
  { path: '/api/workspace/workspace-chats/:id', methods: ['PUT'], kind: 'http' },
  { path: '/api/workspace/:slug', methods: ['GET', 'DELETE'], kind: 'http' },
  { path: '/api/workspace/:slug/update', methods: ['POST'], kind: 'http' },
  { path: '/api/workspace/:slug/is-agent-command-available', methods: ['GET'], kind: 'http' },
  { path: '/api/workspace/:slug/suggested-messages', methods: ['GET', 'POST'], kind: 'http' },
  { path: '/api/workspace/:slug/prompt-history', methods: ['GET', 'DELETE'], kind: 'http' },
  { path: '/api/workspace/:slug/prompt-history/:id', methods: ['DELETE'], kind: 'http' },
  { path: '/api/workspace/:slug/chats', methods: ['GET'], kind: 'http' },
  { path: '/api/workspace/:slug/stream-chat', methods: ['POST'], kind: 'http' },
  { path: '/api/workspace/:slug/update-chat', methods: ['POST'], kind: 'http' },
  { path: '/api/workspace/:slug/delete-chats', methods: ['DELETE'], kind: 'http' },
  { path: '/api/workspace/:slug/delete-edited-chats', methods: ['DELETE'], kind: 'http' },
  { path: '/api/workspace/:slug/chat-feedback/:chatId', methods: ['POST'], kind: 'http' },
  { path: '/api/workspace/:slug/transcribe-audio', methods: ['POST'], kind: 'http' },
  { path: '/api/workspace/:slug/tts/:chatId', methods: ['GET'], kind: 'http' },
  { path: '/api/workspace/:slug/upload', methods: ['POST'], kind: 'http' },
  { path: '/api/workspace/:slug/upload-and-embed', methods: ['POST'], kind: 'http' },
  { path: '/api/workspace/:slug/remove-and-unembed', methods: ['DELETE'], kind: 'http' },
  { path: '/api/workspace/:slug/update-embeddings', methods: ['POST'], kind: 'http' },
  { path: '/api/workspace/:slug/update-pin', methods: ['POST'], kind: 'http' },
  { path: '/api/workspace/:slug/reset-vector-db', methods: ['DELETE'], kind: 'http' },
  { path: '/api/workspace/:slug/embed-progress', methods: ['GET'], kind: 'http' },
  { path: '/api/workspace/:slug/embed-queue', methods: ['DELETE'], kind: 'http' },
  { path: '/api/workspace/:slug/parsed-files', methods: ['GET'], kind: 'http' },
  { path: '/api/workspace/:slug/parse', methods: ['POST'], kind: 'http' },
  { path: '/api/workspace/:slug/delete-parsed-files', methods: ['DELETE'], kind: 'http' },
  { path: '/api/workspace/:slug/embed-parsed-file/:fileId', methods: ['POST'], kind: 'http' },
  { path: '/api/workspace/:slug/move-parsed-files', methods: ['POST'], kind: 'http' },
  { path: '/api/workspace/:slug/threads', methods: ['GET'], kind: 'http' },
  { path: '/api/workspace/:slug/thread/new', methods: ['POST'], kind: 'http' },
  { path: '/api/workspace/:slug/thread/fork', methods: ['POST'], kind: 'http' },
  { path: '/api/workspace/:slug/thread-bulk-delete', methods: ['DELETE'], kind: 'http' },
  { path: '/api/workspace/:slug/thread/:threadSlug', methods: ['DELETE'], kind: 'http' },
  { path: '/api/workspace/:slug/thread/:threadSlug/chats', methods: ['GET'], kind: 'http' },
  { path: '/api/workspace/:slug/thread/:threadSlug/stream-chat', methods: ['POST'], kind: 'http' },
  { path: '/api/workspace/:slug/thread/:threadSlug/update', methods: ['POST'], kind: 'http' },
  { path: '/api/workspace/:slug/thread/:threadSlug/update-chat', methods: ['POST'], kind: 'http' },
  { path: '/api/workspace/:slug/thread/:threadSlug/delete-edited-chats', methods: ['DELETE'], kind: 'http' },
  { path: '/api/document/create-folder', methods: ['POST'], kind: 'http' },
  { path: '/api/document/move-files', methods: ['POST'], kind: 'http' },
  { path: '/api/image-generation/generated-images/:filename', methods: ['GET'], kind: 'http' },
  { path: '/api/agent-invocation/:uuid', kind: 'websocket' },
]);

export const ANYTHINGLLM_TUNNEL_ROUTES: readonly RemoteTunnelRouteRule[] = Object.freeze(
  ANYTHINGLLM_MANIFEST_TUNNEL_ROUTES.map((entry) => Object.freeze({
    path: entry.path,
    methods: Object.freeze(entry.kind === 'websocket' ? [] : [...(entry.methods ?? [])]),
    websocket: entry.kind === 'websocket',
  })),
);

export type TunnelAuthForwarder = Readonly<{
  baseUrl: string;
  close: () => Promise<void>;
}>;

const REJECTED_BROWSER_HEADERS = new Set(['origin', 'referer', 'cookie', 'authorization']);

function isLoopbackAddress(remoteAddress: string | undefined): boolean {
  return remoteAddress === '127.0.0.1' || remoteAddress === '::ffff:127.0.0.1';
}

function hasForbiddenBrowserHeader(headers: IncomingHttpHeaders): boolean {
  for (const key of Object.keys(headers)) {
    const lower = key.toLowerCase();
    if (REJECTED_BROWSER_HEADERS.has(lower) || lower.startsWith('sec-fetch-')) {
      return true;
    }
  }
  return false;
}

function buildForwardedHeaders(
  incoming: IncomingHttpHeaders,
  targetHost: string,
  token: string,
  preserveUpgradeHeaders: boolean,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [rawKey, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    const key = rawKey.toLowerCase();
    if (key === 'x-anythingllm-workspace' || key === 'host' || REJECTED_BROWSER_HEADERS.has(key)) {
      continue;
    }
    if (!preserveUpgradeHeaders && (key === 'connection' || key === 'upgrade' || key === 'keep-alive')) {
      continue;
    }
    out[key] = value;
  }
  out.host = targetHost;
  out['x-anythingllm-workspace'] = token;
  return out;
}

/**
 * Localhost-only reverse proxy used exclusively as the `baseUrl` target of Kit's
 * `startLocalAppTunnel()`. It enforces the same exact route allowlist and injects
 * AnythingLLM's private per-session `X-AnythingLLM-Workspace` header so the backend
 * keeps its localhost authentication boundary intact while rejecting browser CSRF.
 */
export async function createTunnelAuthForwarder(options: {
  readonly targetOrigin: string;
  readonly token: string;
  readonly routes?: readonly RemoteTunnelRouteRule[];
}): Promise<TunnelAuthForwarder> {
  const target = new URL(options.targetOrigin);
  if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1' || !target.port) {
    throw new Error('Tunnel auth forwarder targetOrigin must be http://127.0.0.1:<port>');
  }
  const routes = options.routes ?? ANYTHINGLLM_TUNNEL_ROUTES;
  const targetPort = Number(target.port);
  const targetHost = target.host;
  let boundHost = '';
  let closed = false;
  const activeUpgradeSockets = new Set<Duplex>();

  const isAuthorizedTunnelRequest = (
    req: IncomingMessage,
    streamKind: typeof REMOTE_TUNNEL_STREAM_KIND.HTTP | typeof REMOTE_TUNNEL_STREAM_KIND.WEBSOCKET,
  ): boolean => {
    if (closed) return false;
    if (!isLoopbackAddress(req.socket.remoteAddress)) return false;
    if (!boundHost || req.headers.host !== boundHost) return false;
    if (hasForbiddenBrowserHeader(req.headers)) return false;
    const method = (req.method ?? 'GET').toUpperCase();
    const pathAndQuery = req.url ?? '';
    return matchTunnelRoute(routes, streamKind, method, pathAndQuery);
  };

  const server: Server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    if (!isAuthorizedTunnelRequest(req, REMOTE_TUNNEL_STREAM_KIND.HTTP)) {
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ error: 'Route forbidden by Nimi tunnel allowlist.' }));
      return;
    }

    const upstreamReq = http.request(
      {
        hostname: '127.0.0.1',
        port: targetPort,
        method: req.method,
        path: req.url,
        headers: buildForwardedHeaders(req.headers, targetHost, options.token, false),
      },
      (upstreamRes) => {
        if (res.destroyed) {
          upstreamRes.destroy();
          return;
        }
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );

    upstreamReq.on('error', () => {
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(502, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ error: 'Local workspace backend unavailable.' }));
      } else if (!res.destroyed) {
        res.destroy();
      }
    });
    req.on('aborted', () => upstreamReq.destroy());
    res.on('close', () => {
      if (!res.writableFinished) upstreamReq.destroy();
    });
    req.pipe(upstreamReq);
  });

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (!isAuthorizedTunnelRequest(req, REMOTE_TUNNEL_STREAM_KIND.WEBSOCKET)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      return;
    }

    activeUpgradeSockets.add(socket);
    const untrackClient = () => activeUpgradeSockets.delete(socket);
    socket.once('close', untrackClient);

    const upstreamReq = http.request({
      hostname: '127.0.0.1',
      port: targetPort,
      method: 'GET',
      path: req.url,
      headers: buildForwardedHeaders(req.headers, targetHost, options.token, true),
    });

    upstreamReq.on('upgrade', (upstreamRes, upstreamSocket, upstreamHead) => {
      if (closed || socket.destroyed) {
        upstreamSocket.destroy();
        return;
      }
      activeUpgradeSockets.add(upstreamSocket);
      const statusLine = `HTTP/1.1 ${upstreamRes.statusCode ?? 101} ${upstreamRes.statusMessage || 'Switching Protocols'}\r\n`;
      let rawHeaders = '';
      for (let i = 0; i < upstreamRes.rawHeaders.length; i += 2) {
        rawHeaders += `${upstreamRes.rawHeaders[i]}: ${upstreamRes.rawHeaders[i + 1]}\r\n`;
      }
      socket.write(`${statusLine}${rawHeaders}\r\n`);
      if (upstreamHead.byteLength > 0) socket.write(upstreamHead);
      if (head.byteLength > 0) upstreamSocket.write(head);
      upstreamSocket.pipe(socket);
      socket.pipe(upstreamSocket);

      const teardown = () => {
        activeUpgradeSockets.delete(socket);
        activeUpgradeSockets.delete(upstreamSocket);
        if (!socket.destroyed) socket.destroy();
        if (!upstreamSocket.destroyed) upstreamSocket.destroy();
      };
      socket.on('error', teardown);
      upstreamSocket.on('error', teardown);
      socket.on('close', teardown);
      upstreamSocket.on('close', teardown);
    });

    upstreamReq.on('response', (upstreamRes) => {
      upstreamRes.resume();
      activeUpgradeSockets.delete(socket);
      if (!socket.destroyed) {
        socket.end(`HTTP/1.1 ${upstreamRes.statusCode ?? 502} Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      }
    });

    upstreamReq.on('error', () => {
      activeUpgradeSockets.delete(socket);
      if (!socket.destroyed) {
        socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      }
    });

    upstreamReq.end();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      const addr = server.address() as AddressInfo | null;
      if (!addr || addr.port < 1) {
        reject(new Error('Failed to bind tunnel auth forwarder'));
        return;
      }
      boundHost = `127.0.0.1:${addr.port}`;
      resolve();
    });
  });

  return Object.freeze({
    baseUrl: `http://${boundHost}`,
    close: async () => {
      if (closed) return;
      closed = true;
      for (const upgradedSocket of activeUpgradeSockets) {
        try {
          upgradedSocket.destroy();
        } catch {
          // ignore
        }
      }
      activeUpgradeSockets.clear();
      try {
        server.closeAllConnections();
      } catch {
        // ignore if already closed
      }
      await new Promise<void>((resolve) => {
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
      });
    },
  });
}
