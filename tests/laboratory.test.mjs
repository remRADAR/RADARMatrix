/**
 * RADARMatrix Laboratory Tests
 *
 * Proves the laboratory is real, not a diagram:
 *   - isolation creates a genuine git worktree on a lab/ branch and refuses
 *     protected branches and non-lab names
 *   - a drifted worktree fails closed
 *   - the ledger is append-only, hash-chained, and detects tampering
 *   - illegal state transitions are refused
 *   - the gate fails closed on a failing check and refuses self-approval
 *   - propose-only mode never reports a change as applied
 *
 * Every test runs against a throwaway git repository created in a temp dir,
 * so the real RADARMatrix checkout is never touched.
 */

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const {
  LabWorkspace,
  LaboratoryError,
  assertScratchBranch,
  PROTECTED_BRANCHES,
} = require('../apps/mcp-server/src/runtime/laboratory/isolation.cjs');
const { TaskLedger, LedgerError } = require('../apps/mcp-server/src/runtime/laboratory/task-ledger.cjs');
const { ApprovalGate, GateError } = require('../apps/mcp-server/src/runtime/laboratory/approval-gate.cjs');
const { Laboratory } = require('../apps/mcp-server/src/runtime/laboratory/index.cjs');

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'radarmatrix-lab-'));
  const git = (...args) =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'lab@radarmatrix.local');
  git('config', 'user.name', 'Lab Test');
  fs.writeFileSync(path.join(dir, 'README.md'), '# fixture\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  return dir;
}

function cleanup(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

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
  const checkAsync = async (name, fn) => {
    try {
      await fn();
    } catch (error) {
      failed += 1;
      console.error(`  FAIL ${name}: ${error.message}`);
    }
  };

  // --- branch guard ------------------------------------------------------
  check('every protected branch name is rejected', () => {
    for (const branch of PROTECTED_BRANCHES) {
      assert.throws(() => assertScratchBranch(branch), (e) => e.code === 'PROTECTED_BRANCH');
    }
  });
  check('a non-lab branch name is rejected', () => {
    assert.throws(() => assertScratchBranch('feature/thing'), (e) => e.code === 'NOT_SCRATCH_BRANCH');
  });
  check('a lab/ branch is accepted', () => {
    assert.equal(assertScratchBranch('lab/item-1'), 'lab/item-1');
  });

  // --- isolation: real worktree -----------------------------------------
  const repo = makeRepo();
  try {
    const lab = new LabWorkspace({ repoRoot: repo, id: 'item-1' });
    await checkAsync('lab creates a real worktree on a lab/ branch', async () => {
      await lab.create();
      assert.ok(fs.existsSync(lab.worktreePath), 'worktree dir should exist');
      const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
        cwd: lab.worktreePath,
        encoding: 'utf8',
      }).trim();
      assert.equal(branch, 'lab/item-1');
    });

    check('the primary checkout is still on main', () => {
      const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
        cwd: repo,
        encoding: 'utf8',
      }).trim();
      assert.equal(branch, 'main');
    });

    check('a commit in the lab does not touch main', () => {
      fs.writeFileSync(path.join(lab.worktreePath, 'lab.txt'), 'lab work\n');
      const commit = lab.commitAll('lab: add file');
      assert.match(commit, /^[0-9a-f]{40}$/);
      const mainLog = execFileSync('git', ['log', '--oneline', 'main'], {
        cwd: repo,
        encoding: 'utf8',
      });
      assert.ok(!mainLog.includes('lab: add file'), 'main must not contain the lab commit');
    });

    check('a drifted worktree fails closed', () => {
      // main is checked out in the primary worktree, so drift onto a
      // different scratch branch to simulate the worktree being moved.
      execFileSync('git', ['checkout', '-q', '-b', 'lab/other'], { cwd: lab.worktreePath });
      assert.throws(() => lab.assertIsolated(), (e) => e.code === 'BRANCH_DRIFT');
      execFileSync('git', ['checkout', '-q', 'lab/item-1'], { cwd: lab.worktreePath });
    });

    await checkAsync('destroy removes the worktree', async () => {
      await lab.destroy();
      assert.ok(!fs.existsSync(lab.worktreePath), 'worktree should be gone');
    });
  } finally {
    cleanup(repo);
  }

  // --- ledger ------------------------------------------------------------
  const ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'radarmatrix-ledger-'));
  try {
    const ledgerPath = path.join(ledgerDir, 'ledger.jsonl');
    const ledger = new TaskLedger({ filePath: ledgerPath });

    check('propose files an item in proposed state', () => {
      ledger.propose({ id: 'item-a', title: 'Do a thing' });
      const item = ledger.getItem('item-a');
      assert.equal(item.state, 'proposed');
      assert.equal(item.title, 'Do a thing');
    });

    check('duplicate item ids are refused', () => {
      assert.throws(
        () => ledger.propose({ id: 'item-a', title: 'Again' }),
        (e) => e.code === 'DUPLICATE_ITEM',
      );
    });

    check('claim then start moves the item forward', () => {
      ledger.claim('item-a', { agent: 'radarmatrix' });
      ledger.start('item-a', { agent: 'radarmatrix' });
      assert.equal(ledger.getItem('item-a').state, 'in_progress');
    });

    check('an illegal transition is refused', () => {
      assert.throws(
        () => ledger.markMerged('item-a', { commit: 'deadbeef' }),
        (e) => e.code === 'ILLEGAL_TRANSITION',
      );
    });

    check('the hash chain verifies', () => {
      const result = ledger.verify();
      assert.equal(result.ok, true);
      assert.ok(result.length >= 3);
    });

    check('tampering with a record breaks the chain', () => {
      const lines = fs.readFileSync(ledgerPath, 'utf8').trim().split('\n');
      const record = JSON.parse(lines[1]);
      record.payload.title = 'TAMPERED';
      lines[1] = JSON.stringify(record);
      fs.writeFileSync(ledgerPath, `${lines.join('\n')}\n`);
      const result = ledger.verify();
      assert.equal(result.ok, false);
      assert.equal(result.at, 1);
    });

    check('pickable returns only proposed items', () => {
      const fresh = new TaskLedger({ filePath: path.join(ledgerDir, 'ledger2.jsonl') });
      fresh.propose({ id: 'item-b', title: 'B' });
      fresh.propose({ id: 'item-c', title: 'C' });
      fresh.claim('item-c', { agent: 'x' });
      const pickable = fresh.pickable().map((i) => i.id);
      assert.deepEqual(pickable, ['item-b']);
    });
  } finally {
    cleanup(ledgerDir);
  }

  // --- gate --------------------------------------------------------------
  const gateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'radarmatrix-gate-'));
  try {
    const passCheck = { name: 'ok', command: 'node', args: ['-e', 'process.exit(0)'], timeoutMs: 20000 };
    const failCheck = { name: 'bad', command: 'node', args: ['-e', 'process.exit(1)'], timeoutMs: 20000 };

    check('gate passes when every check passes', () => {
      const gate = new ApprovalGate({ worktreePath: gateDir, checks: [passCheck] });
      const result = gate.runMechanicalChecks();
      assert.equal(result.passed, true);
    });

    check('gate fails closed when a check fails', () => {
      const gate = new ApprovalGate({ worktreePath: gateDir, checks: [passCheck, failCheck] });
      const result = gate.runMechanicalChecks();
      assert.equal(result.passed, false);
      assert.equal(result.results.find((r) => r.name === 'bad').passed, false);
    });

    check('gate refuses self-approval', () => {
      const gate = new ApprovalGate({ worktreePath: gateDir, checks: [passCheck] });
      assert.throws(
        () => gate.approve({ approver: 'radarmatrix', author: 'radarmatrix' }),
        (e) => e.code === 'SELF_APPROVAL',
      );
    });

    check('propose-only mode never reports applied', () => {
      const gate = new ApprovalGate({ worktreePath: gateDir, checks: [passCheck], mode: 'propose-only' });
      gate.approve({ approver: 'owner', author: 'radarmatrix' });
      const proposal = gate.evaluate({ itemId: 'item-x', labBranch: 'lab/item-x', commit: 'abc' });
      assert.equal(proposal.promotable, true);
      assert.equal(proposal.applied, false);
      assert.equal(proposal.mode, 'propose-only');
    });

    check('a green build without human approval is not promotable', () => {
      const gate = new ApprovalGate({ worktreePath: gateDir, checks: [passCheck] });
      const proposal = gate.evaluate({ itemId: 'item-y', labBranch: 'lab/item-y', commit: 'abc' });
      assert.equal(proposal.mechanical.passed, true);
      assert.equal(proposal.promotable, false);
    });

    check('an invalid mode is refused', () => {
      assert.throws(
        () => new ApprovalGate({ worktreePath: gateDir, mode: 'yolo' }),
        (e) => e.code === 'INVALID_MODE',
      );
    });
  } finally {
    cleanup(gateDir);
  }

  // --- orchestrator end-to-end ------------------------------------------
  const orchRepo = makeRepo();
  try {
    await checkAsync('full loop: propose -> lab -> commit -> gate -> proposal', async () => {
      const lab = new Laboratory({
        repoRoot: orchRepo,
        mode: 'propose-only',
        checks: [{ name: 'ok', command: 'node', args: ['-e', 'process.exit(0)'], timeoutMs: 20000 }],
      });
      lab.proposeWork({ id: 'self-improve', title: 'Improve the thing' });
      const result = await lab.runWorkItem({
        itemId: 'self-improve',
        agent: 'radarmatrix',
        work: async (workspace) => {
          fs.writeFileSync(path.join(workspace.worktreePath, 'improvement.txt'), 'better\n');
        },
        message: 'lab: improve the thing',
        approver: 'owner',
      });
      assert.match(result.commit, /^[0-9a-f]{40}$/);
      assert.equal(result.proposal.applied, false);
      assert.equal(lab.ledger.getItem('self-improve').state, 'approved');

      const mainLog = execFileSync('git', ['log', '--oneline', 'main'], {
        cwd: orchRepo,
        encoding: 'utf8',
      });
      assert.ok(!mainLog.includes('improve the thing'), 'main must be untouched');
    });
  } finally {
    cleanup(orchRepo);
  }

  return { failed };
}
