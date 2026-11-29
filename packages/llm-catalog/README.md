# LLM Provider Catalog

Free-tier LLM providers wired into RADARMatrix, sourced from two upstream
repositories and normalised into one machine-readable catalog.

## Sources

| Source | What it provides | License |
| --- | --- | --- |
| [mnfst/awesome-free-llm-apis](https://github.com/mnfst/awesome-free-llm-apis) | `data.json` — 16 providers, 78 models, base URLs, rate limits, footnotes | No LICENSE file upstream; factual provider metadata vendored with attribution |
| [tashfeenahmed/freellmapi](https://github.com/tashfeenahmed/freellmapi) | `server/src/providers/index.ts` — `keyless: true` flags and OpenAI-compatible base URLs | MIT © 2026 Tashfeen Ahmed |

Upstream `data.json` was last updated **2026-11-15**; this catalog was generated
**2026-11-29**.

## Files

- `catalog.json` — the normalised catalog (providers, models, credential env
  vars, keyless flags, glossary, footnotes).
- `../../apps/mcp-server/src/runtime/llm-providers.cjs` — the runtime client.
- `../../tests/llm-providers.test.mjs` — the test suite.

## Credential model

**No API key is stored in this repository.** The runtime reads credentials from
the process environment at call time. A provider that needs a key and does not
find one fails closed with `CREDENTIAL_REQUIRED` naming the exact variable.

| Provider | Env var | Notes |
| --- | --- | --- |
| Aion Labs | `AION_API_KEY` | Card verification required (never charged) |
| Cohere | `COHERE_API_KEY` | Non-commercial use only |
| Google Gemini | `GEMINI_API_KEY` | Free-tier prompts may train Google products |
| Z AI (Zhipu) | `ZAI_API_KEY` | No card |
| AxForge | `AXFORGE_API_KEY` | 3M tokens / 30 days |
| Cloudflare Workers AI | `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` | 10K Neurons/day |
| Gonka Broker | `GONKA_API_KEY` | Phone verification |
| Groq | `GROQ_API_KEY` | No card |
| Kilo Code | `KILO_API_KEY` | **Keyless free pool also works** |
| LLM7.io | `LLM7_API_KEY` | **`turbo` models answer with no key** |
| ModelScope | `MODELSCOPE_API_KEY` | Alibaba Cloud + real-name verification |
| NVIDIA NIM | `NVIDIA_API_KEY` | Developer Program membership |
| OpenRouter | `OPENROUTER_API_KEY` | 17 `:free` models |
| OVHcloud AI Endpoints | `OVH_API_KEY` | **Anonymous tier needs no key** |
| Runcrate | `RUNCRATE_API_KEY` | GitHub sign-in for no-card usage |
| SiliconFlow | `SILICONFLOW_API_KEY` | Real-name verification |

## Keyless providers (usable immediately, no owner credential)

| Provider | Base URL | Limit |
| --- | --- | --- |
| Kilo Code | `https://api.kilo.ai/api/gateway/v1` | 200 req/hr per IP |
| OVHcloud AI Endpoints | `https://oai.endpoints.kepler.ai.cloud.ovh.net/v1` | 2 req/min per IP per model |
| LLM7.io | `https://api.llm7.io/v1` | Undocumented; may end without notice |

## Usage

```js
const { listProviders, chat, isConfigured } = require('./apps/mcp-server/src/runtime/llm-providers.cjs');

listProviders();                 // 16 providers with keyless/credential metadata
isConfigured('groq');            // false unless GROQ_API_KEY is set

// Keyless — works with no credential
await chat({
  providerId: 'ovhcloud-ai-endpoints',
  model: 'Meta-Llama-3_3-70B-Instruct',
  messages: [{ role: 'user', content: 'Hello' }],
});
```

## Regenerating

`catalog.json` is generated from the upstream `data.json`. To refresh, re-fetch
`https://raw.githubusercontent.com/mnfst/awesome-free-llm-apis/main/data.json`
and re-run the generator, then run `npm test`.
