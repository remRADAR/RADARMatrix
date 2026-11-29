/**
 * RADARMatrix LLM Provider Registry
 *
 * Wires the free-LLM provider catalog (packages/llm-catalog/catalog.json) into
 * the runtime as a credential-aware, OpenAI-compatible client.
 *
 * Sources of the catalog:
 *   - https://github.com/mnfst/awesome-free-llm-apis  (data.json)
 *   - https://github.com/tashfeenahmed/freellmapi     (server/src/providers/index.ts)
 *
 * Design rules (deliberate, do not relax):
 *   1. NO API KEY IS EVER STORED IN THIS REPOSITORY. Credentials are read from
 *      the process environment at call time. A provider that needs a key and
 *      does not find one fails closed with CREDENTIAL_REQUIRED naming the exact
 *      environment variable the owner must supply.
 *   2. Keyless providers (Kilo, OVHcloud, LLM7) are usable with no credential.
 *      They are marked `keyless: true` in the catalog and the client omits the
 *      Authorization header for them.
 *   3. This module performs no network I/O at import time. `chat()` is the only
 *      function that talks to a provider, and it is opt-in.
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const CATALOG_PATH = path.resolve(
  __dirname,
  '../../../../packages/llm-catalog/catalog.json',
);

let cachedCatalog = null;

function loadCatalog() {
  if (cachedCatalog) return cachedCatalog;
  const raw = fs.readFileSync(CATALOG_PATH, 'utf8');
  const parsed = JSON.parse(raw);
  if (!parsed || !Array.isArray(parsed.providers)) {
    throw new Error('LLM catalog is malformed: missing providers array');
  }
  cachedCatalog = parsed;
  return cachedCatalog;
}

class LLMProviderError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'LLMProviderError';
    this.code = code;
    Object.assign(this, details);
  }
}

function listProviders() {
  return loadCatalog().providers.map((p) => ({
    id: p.id,
    name: p.name,
    category: p.category,
    baseUrl: p.baseUrl,
    keyless: Boolean(p.keyless),
    credentialEnv: p.credentialEnv || null,
    modelCount: Array.isArray(p.models) ? p.models.length : 0,
  }));
}

function getProvider(id) {
  const provider = loadCatalog().providers.find((p) => p.id === id);
  if (!provider) {
    throw new LLMProviderError('UNKNOWN_PROVIDER', `Unknown LLM provider: ${id}`, { providerId: id });
  }
  return provider;
}

/**
 * Resolve the credential for a provider from the environment.
 * Returns { key: null, keyless: true } for keyless providers.
 * Throws CREDENTIAL_REQUIRED when a key is needed but absent.
 */
function resolveCredential(id, env = process.env) {
  const provider = getProvider(id);
  if (provider.keyless) {
    return { key: null, keyless: true, envVar: null };
  }
  const envVar = provider.credentialEnv;
  if (!envVar) {
    throw new LLMProviderError(
      'CREDENTIAL_UNSPECIFIED',
      `Provider ${id} has no credentialEnv mapping; cannot resolve a key.`,
      { providerId: id },
    );
  }
  const value = env[envVar];
  if (!value || !String(value).trim()) {
    throw new LLMProviderError(
      'CREDENTIAL_REQUIRED',
      `Provider ${id} requires ${envVar}, which is not set. The owner must supply it.`,
      { providerId: id, envVar },
    );
  }
  return { key: String(value).trim(), keyless: false, envVar };
}

function isConfigured(id, env = process.env) {
  try {
    resolveCredential(id, env);
    return true;
  } catch (error) {
    if (error && error.code === 'CREDENTIAL_REQUIRED') return false;
    throw error;
  }
}

function listModels(id) {
  const provider = getProvider(id);
  return (provider.models || []).map((m) => ({ ...m }));
}

function findModel(modelId) {
  for (const provider of loadCatalog().providers) {
    const hit = (provider.models || []).find((m) => m.id === modelId);
    if (hit) return { providerId: provider.id, providerName: provider.name, model: { ...hit } };
  }
  return null;
}

/**
 * Send a chat completion to a provider's OpenAI-compatible endpoint.
 *
 * @param {object} opts
 * @param {string} opts.providerId  catalog provider id
 * @param {string} opts.model       model id from that provider
 * @param {Array}  opts.messages    OpenAI-style messages
 * @param {number} [opts.maxTokens]
 * @param {number} [opts.temperature]
 * @param {object} [opts.env]       environment override (tests)
 * @param {Function} [opts.fetchImpl]
 */
async function chat(opts) {
  const {
    providerId,
    model,
    messages,
    maxTokens = 256,
    temperature,
    env = process.env,
    fetchImpl = globalThis.fetch,
  } = opts || {};

  if (!providerId) throw new LLMProviderError('BAD_REQUEST', 'providerId is required');
  if (!model) throw new LLMProviderError('BAD_REQUEST', 'model is required');
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new LLMProviderError('BAD_REQUEST', 'messages must be a non-empty array');
  }
  if (typeof fetchImpl !== 'function') {
    throw new LLMProviderError('NO_FETCH', 'No fetch implementation available');
  }

  const provider = getProvider(providerId);
  const credential = resolveCredential(providerId, env);

  const url = `${String(provider.baseUrl).replace(/\/$/, '')}/chat/completions`;
  const headers = { 'content-type': 'application/json' };
  if (!credential.keyless) headers.authorization = `Bearer ${credential.key}`;

  const body = { model, messages, max_tokens: maxTokens };
  if (typeof temperature === 'number') body.temperature = temperature;

  const response = await fetchImpl(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });

  const text = await response.text();
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = { raw: text };
  }

  if (!response.ok) {
    throw new LLMProviderError(
      'PROVIDER_HTTP_ERROR',
      `Provider ${providerId} returned HTTP ${response.status}`,
      { providerId, status: response.status, payload },
    );
  }

  const content = payload?.choices?.[0]?.message?.content ?? null;
  return {
    providerId,
    model: payload?.model || model,
    content,
    usage: payload?.usage || null,
    keyless: credential.keyless,
  };
}

/**
 * Pick a model id for a provider.
 *
 * If the caller asked for a specific model and this provider offers it, use
 * it. Otherwise fall back to the provider's first catalog model, so a
 * provider can still serve the request during failover.
 */
function pickModel(provider, requestedModel) {
  const models = provider.models || [];
  if (requestedModel && models.some((m) => m.id === requestedModel)) {
    return requestedModel;
  }
  return models.length > 0 ? models[0].id : null;
}

/**
 * Build the ordered failover chain.
 *
 * Order (deliberate):
 *   1. `preferredProviderId`, if given and usable — the caller's first choice.
 *   2. Keyless providers — no credential, so they can always be attempted.
 *   3. Keyed providers whose credential is present in the environment.
 *
 * Keyed providers with no credential are EXCLUDED rather than attempted and
 * failed: there is no point spending a round trip to learn what the
 * environment already tells us.
 *
 * @param {object} [opts]
 * @param {string} [opts.preferredProviderId]
 * @param {string} [opts.model]        requested model id (may not exist everywhere)
 * @param {object} [opts.env]
 * @param {string[]} [opts.only]       restrict to these provider ids
 * @param {string[]} [opts.exclude]    drop these provider ids
 * @returns {Array<{providerId:string,name:string,model:string,keyless:boolean}>}
 */
function buildFallbackChain(opts = {}) {
  const {
    preferredProviderId,
    model,
    env = process.env,
    only = null,
    exclude = [],
  } = opts;

  const onlySet = only ? new Set(only) : null;
  const excludeSet = new Set(exclude);
  const providers = loadCatalog().providers;

  const usable = (p) => {
    if (onlySet && !onlySet.has(p.id)) return false;
    if (excludeSet.has(p.id)) return false;
    if (p.keyless) return true;
    return isConfigured(p.id, env);
  };

  const toEntry = (p) => ({
    providerId: p.id,
    name: p.name,
    model: pickModel(p, model),
    keyless: Boolean(p.keyless),
  });

  const chain = [];
  const seen = new Set();
  const push = (p) => {
    if (!p || seen.has(p.id) || !usable(p)) return;
    const entry = toEntry(p);
    if (!entry.model) return; // provider has no models to call
    seen.add(p.id);
    chain.push(entry);
  };

  if (preferredProviderId) {
    push(providers.find((p) => p.id === preferredProviderId));
  }
  for (const p of providers) if (p.keyless) push(p);
  for (const p of providers) if (!p.keyless) push(p);

  return chain;
}

/**
 * Send a chat completion, failing over across providers.
 *
 * Tries each provider in `buildFallbackChain` order and returns the first
 * success. A provider that errors — rate limit (HTTP 429), auth failure,
 * network error, malformed response — is recorded and the next provider is
 * tried. Only when EVERY candidate fails does this throw, and the thrown
 * error carries the full attempt log so the caller can see what happened.
 *
 * @param {object} opts  same as chat(), plus:
 * @param {string} [opts.preferredProviderId]
 * @param {string[]} [opts.only]
 * @param {string[]} [opts.exclude]
 * @param {Function} [opts.onAttempt]  called with (entry, error|null) per try
 */
async function chatWithFallback(opts = {}) {
  const {
    messages,
    maxTokens = 256,
    temperature,
    env = process.env,
    fetchImpl = globalThis.fetch,
    preferredProviderId,
    only = null,
    exclude = [],
    onAttempt,
  } = opts;

  if (!Array.isArray(messages) || messages.length === 0) {
    throw new LLMProviderError('BAD_REQUEST', 'messages must be a non-empty array');
  }

  const chain = buildFallbackChain({
    preferredProviderId,
    model: opts.model,
    env,
    only,
    exclude,
  });

  if (chain.length === 0) {
    throw new LLMProviderError(
      'NO_PROVIDER_AVAILABLE',
      'No usable LLM provider: none are keyless and no keyed provider has a credential configured.',
      { attempts: [] },
    );
  }

  const attempts = [];

  for (const entry of chain) {
    try {
      const result = await chat({
        providerId: entry.providerId,
        model: entry.model,
        messages,
        maxTokens,
        temperature,
        env,
        fetchImpl,
      });
      attempts.push({ providerId: entry.providerId, model: entry.model, ok: true });
      if (typeof onAttempt === 'function') onAttempt(entry, null);
      return { ...result, attempts, fellBack: attempts.length > 1 };
    } catch (error) {
      const record = {
        providerId: entry.providerId,
        model: entry.model,
        ok: false,
        code: error?.code || 'UNKNOWN',
        status: error?.status ?? null,
        message: error?.message || String(error),
      };
      attempts.push(record);
      if (typeof onAttempt === 'function') onAttempt(entry, error);
      // Fall through to the next provider. Every failure mode is retryable
      // elsewhere: rate limits are per-provider, credentials are per-provider,
      // and a network fault at one host says nothing about the next.
    }
  }

  throw new LLMProviderError(
    'ALL_PROVIDERS_FAILED',
    `All ${attempts.length} provider(s) in the fallback chain failed.`,
    { attempts },
  );
}

module.exports = {
  LLMProviderError,
  loadCatalog,
  listProviders,
  getProvider,
  resolveCredential,
  isConfigured,
  listModels,
  findModel,
  pickModel,
  buildFallbackChain,
  chat,
  chatWithFallback,
  CATALOG_PATH,
};
