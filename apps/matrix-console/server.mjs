/**
 * Matrix Console Core API server.
 *
 * Serves the built console (apps/matrix-console/dist), the repository file
 * access API (server/core-api.cjs) and the OpenAI/Anthropic-compatible
 * inference gateway (server/inference-gateway.cjs) over the repo's own
 * credential-aware llm-catalog client.
 *
 * Runtime-mode law (same as apps/brand-studio/server.mjs):
 *   - development/test: local caller identity allowed.
 *   - production: requests fail closed (503) until the owner configures
 *     real authentication. The Core API additionally refuses writes unless
 *     RADARMATRIX_CORE_WRITE=1 is set explicitly, in any mode.
 *
 * Usage:
 *   npm run build:matrix-console   # build the console first
 *   npm run console:serve          # serve dist + Core API + inference routes
 */

import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { handleCoreApi } = require('./server/core-api.cjs');
const { handleInference } = require('./server/inference-gateway.cjs');

const here = fileURLToPath(new URL('.', import.meta.url));
const distRoot = normalize(join(here, 'dist'));
const port = Number(process.env.PORT || 4174);
const runtimeMode = process.env.RADARMATRIX_RUNTIME_MODE || 'development';
const callerId = process.env.RADARMATRIX_CALLER_ID || (runtimeMode === 'development' ? 'admin_123' : '');
const coreWriteEnabled = process.env.RADARMATRIX_CORE_WRITE === '1';
const inferenceKey = process.env.RADARMATRIX_INFERENCE_KEY || '';
const coreRoot = resolve(process.env.RADARMATRIX_CORE_ROOT || join(here, '..', '..'));

const contentTypes = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

function sendJson(response, status, payload) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  response.end(JSON.stringify(payload));
}

async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 1024 * 1024) return undefined;
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return undefined;
  }
}

/** Bounded caller context. Production fail-closed behavior is enforced by the mode gate below. */
function authState(request) {
  const inferenceBearer = request.headers.authorization?.replace(/^Bearer\s+/i, '') ?? '';
  return {
    runtimeOpen: runtimeMode === 'development' || runtimeMode === 'test',
    caller: runtimeMode === 'development' ? (request.headers['x-radarmatrix-caller-id'] || callerId) : callerId,
    inferenceAuthorized: inferenceKey ? inferenceBearer === inferenceKey : runtimeMode !== 'production',
  };
}

async function serveStatic(response, pathname) {
  const requested = pathname === '/' ? '/index.html' : pathname;
  const absolute = normalize(join(distRoot, requested));
  if (!absolute.startsWith(distRoot)) {
    sendJson(response, 403, { error: { code: 'PATH_ESCAPES_DIST', message: 'path escapes the console build output' } });
    return;
  }
  let target = absolute;
  try {
    const stats = await stat(target);
    if (stats.isDirectory()) target = join(target, 'index.html');
  } catch {
    target = join(distRoot, 'index.html');
  }
  try {
    const body = await readFile(target);
    response.writeHead(200, { 'content-type': contentTypes[extname(target)] || 'application/octet-stream' });
    response.end(body);
  } catch {
    sendJson(response, 404, {
      error: {
        code: 'CONSOLE_NOT_BUILT',
        message: 'the console build output is missing; run `npm run build:matrix-console` first',
      },
    });
  }
}

export function createRequestHandler() {
  return async (request, response) => {
    const url = new URL(request.url || '/', `http://localhost:${port}`);
    const { pathname } = url;
    const auth = authState(request);

    if (pathname === '/healthz') {
      sendJson(response, 200, {
        ok: true,
        runtime: runtimeMode,
        core_writes: coreWriteEnabled,
        inference_key_configured: Boolean(inferenceKey),
      });
      return;
    }

    if (pathname === '/api/health') {
      sendJson(response, 200, { ok: true, runtime: runtimeMode, core: { writes: coreWriteEnabled, root: coreRoot } });
      return;
    }

    if (pathname.startsWith('/v1/') || pathname === '/models' || pathname === '/messages' || pathname === '/chat/completions' || pathname === '/responses') {
      if (!auth.inferenceAuthorized) {
        sendJson(response, auth.inferenceKey ? 401 : 503, {
          error: {
            code: auth.inferenceKey ? 'UNAUTHORIZED' : 'INFERENCE_KEY_REQUIRED',
            message: auth.inferenceKey
              ? 'a valid bearer token is required (RADARMATRIX_INFERENCE_KEY is configured)'
              : 'production inference requires RADARMATRIX_INFERENCE_KEY to be configured; refusing to serve unauthenticated model traffic',
          },
        });
        return;
      }
      const body = request.method === 'POST' ? await readJson(request) : {};
      if (body === undefined) {
        sendJson(response, 400, { error: { code: 'BAD_JSON', message: 'the request body is not valid JSON or exceeds 1 MiB' } });
        return;
      }
      try {
        const result = await handleInference({ method: request.method, pathname, body });
        if (result) {
          sendJson(response, result.status, result.payload);
          return;
        }
      } catch (error) {
        sendJson(response, 500, { error: { code: 'INFERENCE_INTERNAL', message: 'the inference gateway failed; no partial response is available' } });
        return;
      }
    }

    if (pathname.startsWith('/api/core/')) {
      if (!auth.runtimeOpen && !callerId) {
        sendJson(response, 503, { error: { code: 'AUTH_CONFIGURATION_REQUIRED', message: 'Production authentication is not configured' } });
        return;
      }
      const body = request.method === 'PUT' ? await readJson(request) : {};
      if (body === undefined) {
        sendJson(response, 400, { error: { code: 'BAD_JSON', message: 'the request body is not valid JSON or exceeds 1 MiB' } });
        return;
      }
      let result;
      try {
        result = handleCoreApi({
          method: request.method,
          pathname,
          searchParams: url.searchParams,
          body: body ?? {},
          repoRoot: coreRoot,
          allowWrites: coreWriteEnabled,
        });
      } catch {
        sendJson(response, 500, { error: { code: 'CORE_INTERNAL', message: 'the Core API failed; no partial result is available' } });
        return;
      }
      if (result) {
        sendJson(response, result.status, result.payload);
        return;
      }
    }

    await serveStatic(response, pathname);
  };
}

export function startServer({ listen = true } = {}) {
  const handler = createRequestHandler();
  const server = createServer(handler);
  if (listen) {
    server.listen(port, () => {
      process.stdout.write(`matrix console core api: http://localhost:${port} (runtime=${runtimeMode}, core writes=${coreWriteEnabled ? 'ENABLED' : 'disabled'})\n`);
    });
  }
  return server;
}

if (process.env.RADARMATRIX_NO_LISTEN !== '1' && process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  startServer();
}
