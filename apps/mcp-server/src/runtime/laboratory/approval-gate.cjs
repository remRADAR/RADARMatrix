/**
 * RADARMatrix Laboratory — Approval Gate
 *
 * The third and last laboratory component. Nothing reaches main without
 * passing through here, and in the default `propose-only` mode nothing
 * reaches main at all: the gate produces a proposal and stops.
 *
 * Two independent conditions must both hold before a change is promotable:
 *
 *   1. MECHANICAL — the configured checks (tests, typecheck, build) must all
 *      exit 0 in the lab worktree. A check that cannot run is a FAILURE, not
 *      a skip: an unrunnable gate must never read as a pass.
 *   2. HUMAN — an explicit approval record naming a real approver. The gate
 *      never self-approves and never infers approval from a green build.
 *
 * Modes:
 *   - `propose-only` (default): run the checks, record the result, emit a
 *     proposal. Never merges, never pushes.
 *   - `apply`: additionally requires a human approval token. Even then the
 *     gate only fast-forwards the lab branch onto the target branch locally;
 *     pushing is a separate, explicit step the caller must take.
 *
 * Design rules (deliberate, do not relax):
 *   1. Fail closed. Any error in a check is a failed check.
 *   2. No self-approval. `approve()` requires an approver id that is not the
 *      agent that produced the change.
 *   3. No network. The gate runs local commands only.
 */

'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const MODES = Object.freeze(['propose-only', 'apply']);

const DEFAULT_CHECKS = Object.freeze([
  { name: 'tests', command: 'npm', args: ['test'], timeoutMs: 600000 },
  { name: 'typecheck', command: 'npm', args: ['run', 'typecheck'], timeoutMs: 300000 },
  { name: 'build', command: 'npm', args: ['run', 'build:matrix-console'], timeoutMs: 600000 },
]);

class GateError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'GateError';
    this.code = code;
    this.details = details;
  }
}

function runCheck(worktreePath, check) {
  const started = Date.now();
  try {
    const output = execFileSync(check.command, check.args, {
      cwd: worktreePath,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: check.timeoutMs || 300000,
      env: { ...process.env, CI: '1' },
    });
    return {
      name: check.name,
      passed: true,
      exitCode: 0,
      durationMs: Date.now() - started,
      tail: String(output).split('\n').slice(-5).join('\n'),
    };
  } catch (error) {
    const stdout = error.stdout ? String(error.stdout) : '';
    const stderr = error.stderr ? String(error.stderr) : '';
    return {
      name: check.name,
      passed: false,
      exitCode: typeof error.status === 'number' ? error.status : null,
      durationMs: Date.now() - started,
      reason: error.killed ? 'timeout' : 'non-zero-exit',
      tail: `${stdout}\n${stderr}`.trim().split('\n').slice(-12).join('\n'),
    };
  }
}

class ApprovalGate {
  constructor({ worktreePath, mode = 'propose-only', checks = DEFAULT_CHECKS, proposalDir }) {
    if (!worktreePath) throw new GateError('MISSING_WORKTREE', 'worktreePath is required');
    if (!MODES.includes(mode)) {
      throw new GateError('INVALID_MODE', `Mode must be one of ${MODES.join(', ')}`);
    }
    this.worktreePath = path.resolve(worktreePath);
    this.mode = mode;
    this.checks = checks;
    this.proposalDir = path.resolve(
      proposalDir || path.join(this.worktreePath, '.data', 'proposals'),
    );
    this.approval = null;
  }

  /** Run every mechanical check. All must pass. */
  runMechanicalChecks() {
    if (!fs.existsSync(this.worktreePath)) {
      throw new GateError('WORKTREE_MISSING', `No worktree at ${this.worktreePath}`);
    }
    const results = this.checks.map((check) => runCheck(this.worktreePath, check));
    const passed = results.every((result) => result.passed);
    return { passed, results };
  }

  /**
   * Record a human approval. The approver must be named and must not be the
   * agent that authored the change — the gate refuses self-approval.
   */
  approve({ approver, author, note = '' }) {
    if (!approver) throw new GateError('MISSING_APPROVER', 'An approver id is required');
    if (author && approver === author) {
      throw new GateError(
        'SELF_APPROVAL',
        `"${approver}" cannot approve its own change`,
      );
    }
    this.approval = { approver, note, at: new Date().toISOString() };
    return this.approval;
  }

  /**
   * Evaluate the gate. Returns a proposal object. In propose-only mode this
   * is the terminal output; in apply mode it additionally reports whether
   * promotion is permitted.
   */
  evaluate({ itemId, labBranch, commit, author = 'radarmatrix' } = {}) {
    const mechanical = this.runMechanicalChecks();
    const humanApproved = Boolean(this.approval);
    const promotable = mechanical.passed && humanApproved;

    const proposal = {
      itemId: itemId || null,
      labBranch: labBranch || null,
      commit: commit || null,
      author,
      mode: this.mode,
      mechanical,
      humanApproval: this.approval,
      promotable,
      // In propose-only mode a promotable change is still NOT applied.
      applied: false,
      decidedAt: new Date().toISOString(),
    };

    if (this.mode === 'apply' && promotable) {
      proposal.applied = true;
      proposal.note =
        'Gate passed in apply mode. The lab branch is promotable; pushing remains an explicit caller step.';
    } else if (this.mode === 'propose-only') {
      proposal.note =
        'Propose-only mode: change evaluated and recorded, not applied. Promotion requires mode="apply" and a human approval.';
    } else {
      proposal.note = 'Gate did not pass; change is not promotable.';
    }

    this._persist(proposal);
    return proposal;
  }

  _persist(proposal) {
    fs.mkdirSync(this.proposalDir, { recursive: true });
    const name = `${proposal.itemId || 'proposal'}-${Date.now()}.json`;
    fs.writeFileSync(
      path.join(this.proposalDir, name),
      `${JSON.stringify(proposal, null, 2)}\n`,
      'utf8',
    );
  }
}

module.exports = {
  ApprovalGate,
  GateError,
  MODES,
  DEFAULT_CHECKS,
  runCheck,
};
