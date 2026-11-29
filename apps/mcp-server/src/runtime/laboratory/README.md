# RADARMatrix Laboratory

A self-directing laboratory: RADARMatrix can work on its own repository inside
an isolated workspace, file and pick up work items against itself through a
shared ledger, and pass a mechanical + human gate before anything reaches
`main`.

Built in the order it was designed — **isolation first, task queue second,
approval gate last** — because each layer depends on the one before it.

## Components

| File | Role |
|---|---|
| `isolation.cjs` | Real `git worktree` on a `lab/` scratch branch. Refuses protected branches. Fails closed on drift. |
| `task-ledger.cjs` | Append-only, hash-chained JSONL ledger. Any agent can read it; tampering is detectable. |
| `approval-gate.cjs` | Mechanical checks (tests, typecheck, build) + human approval. Propose-only by default. |
| `index.cjs` | Orchestrator: propose → open lab → claim → work → commit → gate → record. |

## The loop

```
propose (ledger)
  → open lab (isolation: git worktree on lab/<item>)
  → claim + start (ledger)
  → [agent does its work in the lab worktree]
  → commit (isolation)
  → ready_for_review (ledger)
  → evaluate (gate: mechanical checks + human approval)
  → record outcome (ledger)
```

## Modes

- **`propose-only`** (default) — the gate runs the checks, records the result,
  and emits a proposal. It never merges and never pushes. RADARMatrix can
  propose changes to itself but cannot land them.
- **`apply`** — additionally requires a named human approver who is not the
  author. Even then the gate only marks the lab branch promotable; pushing
  remains an explicit caller step.

## Guarantees

1. **Never straight to main.** `main`, `master`, `staging`, `production`,
   `release`, `trunk` and `prod` are rejected by name before any git command
   runs. Lab branches must carry the `lab/` prefix.
2. **The primary checkout is untouched.** Work happens in a separate worktree
   under `.data/lab/` (gitignored).
3. **Fail closed.** A check that cannot run is a failure, not a skip. A
   drifted worktree throws `BRANCH_DRIFT`.
4. **No self-approval.** The gate refuses an approver equal to the author.
5. **Append-only history.** The ledger has no update or delete API; state
   moves forward by appending events, and the hash chain detects edits.

## Usage

```js
const { Laboratory } = require('./apps/mcp-server/src/runtime/laboratory/index.cjs');

const lab = new Laboratory({ repoRoot: process.cwd(), mode: 'propose-only' });

lab.proposeWork({ id: 'tidy-docs', title: 'Tidy the docs' });

const result = await lab.runWorkItem({
  itemId: 'tidy-docs',
  agent: 'radarmatrix',
  work: async (workspace) => {
    // edit files under workspace.worktreePath
  },
  message: 'lab: tidy the docs',
  approver: 'owner', // omit to leave the change unapproved
});
```

## Tests

`npm run test:laboratory` — 20 assertions against throwaway git repositories,
covering branch guards, real worktree creation, drift detection, hash-chain
tamper detection, illegal transitions, gate fail-closed behaviour, self-approval
refusal, and the full propose-only loop leaving `main` untouched.
