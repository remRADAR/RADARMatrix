# M4 — Matrix IDE Core API Integration + Console Restructure

Status: **implemented + unit-tested (20-suite aggregate green)**. This branch
preps M4 acceptance (browsing + opening + editing a real repository file
end-to-end through the Core API) and restructures the Matrix Console around a
persistent chat space. It is a Rule 9 proposal: nothing here touches
production, merges anything, or widens a security contract.

---

## 1. What is new

### Matrix Console Core API (`apps/matrix-console/server.mjs`)

A zero-dependency Node server that serves the built console and exposes:

| Route | Purpose | Boundary |
|---|---|---|
| `GET /api/core/status` | Served root name + write-gate state | read-only |
| `GET /api/core/tree?path=` | Real directory listing | path-confined, denylist-enforced |
| `GET /api/core/file?path=` | Real file content + sha-256 revision | path-confined, 1 MiB cap |
| `PUT /api/core/file` | Atomic write (temp + rename), optimistic revision check | **owner-gated**: `RADARMATRIX_CORE_WRITE=1` |
| `GET /healthz` | Unauthenticated liveness | no data |
| `GET /v1/models`, `POST /v1/chat/completions`, `POST /v1/messages` | OpenAI/Anthropic-compatible inference | see §2 |
| `POST /v1/messages/count_tokens`, `POST /v1/responses` | Honest 501 | never fabricated |

Run it with `npm run build:matrix-console && npm run console:serve`.

Security law (enforced by tests, not prose):
- Every path is validated, resolved with `realpath`, and proven to stay inside
  the repository root — a symlink escaping the root is a 403.
- `.git`, `.env*`, `node_modules`, `.data`, `.vibe` are denied on every
  segment, for reads and writes, always.
- Writes are fail-closed without the explicit owner switch, atomic, and
  revision-checked (a stale `base_revision` is a 409 that changes nothing).
- Production mode without configured auth fails closed (503), matching the
  brand-studio runtime-mode law.

### Matrix IDE repository source

The IDE now has an explorer source toggle (virtual workspace ⇄ repository).
Repository mode browses and opens real files through the Core API, shows
`repository · <root> · writes gated/on` in the explorer label, and saves via
`PUT /api/core/file` with the exact denial message surfaced when writes are
owner-gated. The terminal stays bound to the virtual workspace — and says so.

### Console restructure (freebuff-style)

Adopted from [CodebuffAI/freebuff](https://github.com/CodebuffAI/freebuff)
(Apache-2.0; architecture pattern only — that repository does not contain the
web UI): a **persistent chat space docked beside the main view on every
screen**, collapsible, with a model picker fed by `GET /v1/models`. The RADAR
Chat screen remains as the full-height surface; dock and screen share one
conversation. Inference failures are shown as honest system messages
(`CORE_API_UNAVAILABLE`, provider denials verbatim) — the badge reads
MODEL OFFLINE unless a configured provider actually answers (LIVE PROVIDER).

---

## 2. Inference gateway — what was adopted and what was deliberately NOT

The route surface shape (`/v1/models`, `/v1/chat/completions`, `/v1/messages`,
`/healthz`) follows the OpenAI/Anthropic-compatible gateway pattern as seen in
`freebuff2api-wokers` (pingmike2 + jxjhheric forks). **No code from those
repositories is imported.** Reasons, on the record:

1. **License.** pingmike2/freebuff2api-wokers is AGPL-3.0. The jxjhheric fork
   carries an MIT LICENSE file over the same AGPL codebase — a relicense the
   upstream copyright holder did not authorize. Either way, copying its code
   into this MIT repository is off-limits.
2. **Mechanism.** Those workers proxy freebuff's models through rotated
   upstream account sessions, simulated ad/streak flows, and
   Cloudflare-detection evasion. That machinery is incompatible with this
   repository's fail-closed credential law and is not something RADARMatrix
   should carry.

Instead the gateway is a thin adapter over the EXISTING credential-aware
`llm-providers.cjs` client and the owner's own `packages/llm-catalog`
catalog: every catalog provider/model is served through `/v1/models` and
`/v1/chat/completions` (+ `/v1/messages` conversion), keyless providers work
with no credential, keyed providers fail closed with 503 naming the exact
environment variable, and failover stays inside the owner-configured catalog.

From [Praket7/freebuff-mcp](https://github.com/Praket7/freebuff-mcp) (MIT, so
adaptable): the honest-boundary conventions — tool-style availability
reporting (`/api/core/status` instead of guessing), "a backend may omit
settings it cannot report; unavailable is reported instead of an empty
success", and explicit read/write annotations on every route — are reflected
in the Core API and this document. A follow-up proposal (owner-gated, W5)
could add an MCP `radar.chat` tool mirroring these routes into the ChatGPT
tool registry; that file is a protected security surface and was not touched
here.

## 3. What is NOT real (unchanged law)

- Streaming is refused (400), not faked. `count_tokens` is 501 — an estimate
  would be a fabricated token count.
- No upstream freebuff session is used, borrowed, or imitated.
- Console writes need the owner's env switch; nothing auto-merges or pushes.
- The durable store, approvals, and audit remain future contracts (M7).

## 4. Verification

- `npm run test:core-api` — 18 assertions (traversal/symlink/denylist denial,
  write gate, atomicity, revision conflicts, bearer-gate wiring, OpenAI +
  Anthropic shapes, keyless end-to-end, upstream failure honesty).
- `npm test` — 20-suite aggregate, 0 failures.
- `npm run typecheck` (contracts) and `npx tsc --noEmit` (console) — clean.
- Loopback HTTP smoke: healthz, models, tree, traversal denial, unknown-model
  404, static + SPA deep-link serving.
