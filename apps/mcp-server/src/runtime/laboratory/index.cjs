/**
 * RADARMatrix Laboratory — Orchestrator
 *
 * Ties the three components together in the order they were designed:
 * isolation first, task queue second, approval gate last.
 *
 * A single `runWorkItem` call is the whole loop:
 *
 *   propose (ledger)  ->  open lab (isolation)  ->  claim + start (ledger)
 *     ->  [the agent does its work in the lab worktree]
 *     ->  commit (isolation)  ->  ready_for_review (ledger)
 *     ->  evaluate (gate)  ->  record outcome (ledger)
 *
 * The orchestrator never pushes and never merges into a protected branch.
 * In propose-only mode it stops at a recorded proposal. That is the point:
 * RADARMatrix can work on its own repository without being able to land
 * anything on main by itself.
 */

'use strict';

const path = require('node:path');
const { LabWorkspace, LaboratoryError } = require('./isolation.cjs');
const { TaskLedger, LedgerError } = require('./task-ledger.cjs');
const { ApprovalGate, GateError } = require('./approval-gate.cjs');

class Laboratory {
  constructor({ repoRoot, labRoot, ledgerPath, mode = 'propose-only', checks, proposalDir }) {
    this.repoRoot = path.resolve(repoRoot);
    this.labRoot = labRoot
      ? path.resolve(labRoot)
      : path.join(this.repoRoot, '.data', 'lab');
    this.ledger = new TaskLedger({
      filePath: ledgerPath || path.join(this.repoRoot, '.data', 'lab', 'ledger.jsonl'),
    });
    this.mode = mode;
    this.checks = checks;
    this.proposalDir = proposalDir;
  }

  /** File a work item against the repository. */
  proposeWork(input) {
    return this.ledger.propose(input);
  }

  /** What an agent can pick up right now. */
  availableWork() {
    return this.ledger.pickable();
  }

  /**
   * Open an isolated lab for a work item and mark it claimed + in progress.
   * Returns the LabWorkspace the caller should do its work in.
   */
  async openLab({ itemId, agent, baseRef = 'HEAD' }) {
    const item = this.ledger.getItem(itemId);
    if (!item) throw new LedgerError('UNKNOWN_ITEM', `No work item "${itemId}"`);
    if (item.state !== 'proposed') {
      throw new LedgerError(
        'ITEM_NOT_PICKABLE',
        `Work item "${itemId}" is ${item.state}, not proposed`,
      );
    }
    const lab = new LabWorkspace({
      repoRoot: this.repoRoot,
      labRoot: this.labRoot,
      id: itemId,
    });
    await lab.create({ baseRef });
    this.ledger.claim(itemId, { agent });
    this.ledger.start(itemId, { agent });
    return lab;
  }

  /**
   * Close out a lab: commit whatever the agent produced, move the item to
   * ready_for_review, then run the gate.
   */
  async submitLab({ lab, itemId, message, author = 'radarmatrix', approver = null }) {
    const commit = lab.commitAll(message);
    this.ledger.readyForReview(itemId, { labBranch: lab.branch, commit });

    const gate = new ApprovalGate({
      worktreePath: lab.worktreePath,
      mode: this.mode,
      checks: this.checks,
      proposalDir: this.proposalDir,
    });
    if (approver) gate.approve({ approver, author });

    const proposal = gate.evaluate({
      itemId,
      labBranch: lab.branch,
      commit,
      author,
    });

    if (proposal.promotable) {
      this.ledger.approve(itemId, {
        approver: proposal.humanApproval.approver,
        note: 'Mechanical checks passed and human approval recorded.',
      });
    } else if (!proposal.mechanical.passed) {
      this.ledger.block(itemId, {
        reason: `Mechanical checks failed: ${proposal.mechanical.results
          .filter((r) => !r.passed)
          .map((r) => r.name)
          .join(', ')}`,
      });
    }

    return { commit, proposal };
  }

  /** Full loop for a caller that supplies the work function. */
  async runWorkItem({ itemId, agent, work, message, author = 'radarmatrix', approver = null }) {
    const lab = await this.openLab({ itemId, agent });
    try {
      if (typeof work === 'function') await work(lab);
      return await this.submitLab({ lab, itemId, message, author, approver });
    } finally {
      // The lab worktree is always torn down; the branch is kept so the
      // proposal's commit stays inspectable.
      await lab.destroy({ keepBranch: true });
    }
  }
}

module.exports = {
  Laboratory,
  LabWorkspace,
  TaskLedger,
  ApprovalGate,
  LaboratoryError,
  LedgerError,
  GateError,
};
