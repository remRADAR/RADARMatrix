/**
 * Matrix Console Inference Gateway — OpenAI/Anthropic-compatible routes.
 *
 * Contract: packages/contracts/index.d.ts (M4 SECTION).
 *
 * Route surface shape adopted from the OpenAI/Anthropic-compatible gateway
 * pattern (as popularized by freebuff2api-workers). NO third-party proxy
 * code, account pools, session machinery, or upstream detection-evasion
 * logic is imported: the source is AGPL-3.0 (license-incompatible) and its
 * account-rotation design is incompatible with this repository's
 * fail-closed credential law. Everything here runs on the EXISTING
 * credential-aware llm-catalog client (apps/mcp-server/src/runtime/
 * llm-providers.cjs) with the owner's own configured providers.
 *
 * Deliberate boundaries (v1, do not relax silently):
 *   - Non-streaming only. `stream: true` is refused with 400, not faked.
 *   - /v1/messages/count_tokens is 501 — an estimate would be a fabricated
 *     token count, and this repository does not fabricate.
 *   - A model with no configured credential is 503 naming the exact env var.
 */

'use strict';

const providers = require('../../mcp-server/src/runtime/llm-providers.cjs');

class InferenceError extends Error {
  constructor(code, message, status) {
    super(message);
    this.name = 'InferenceError';
    this.code = code;
    this.status = status;
  }
}

function listInferenceModels(env = process.env) {
  const data = [];
  for (const provider of providers.listProviders()) {
    for (const model of providers.listModels(provider.id)) {
      data.push({
        id: model.id,
        object: 'model',
        owned_by: provider.id,
        keyless: provider.keyless,
        configured: providers.isConfigured(provider.id, env),
      });
    }
  }
  return { object: 'list', data };
}

function requireTextContent(content, where) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') {
        parts.push(block.text);
        continue;
      }
      throw new InferenceError(
        'UNSUPPORTED_CONTENT_BLOCK',
        `${where} contains a content block of type "${block?.type ?? 'unknown'}"; only text blocks are supported in v1`,
        400,
      );
    }
    return parts.join('\n');
  }
  throw new InferenceError('BAD_REQUEST', `${where} must be a string or an array of text blocks`, 400);
}

/** OpenAI-style request → validated internal shape. */
function parseOpenAiRequest(body) {
  if (!body || typeof body !== 'object') {
    throw new InferenceError('BAD_REQUEST', 'a JSON request body is required', 400);
  }
  if (body.stream === true) {
    throw new InferenceError('STREAMING_NOT_SUPPORTED', 'streaming is not supported in v1; omit "stream"', 400);
  }
  if (typeof body.model !== 'string' || !body.model.trim()) {
    throw new InferenceError('BAD_REQUEST', 'model is required', 400);
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new InferenceError('BAD_REQUEST', 'messages must be a non-empty array', 400);
  }
  const messages = body.messages.map((message, index) => ({
    role: message?.role,
    content: requireTextContent(message?.content, `messages[${index}].content`),
  }));
  for (const message of messages) {
    if (!['system', 'user', 'assistant'].includes(message.role)) {
      throw new InferenceError('BAD_REQUEST', `unsupported message role: ${message.role}`, 400);
    }
  }
  return {
    model: body.model,
    messages,
    maxTokens: typeof body.max_tokens === 'number' && Number.isFinite(body.max_tokens) ? body.max_tokens : undefined,
    temperature: typeof body.temperature === 'number' && Number.isFinite(body.temperature) ? body.temperature : undefined,
  };
}

/** Anthropic Messages request → the same internal shape. */
function parseAnthropicRequest(body) {
  if (!body || typeof body !== 'object') {
    throw new InferenceError('BAD_REQUEST', 'a JSON request body is required', 400);
  }
  if (body.stream === true) {
    throw new InferenceError('STREAMING_NOT_SUPPORTED', 'streaming is not supported in v1; omit "stream"', 400);
  }
  if (typeof body.model !== 'string' || !body.model.trim()) {
    throw new InferenceError('BAD_REQUEST', 'model is required', 400);
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new InferenceError('BAD_REQUEST', 'messages must be a non-empty array', 400);
  }
  const messages = [];
  if (typeof body.system === 'string' && body.system.trim()) {
    messages.push({ role: 'system', content: body.system });
  }
  for (const [index, message] of body.messages.entries()) {
    messages.push({
      role: message?.role === 'assistant' ? 'assistant' : message?.role === 'user' ? 'user' : null,
      content: requireTextContent(message?.content, `messages[${index}].content`),
    });
    if (messages[messages.length - 1].role === null) {
      throw new InferenceError('BAD_REQUEST', `messages[${index}].role must be "user" or "assistant"`, 400);
    }
  }
  return {
    model: body.model,
    messages,
    maxTokens: typeof body.max_tokens === 'number' && Number.isFinite(body.max_tokens) ? body.max_tokens : undefined,
    temperature: typeof body.temperature === 'number' && Number.isFinite(body.temperature) ? body.temperature : undefined,
  };
}

async function runCompletion(parsed, { env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const found = providers.findModel(parsed.model);
  if (!found) {
    throw new InferenceError('MODEL_UNKNOWN', `no catalog provider offers model "${parsed.model}"`, 404);
  }
  if (!providers.isConfigured(found.providerId, env)) {
    const provider = providers.getProvider(found.providerId);
    throw new InferenceError(
      'CREDENTIAL_REQUIRED',
      `model "${parsed.model}" belongs to provider ${found.providerId}, which requires ${provider.credentialEnv}; the owner must supply it`,
      503,
    );
  }
  let result;
  try {
    result = await providers.chat({
      providerId: found.providerId,
      model: parsed.model,
      messages: parsed.messages,
      maxTokens: parsed.maxTokens,
      temperature: parsed.temperature,
      env,
      fetchImpl,
    });
  } catch (error) {
    if (error && error.code === 'PROVIDER_HTTP_ERROR') {
      throw new InferenceError('UPSTREAM_HTTP_ERROR', `provider ${found.providerId} returned HTTP ${error.status}`, 502);
    }
    if (error && error.code === 'CREDENTIAL_REQUIRED') {
      throw new InferenceError('CREDENTIAL_REQUIRED', error.message, 503);
    }
    throw error;
  }
  return {
    id: `chatcmpl-${Date.now().toString(36)}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: result.model,
    provider_id: result.providerId,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: result.content },
        finish_reason: 'stop',
      },
    ],
    usage: result.usage
      ? {
          prompt_tokens: result.usage.prompt_tokens ?? null,
          completion_tokens: result.usage.completion_tokens ?? null,
          total_tokens: result.usage.total_tokens ?? null,
        }
      : null,
  };
}

function toAnthropicResponse(completion) {
  return {
    id: completion.id,
    type: 'message',
    role: 'assistant',
    model: completion.model,
    provider_id: completion.provider_id,
    content: [{ type: 'text', text: completion.choices[0].message.content ?? '' }],
    stop_reason: 'end_turn',
    usage: {
      input_tokens: completion.usage?.prompt_tokens ?? null,
      output_tokens: completion.usage?.completion_tokens ?? null,
    },
  };
}

/**
 * Route an inference request. Returns { status, payload } or null when the
 * pathname is not an inference route.
 */
async function handleInference({ method, pathname, body, env = process.env, fetchImpl = globalThis.fetch }) {
  const send = (status, payload) => ({ status, payload });
  const openAiAliases = (suffix) => [`/v1/${suffix}`, `/${suffix}`];

  if (method === 'GET' && openAiAliases('models').includes(pathname)) {
    return send(200, listInferenceModels(env));
  }
  if (method === 'POST' && openAiAliases('chat/completions').includes(pathname)) {
    try {
      return send(200, await runCompletion(parseOpenAiRequest(body), { env, fetchImpl }));
    } catch (error) {
      if (error instanceof InferenceError) return send(error.status, { error: { code: error.code, message: error.message } });
      throw error;
    }
  }
  if (method === 'POST' && openAiAliases('responses').includes(pathname)) {
    return send(501, {
      error: {
        code: 'NOT_IMPLEMENTED',
        message: 'the /v1/responses surface is not implemented in v1; use /v1/chat/completions',
      },
    });
  }
  if (method === 'POST' && (pathname === '/v1/messages/count_tokens' || pathname === '/messages/count_tokens')) {
    return send(501, {
      error: {
        code: 'COUNT_TOKENS_NOT_IMPLEMENTED',
        message: 'token counting is not implemented; an estimate would be a fabricated count',
      },
    });
  }
  if (method === 'POST' && (pathname === '/v1/messages' || pathname === '/messages')) {
    try {
      const completion = await runCompletion(parseAnthropicRequest(body), { env, fetchImpl });
      return send(200, toAnthropicResponse(completion));
    } catch (error) {
      if (error instanceof InferenceError) return send(error.status, { error: { code: error.code, message: error.message } });
      throw error;
    }
  }
  return null;
}

module.exports = {
  InferenceError,
  handleInference,
  listInferenceModels,
  parseOpenAiRequest,
  parseAnthropicRequest,
  runCompletion,
};
