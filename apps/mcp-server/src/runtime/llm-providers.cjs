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

module.exports = {
  LLMProviderError,
  loadCatalog,
  listProviders,
  getProvider,
  resolveCredential,
  isConfigured,
  listModels,
  findModel,
  chat,
  CATALOG_PATH,
};
