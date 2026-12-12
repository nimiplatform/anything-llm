import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import {
  REMOTE_TUNNEL_STREAM_KIND,
  matchTunnelRoute,
} from '@nimiplatform/kit/shell/electron/main';
import {
  ANYTHINGLLM_MANIFEST_TUNNEL_ROUTES,
  ANYTHINGLLM_TUNNEL_ROUTES,
  createTunnelAuthForwarder,
} from '../dist-electron/tunnel-bridge.js';

const appRoot = path.resolve(import.meta.dirname, '..');

function rawHttpRequest(baseUrl, reqPath, { method = 'GET', headers = {} } = {}) {
  const target = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: target.hostname,
        port: Number(target.port),
        method,
        path: reqPath,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

test('nimi.app.yaml remote_access.routes matches Electron tunnel allowlist 1:1', () => {
  const manifest = parse(readFileSync(path.join(appRoot, 'nimi.app.yaml'), 'utf8'));
  assert.equal(manifest.schema_version, 2);
  assert.equal(manifest.remote_access?.mode, 'pc-app-tunnel');
  assert.deepEqual(manifest.remote_access.routes, ANYTHINGLLM_MANIFEST_TUNNEL_ROUTES);
});

test('remote_access.routes allowlist strictly blocks privileged, admin, system, MCP, v1, experimental, and upload-link routes', () => {
  const blockedHttpRoutes = [
    ['GET', '/api/system/local-files'],
    ['POST', '/api/system/update-env'],
    ['POST', '/api/system/transcribe-audio'],
    ['GET', '/api/workspace/demo/transcribe-audio'],
    ['GET', '/api/workspace/demo/llm-capabilities'],
    ['POST', '/api/system/enable-multi-user'],
    ['POST', '/api/system/update-password'],
    ['GET', '/api/system/api-keys'],
    ['GET', '/api/mcp-servers/list'],
    ['POST', '/api/mcp-servers/toggle'],
    ['GET', '/api/v1/workspaces'],
    ['POST', '/api/v1/workspace/new'],
    ['GET', '/api/agent-skills/generated-files/report.pdf'],
    ['GET', '/api/community-hub/explore'],
    ['POST', '/api/experimental/toggle'],
    ['GET', '/api/admin/users'],
    ['POST', '/api/admin/invites/new'],
    ['POST', '/api/workspace/my-workspace/upload-link'],
    ['GET', '/api/migrate'],
    ['GET', '/api/env-dump'],
    ['POST', '/api/request-token'],
    ['GET', '/api/workspace/../system/local-files'],
    ['GET', '/api/workspace/%2e%2e/admin/users'],
  ];

  for (const [method, routePath] of blockedHttpRoutes) {
    assert.equal(
      matchTunnelRoute(ANYTHINGLLM_TUNNEL_ROUTES, REMOTE_TUNNEL_STREAM_KIND.HTTP, method, routePath),
      false,
      `Expected tunnel allowlist to block ${method} ${routePath}`,
    );
  }

  const allowedHttpRoutes = [
    ['GET', '/api/ping'],
    ['GET', '/api/setup-complete'],
    ['GET', '/api/workspaces'],
    ['POST', '/api/workspace/new'],
    ['GET', '/api/workspace/demo'],
    ['POST', '/api/workspace/demo/stream-chat'],
    ['POST', '/api/workspace/demo/upload'],
    ['POST', '/api/workspace/demo/update-embeddings'],
    ['GET', '/api/workspace/demo/embed-progress'],
    ['GET', '/api/workspace/demo/threads'],
    ['POST', '/api/workspace/demo/thread/t1/stream-chat'],
    ['GET', '/api/workspace/demo/tts/42'],
    ['POST', '/api/workspace/demo/transcribe-audio'],
  ];

  for (const [method, routePath] of allowedHttpRoutes) {
    assert.equal(
      matchTunnelRoute(ANYTHINGLLM_TUNNEL_ROUTES, REMOTE_TUNNEL_STREAM_KIND.HTTP, method, routePath),
      true,
      `Expected tunnel allowlist to allow ${method} ${routePath}`,
    );
  }

  // Agent WebSocket allowed ONLY as WebSocket, never HTTP
  assert.equal(
    matchTunnelRoute(ANYTHINGLLM_TUNNEL_ROUTES, REMOTE_TUNNEL_STREAM_KIND.WEBSOCKET, 'GET', '/api/agent-invocation/uuid-123'),
    true,
  );
  assert.equal(
    matchTunnelRoute(ANYTHINGLLM_TUNNEL_ROUTES, REMOTE_TUNNEL_STREAM_KIND.HTTP, 'GET', '/api/agent-invocation/uuid-123'),
    false,
  );
});

test('createTunnelAuthForwarder enforces allowlist, rejects browser CSRF headers, and injects private workspace token', async () => {
  const token = 'per-session-workspace-secret';
  const received = [];

  const backend = http.createServer((req, res) => {
    received.push({
      method: req.method,
      url: req.url,
      workspaceToken: req.headers['x-anythingllm-workspace'],
      auth: req.headers.authorization,
    });
    if (req.headers['x-anythingllm-workspace'] !== token) {
      res.writeHead(403).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });

  await new Promise((resolve) => backend.listen(0, '127.0.0.1', resolve));
  const backendPort = backend.address().port;
  const forwarder = await createTunnelAuthForwarder({
    targetOrigin: `http://127.0.0.1:${backendPort}`,
    token,
  });

  try {
    // Allowed workspace route succeeds with token injected (and forged token overwritten)
    const okRes = await rawHttpRequest(forwarder.baseUrl, '/api/workspaces', {
      headers: { 'x-anythingllm-workspace': 'forged-token' },
    });
    assert.equal(okRes.status, 200);
    assert.deepEqual(JSON.parse(okRes.body), { ok: true, path: '/api/workspaces' });
    assert.equal(received.at(-1)?.workspaceToken, token);

    // Forbidden routes rejected with 403 before reaching backend
    for (const [method, forbiddenPath] of [
      ['POST', '/api/system/update-env'],
      ['POST', '/api/system/transcribe-audio'],
      ['GET', '/api/workspace/demo/transcribe-audio'],
      ['GET', '/api/workspace/demo/llm-capabilities'],
      ['GET', '/api/mcp-servers/list'],
      ['GET', '/api/v1/workspaces'],
      ['GET', '/api/admin/users'],
      ['POST', '/api/workspace/demo/upload-link'],
      ['GET', '/api/agent-skills/generated-files/secret.pdf'],
      ['GET', '/api/community-hub/explore'],
      ['POST', '/api/experimental/toggle'],
    ]) {
      const res = await rawHttpRequest(forwarder.baseUrl, forbiddenPath, { method });
      assert.equal(res.status, 403, `Expected 403 for ${method} ${forbiddenPath}`);
    }

    // Browser CSRF / Authorization / Sec-Fetch headers rejected with 403
    for (const [headerName, headerValue] of [
      ['Origin', 'https://evil.example'],
      ['Referer', 'https://evil.example/page'],
      ['Cookie', 'session=leak'],
      ['Authorization', 'Bearer should-not-pass'],
      ['Sec-Fetch-Site', 'cross-site'],
    ]) {
      const res = await rawHttpRequest(forwarder.baseUrl, '/api/workspaces', {
        headers: { [headerName]: headerValue },
      });
      assert.equal(res.status, 403, `Expected 403 when ${headerName} is present`);
    }

    // Only the single valid request reached backend
    assert.equal(received.length, 1);
  } finally {
    await forwarder.close();
    backend.closeAllConnections?.();
    await new Promise((resolve) => backend.close(resolve));
  }
});

test('createTunnelAuthForwarder proxies allowed WebSocket upgrades and blocks forbidden WebSocket paths', async () => {
  const token = 'per-session-ws-secret';
  let observedToken = '';
  let observedPath = '';

  const backend = http.createServer((_req, res) => {
    res.writeHead(404).end();
  });
  const backendSockets = new Set();
  backend.on('upgrade', (req, socket) => {
    backendSockets.add(socket);
    observedToken = String(req.headers['x-anythingllm-workspace'] || '');
    observedPath = String(req.url || '');
    socket.on('error', () => socket.destroy());
    socket.on('end', () => socket.destroy());
    socket.on('close', () => backendSockets.delete(socket));
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n\r\n',
    );
    socket.on('data', (chunk) => socket.write(chunk));
  });

  await new Promise((resolve) => backend.listen(0, '127.0.0.1', resolve));
  const backendPort = backend.address().port;
  const forwarder = await createTunnelAuthForwarder({
    targetOrigin: `http://127.0.0.1:${backendPort}`,
    token,
  });
  const target = new URL(forwarder.baseUrl);

  try {
    // Allowed agent-invocation WS path upgrades and echoes bytes with workspace token injected
    const echoed = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: target.hostname,
        port: Number(target.port),
        method: 'GET',
        path: '/api/agent-invocation/test-uuid-1',
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version': '13',
        },
      });
      req.on('upgrade', (_res, socket) => {
        socket.once('data', (chunk) => {
          socket.destroy();
          resolve(chunk.toString('utf8'));
        });
        socket.write('ping-ws');
      });
      req.on('response', (res) => reject(new Error(`Unexpected HTTP ${res.statusCode}`)));
      req.on('error', reject);
      req.end();
    });
    assert.equal(echoed, 'ping-ws');
    assert.equal(observedToken, token);
    assert.equal(observedPath, '/api/agent-invocation/test-uuid-1');

    // Forbidden WS path is rejected with 403
    const forbiddenStatus = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: target.hostname,
        port: Number(target.port),
        method: 'GET',
        path: '/api/system/ws',
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version': '13',
        },
      });
      req.on('response', (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('upgrade', (_res, socket) => {
        socket.destroy();
        reject(new Error('Forbidden WebSocket path must not upgrade'));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(forbiddenStatus, 403);
  } finally {
    await forwarder.close();
    for (const sock of backendSockets) sock.destroy();
    backend.closeAllConnections?.();
    await new Promise((resolve) => backend.close(resolve));
  }
});
