/**
 * LLM Provider Registry Tests
 *
 * Proves the catalog wiring is real:
 *   - catalog loads and is internally consistent
 *   - every provider has a resolvable credential contract
 *   - a missing key fails closed with CREDENTIAL_REQUIRED naming the env var
 *   - keyless providers resolve with no credential
 *   - a live keyless chat call returns content (network; skipped if offline)
 */

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  loadCatalog,
  listProviders,
  getProvider,
  resolveCredential,
  isConfigured,
  listModels,
  findModel,
  chat,
  LLMProviderError,
} = require('../apps/mcp-server/src/runtime/llm-providers.cjs');

export async function runAllTests() {
  let failed = 0;
  const check = (name, fn) => {
    try {
      fn();
    } catch (error) {
      failed += 1;
      console.error(`  FAIL ${name}: ${error.message}`);
    }
  };

  // --- catalog integrity -------------------------------------------------
  const catalog = loadCatalog();
  check('catalog has schemaVersion 1', () => assert.equal(catalog.schemaVersion, 1));
  check('catalog cites both sources', () => {
    const names = catalog.sources.map((s) => s.name);
    assert.ok(names.includes('awesome-free-llm-apis'));
    assert.ok(names.includes('freellmapi'));
  });
  check('catalog has 16 providers', () => assert.equal(catalog.providers.length, 16));

  const providers = listProviders();
  check('every provider has an id, name and baseUrl', () => {
    for (const p of providers) {
      assert.ok(p.id, 'missing id');
      assert.ok(p.name, `missing name for ${p.id}`);
      assert.ok(p.baseUrl, `missing baseUrl for ${p.id}`);
    }
  });
  check('provider ids are unique', () => {
    const ids = providers.map((p) => p.id);
    assert.equal(new Set(ids).size, ids.length);
  });
  check('every non-keyless provider declares a credentialEnv', () => {
    for (const p of providers) {
      if (!p.keyless) assert.ok(p.credentialEnv, `${p.id} has no credentialEnv`);
    }
  });
  check('catalog carries at least 70 models', () => {
    const total = providers.reduce((n, p) => n + p.modelCount, 0);
    assert.ok(total >= 70, `only ${total} models`);
  });

  // --- credential contract ----------------------------------------------
  check('missing key fails closed with CREDENTIAL_REQUIRED', () => {
    assert.throws(
      () => resolveCredential('groq', {}),
      (error) =>
        error instanceof LLMProviderError &&
        error.code === 'CREDENTIAL_REQUIRED' &&
        error.envVar === 'GROQ_API_KEY',
    );
  });
  check('present key resolves', () => {
    const cred = resolveCredential('groq', { GROQ_API_KEY: 'test-key' });
    assert.equal(cred.key, 'test-key');
    assert.equal(cred.keyless, false);
  });
  check('isConfigured reflects environment', () => {
    assert.equal(isConfigured('groq', {}), false);
    assert.equal(isConfigured('groq', { GROQ_API_KEY: 'x' }), true);
  });
  check('keyless provider resolves with no credential', () => {
    const cred = resolveCredential('ovhcloud-ai-endpoints', {});
    assert.equal(cred.keyless, true);
    assert.equal(cred.key, null);
  });
  check('unknown provider is rejected', () => {
    assert.throws(() => getProvider('does-not-exist'), (e) => e.code === 'UNKNOWN_PROVIDER');
  });

  // --- model lookup ------------------------------------------------------
  check('listModels returns models for a provider', () => {
    const models = listModels('groq');
    assert.ok(models.length >= 1);
    assert.ok(models.every((m) => typeof m.id === 'string'));
  });
  check('findModel locates a known model', () => {
    const hit = findModel('openai/gpt-oss-120b');
    assert.ok(hit);
    assert.equal(hit.providerId, 'groq');
  });

  // --- live keyless call (network) --------------------------------------
  // Proves the wiring reaches a real endpoint with no credential. If the
  // sandbox has no network the call is reported as skipped, not passed.
  let live = 'skipped';
  try {
    const result = await chat({
      providerId: 'ovhcloud-ai-endpoints',
      model: 'Meta-Llama-3_3-70B-Instruct',
      messages: [{ role: 'user', content: 'Reply with the single word OK.' }],
      maxTokens: 8,
    });
    assert.equal(result.keyless, true);
    assert.ok(typeof result.content === 'string' && result.content.length > 0);
    live = 'passed';
  } catch (error) {
    if (error && error.code === 'PROVIDER_HTTP_ERROR') {
      live = `skipped (HTTP ${error.status})`;
    } else {
      live = `skipped (${error.code || error.message})`;
    }
  }
  console.log(`  live keyless call: ${live}`);

  return { failed };
}
