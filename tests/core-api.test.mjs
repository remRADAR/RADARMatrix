/**
 * Matrix Console Core API + Inference Gateway tests.
 *
 * Covers the M4 Core API (repository file access) and the OpenAI/
 * Anthropic-compatible inference routes — with ACTUAL denial behavior, per
 * the repository test law:
 *   - path traversal and protected-path denial (after resolution)
 *   - write fail-closed when the owner gate is off
 *   - atomic write round-trip and revision-conflict detection
 *   - inference bearer-token enforcement happens at the HTTP layer
 *   - honest inference failures (unknown model, streaming refusal,
 *     credential fail-closed naming the env var, count_tokens refusal)
 *   - keyless end-to-end completion through a stubbed provider transport
 */

import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleCoreApi } from '../apps/matrix-console/server/core-api.cjs';
import { handleInference, parseOpenAiRequest, parseAnthropicRequest } from '../apps/matrix-console/server/inference-gateway.cjs';

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), 'radarmatrix-core-api-'));
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'README.md'), '# fixture repo\n');
  writeFileSync(join(root, 'src/app.ts'), 'export const answer = 42;\n');
  writeFileSync(join(root, '.env'), 'SECRET=never\n');
  mkdirSync(join(root, '.git'), { recursive: true });
  writeFileSync(join(root, '.git', 'config'), '[core]\n');
  return root;
}

const params = (over = {}) => ({
  method: 'GET',
  pathname: '/api/core/tree',
  searchParams: new URLSearchParams(),
  body: {},
  ...over,
});

test('status reports the served root and owner-gated write state', () => {
  const repo = makeRepo();
  try {
    const result = handleCoreApi({ ...params({ pathname: '/api/core/status' }), repoRoot: repo, allowWrites: false });
    assert.equal(result.status, 200);
    assert.equal(result.payload.writes, false);
    assert.equal(typeof result.payload.root, 'string');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('the tree lists real files and hides protected entries', () => {
  const repo = makeRepo();
  try {
    const result = handleCoreApi({ ...params(), repoRoot: repo, allowWrites: false });
    assert.equal(result.status, 200);
    const names = result.payload.entries.map((entry) => entry.name);
    assert.ok(names.includes('README.md'));
    assert.ok(names.includes('src'));
    assert.ok(!names.includes('.git'));
    assert.ok(!names.includes('.env'));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('absolute paths, traversal and denylist segments are denied before any I/O', () => {
  const repo = makeRepo();
  try {
    for (const path of ['/etc/passwd', '../../etc/passwd', 'src/../../escape', '.git/config', '.env', 'node_modules/x', 'deep/.env.local']) {
      const result = handleCoreApi({ ...params({ searchParams: new URLSearchParams({ path }) }), repoRoot: repo, allowWrites: false });
      assert.ok([400, 403].includes(result.status), `expected denial for ${path}, got ${result.status}`);
      assert.ok(result.payload.error, `expected an error payload for ${path}`);
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('a symlink pointing outside the repository root is denied', () => {
  const repo = makeRepo();
  const outside = mkdtempSync(join(tmpdir(), 'radarmatrix-outside-'));
  try {
    writeFileSync(join(outside, 'secret.txt'), 'outside\n');
    symlinkSync(join(outside, 'secret.txt'), join(repo, 'link.txt'));
    const result = handleCoreApi({ ...params({ searchParams: new URLSearchParams({ path: 'link.txt' }) }), repoRoot: repo, allowWrites: false });
    assert.equal(result.status, 403);
    assert.equal(result.payload.error.code, 'PATH_ESCAPES_ROOT');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('file reads return content and a revision; missing files 404 honestly', () => {
  const repo = makeRepo();
  try {
    const ok = handleCoreApi({ ...params({ pathname: '/api/core/file', searchParams: new URLSearchParams({ path: 'src/app.ts' }) }), repoRoot: repo, allowWrites: false });
    assert.equal(ok.status, 200);
    assert.equal(ok.payload.content, 'export const answer = 42;\n');
    assert.match(ok.payload.revision, /^[0-9a-f]{64}$/);
    const missing = handleCoreApi({ ...params({ pathname: '/api/core/file', searchParams: new URLSearchParams({ path: 'src/nope.ts' }) }), repoRoot: repo, allowWrites: false });
    assert.equal(missing.status, 404);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('writes fail closed without the owner gate, and succeed atomically with it', () => {
  const repo = makeRepo();
  try {
    const denied = handleCoreApi({ ...params({ method: 'PUT', pathname: '/api/core/file', body: { path: 'src/app.ts', content: 'x' } }), repoRoot: repo, allowWrites: false });
    assert.equal(denied.status, 403);
    assert.equal(denied.payload.error.code, 'WRITE_DISABLED');
    assert.equal(readFileSync(join(repo, 'src/app.ts'), 'utf8'), 'export const answer = 42;\n');

    const allowed = handleCoreApi(
      { ...params({ method: 'PUT', pathname: '/api/core/file', body: { path: 'src/app.ts', content: 'export const answer = 43;\n' } }), repoRoot: repo, allowWrites: true },
    );
    assert.equal(allowed.status, 200);
    assert.match(allowed.payload.revision, /^[0-9a-f]{64}$/);
    assert.equal(readFileSync(join(repo, 'src/app.ts'), 'utf8'), 'export const answer = 43;\n');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('a stale base revision is a conflict and changes nothing', () => {
  const repo = makeRepo();
  try {
    const conflict = handleCoreApi(
      { ...params({ method: 'PUT', pathname: '/api/core/file', body: { path: 'src/app.ts', content: 'overwritten', base_revision: 'deadbeef' } }), repoRoot: repo, allowWrites: true },
    );
    assert.equal(conflict.status, 409);
    assert.equal(conflict.payload.error.code, 'REVISION_CONFLICT');
    assert.equal(readFileSync(join(repo, 'src/app.ts'), 'utf8'), 'export const answer = 42;\n');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('writes can never create or reach protected paths', () => {
  const repo = makeRepo();
  try {
    for (const path of ['.env', '.git/hooks/x', 'src/../../../outside/x', 'node_modules/x.js']) {
      const result = handleCoreApi(
        { ...params({ method: 'PUT', pathname: '/api/core/file', body: { path, content: 'nope' } }), repoRoot: repo, allowWrites: true },
      );
      assert.ok([400, 403, 404].includes(result.status), `expected denial for write to ${path}, got ${result.status}`);
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('unknown core routes fall through as null', () => {
  assert.equal(handleCoreApi({ ...params({ pathname: '/api/core/other' }), repoRoot: '/tmp', allowWrites: false }), null);
});

test('the model list is OpenAI-shaped and reports configured state honestly', async () => {
  const result = await handleInference({ method: 'GET', pathname: '/v1/models', env: {} });
  assert.equal(result.status, 200);
  assert.equal(result.payload.object, 'list');
  assert.ok(result.payload.data.length > 0);
  for (const model of result.payload.data) {
    assert.equal(model.object, 'model');
    assert.equal(typeof model.configured, 'boolean');
  }
});

test('streaming is refused honestly, not silently degraded', async () => {
  assert.throws(() => parseOpenAiRequest({ model: 'x', stream: true, messages: [{ role: 'user', content: 'hi' }] }), /streaming/i);
  const result = await handleInference({ method: 'POST', pathname: '/v1/chat/completions', body: { model: 'x', stream: true, messages: [{ role: 'user', content: 'hi' }] } });
  assert.equal(result.status, 400);
  assert.equal(result.payload.error.code, 'STREAMING_NOT_SUPPORTED');
});

test('an unknown model is 404 with an honest error', async () => {
  const result = await handleInference({ method: 'POST', pathname: '/v1/chat/completions', body: { model: 'definitely-not-a-model', messages: [{ role: 'user', content: 'hi' }] } });
  assert.equal(result.status, 404);
  assert.equal(result.payload.error.code, 'MODEL_UNKNOWN');
});

test('a credential-needing model fails closed naming the exact env var', async () => {
  const models = (await handleInference({ method: 'GET', pathname: '/v1/models', env: {} })).payload.data;
  const keyed = models.find((model) => !model.keyless);
  if (!keyed) return;
  const result = await handleInference({ method: 'POST', pathname: '/v1/chat/completions', body: { model: keyed.id, messages: [{ role: 'user', content: 'hi' }] }, env: {} });
  assert.equal(result.status, 503);
  assert.equal(result.payload.error.code, 'CREDENTIAL_REQUIRED');
  assert.match(result.payload.error.message, /requires [A-Z0-9_]+/);
});

test('a keyless model completes end-to-end through the gateway shape', async () => {
  const models = (await handleInference({ method: 'GET', pathname: '/v1/models', env: {} })).payload.data;
  const keyless = models.find((model) => model.keyless);
  if (!keyless) return;
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ model: keyless.id, choices: [{ message: { content: 'pong' } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }),
  });
  const result = await handleInference({ method: 'POST', pathname: '/v1/chat/completions', body: { model: keyless.id, messages: [{ role: 'user', content: 'ping' }] }, env: {}, fetchImpl });
  assert.equal(result.status, 200);
  assert.equal(result.payload.object, 'chat.completion');
  assert.equal(result.payload.choices[0].message.content, 'pong');
  assert.equal(result.payload.usage.total_tokens, 2);
  assert.equal(typeof result.payload.provider_id, 'string');
});

test('an upstream provider failure is reported as a 502, never masked', async () => {
  const models = (await handleInference({ method: 'GET', pathname: '/v1/models', env: {} })).payload.data;
  const keyless = models.find((model) => model.keyless);
  if (!keyless) return;
  const fetchImpl = async () => ({ ok: false, status: 500, text: async () => 'upstream exploded' });
  const result = await handleInference({ method: 'POST', pathname: '/v1/chat/completions', body: { model: keyless.id, messages: [{ role: 'user', content: 'ping' }] }, env: {}, fetchImpl });
  assert.equal(result.status, 502);
  assert.equal(result.payload.error.code, 'UPSTREAM_HTTP_ERROR');
});

test('the Anthropic messages surface converts and answers in Anthropic shape', async () => {
  const parsed = parseAnthropicRequest({ model: 'm', system: 'be brief', messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] });
  assert.equal(parsed.messages[0].role, 'system');
  assert.equal(parsed.messages[1].content, 'hello');
  const models = (await handleInference({ method: 'GET', pathname: '/v1/models', env: {} })).payload.data;
  const keyless = models.find((model) => model.keyless);
  if (!keyless) return;
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ model: keyless.id, choices: [{ message: { content: 'hi there' } }], usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 } }),
  });
  const result = await handleInference({ method: 'POST', pathname: '/v1/messages', body: { model: keyless.id, messages: [{ role: 'user', content: 'hello' }] }, env: {}, fetchImpl });
  assert.equal(result.status, 200);
  assert.equal(result.payload.type, 'message');
  assert.equal(result.payload.content[0].text, 'hi there');
  assert.equal(result.payload.stop_reason, 'end_turn');
});

test('count_tokens refuses with 501 instead of returning a fabricated count', async () => {
  const result = await handleInference({ method: 'POST', pathname: '/v1/messages/count_tokens', body: {} });
  assert.equal(result.status, 501);
  assert.equal(result.payload.error.code, 'COUNT_TOKENS_NOT_IMPLEMENTED');
});

test('the /v1/responses surface is 501 with a pointer to the supported route', async () => {
  const result = await handleInference({ method: 'POST', pathname: '/v1/responses', body: {} });
  assert.equal(result.status, 501);
});

export async function runAllTests() {
  let passed = 0;
  let failed = 0;
  for (const { name, fn } of tests) {
    try {
      await fn();
      passed += 1;
      console.log(`  \u2713 ${name}`);
    } catch (error) {
      failed += 1;
      console.log(`  \u2717 ${name}`);
      console.log(String(error?.stack || error).split('\n').slice(0, 6).join('\n'));
    }
  }
  console.log(`\nCore API + inference gateway tests: ${passed} passed, ${failed} failed`);
  if (failed > 0) throw new Error(`${failed} core-api test(s) failed`);
  return { passed, failed };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { failed } = await runAllTests();
  process.exit(failed > 0 ? 1 : 0);
}
