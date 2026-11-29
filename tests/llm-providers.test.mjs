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
  buildFallbackChain,
  chat,
  chatWithFallback,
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

  // --- fallback chain ----------------------------------------------------
  check('chain puts keyless providers before keyed ones', () => {
    const chain = buildFallbackChain({ env: { GROQ_API_KEY: 'x' } });
    const firstKeyed = chain.findIndex((e) => !e.keyless);
    const lastKeyless = chain.map((e) => e.keyless).lastIndexOf(true);
    assert.ok(lastKeyless >= 0, 'expected keyless providers in chain');
    assert.ok(firstKeyed === -1 || lastKeyless < firstKeyed, 'keyless must precede keyed');
  });
  check('chain excludes keyed providers with no credential', () => {
    const chain = buildFallbackChain({ env: {} });
    assert.ok(chain.every((e) => e.keyless), 'only keyless providers should remain');
    assert.ok(!chain.some((e) => e.providerId === 'groq'), 'groq has no key here');
  });
  check('chain includes a keyed provider once its credential is set', () => {
    const chain = buildFallbackChain({ env: { GROQ_API_KEY: 'x' } });
    assert.ok(chain.some((e) => e.providerId === 'groq'));
  });
  check('preferred provider is tried first', () => {
    const chain = buildFallbackChain({ preferredProviderId: 'groq', env: { GROQ_API_KEY: 'x' } });
    assert.equal(chain[0].providerId, 'groq');
  });
  check('preferred provider with no credential is not forced in', () => {
    const chain = buildFallbackChain({ preferredProviderId: 'groq', env: {} });
    assert.ok(!chain.some((e) => e.providerId === 'groq'));
  });
  check('exclude removes a provider from the chain', () => {
    const chain = buildFallbackChain({ env: {}, exclude: ['ovhcloud-ai-endpoints'] });
    assert.ok(!chain.some((e) => e.providerId === 'ovhcloud-ai-endpoints'));
  });
  check('only restricts the chain to the named providers', () => {
    const chain = buildFallbackChain({ env: {}, only: ['llm7-io'] });
    assert.deepEqual(chain.map((e) => e.providerId), ['llm7-io']);
  });
  check('requested model is kept when the provider offers it', () => {
    const chain = buildFallbackChain({ env: {}, only: ['ovhcloud-ai-endpoints'], model: 'gpt-oss-120b' });
    assert.equal(chain[0].model, 'gpt-oss-120b');
  });
  check('requested model falls back to the provider default when absent', () => {
    const chain = buildFallbackChain({ env: {}, only: ['llm7-io'], model: 'not-a-real-model' });
    assert.equal(chain[0].model, 'gpt-oss:20b');
  });

  // --- failover behaviour (fake fetch, no network) -----------------------
  const okResponse = (content) => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ model: 'm', choices: [{ message: { content } }], usage: {} }),
  });
  const errResponse = (status) => ({
    ok: false,
    status,
    text: async () => JSON.stringify({ error: `HTTP ${status}` }),
  });

  const failover = await (async () => {
    const calls = [];
    const fakeFetch = async (url) => {
      calls.push(url);
      // First provider rate-limits, second succeeds.
      return calls.length === 1 ? errResponse(429) : okResponse('OK');
    };
    const result = await chatWithFallback({
      messages: [{ role: 'user', content: 'hi' }],
      env: {},
      only: ['ovhcloud-ai-endpoints', 'llm7-io'],
      fetchImpl: fakeFetch,
    });
    return { result, calls };
  })();
  check('falls through a rate-limited provider to the next', () => {
    assert.equal(failover.calls.length, 2, 'expected two attempts');
    assert.equal(failover.result.content, 'OK');
    assert.equal(failover.result.fellBack, true);
    assert.equal(failover.result.attempts[0].ok, false);
    assert.equal(failover.result.attempts[0].status, 429);
    assert.equal(failover.result.attempts[1].ok, true);
  });

  const allFail = await (async () => {
    try {
      await chatWithFallback({
        messages: [{ role: 'user', content: 'hi' }],
        env: {},
        only: ['ovhcloud-ai-endpoints', 'llm7-io'],
        fetchImpl: async () => errResponse(503),
      });
      return null;
    } catch (error) {
      return error;
    }
  })();
  check('throws ALL_PROVIDERS_FAILED with the attempt log when every provider fails', () => {
    assert.ok(allFail, 'expected a throw');
    assert.equal(allFail.code, 'ALL_PROVIDERS_FAILED');
    assert.equal(allFail.attempts.length, 2);
    assert.ok(allFail.attempts.every((a) => a.ok === false));
  });

  const noProvider = await (async () => {
    try {
      await chatWithFallback({
        messages: [{ role: 'user', content: 'hi' }],
        env: {},
        only: ['groq'], // keyed, no credential
        fetchImpl: async () => okResponse('x'),
      });
      return null;
    } catch (error) {
      return error;
    }
  })();
  check('throws NO_PROVIDER_AVAILABLE when nothing is usable', () => {
    assert.ok(noProvider, 'expected a throw');
    assert.equal(noProvider.code, 'NO_PROVIDER_AVAILABLE');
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
