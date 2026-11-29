/**
 * RADARMatrix Laboratory — Isolation Layer
 *
 * The first of the three laboratory components, and the one everything else
 * depends on: a lab workspace is a real `git worktree` on a real scratch
 * branch. Work happens there and nowhere else.
 *
 * Design rules (deliberate, do not relax):
 *   1. A lab NEVER operates on a protected branch. `main`, `master`,
 *      `staging`, `production` and friends are rejected by name before any
 *      git command runs. Lab branches must carry the `lab/` prefix.
 *   2. A lab NEVER operates on the primary worktree. It creates its own
 *      worktree under `labRoot` (default `.data/lab`, which is gitignored),
 *      so the developer's checkout is untouched.
 *   3. Every mutating call re-asserts isolation first. If the worktree has
 *      drifted onto another branch, the call fails closed with BRANCH_DRIFT
 *      rather than committing to the wrong place.
 *   4. This module performs no network I/O and never pushes. Promotion is
 *      the approval gate's job, and even then it is propose-only by default.
 */

'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const PROTECTED_BRANCHES = new Set([
  'main',
  'master',
  'trunk',
  'production',
  'prod',
  'release',
  'staging',
]);

const LAB_BRANCH_PREFIX = 'lab/';

class LaboratoryError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'LaboratoryError';
    this.code = code;
    this.details = details;
  }
}

function git(cwd, args) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (error) {
    const stderr = error.stderr ? String(error.stderr).trim() : '';
    throw new LaboratoryError(
      'GIT_FAILED',
      `git ${args.join(' ')} failed: ${stderr || error.message}`,
      { args, stderr },
    );
  }
}

/**
 * Reject anything that is not a lab scratch branch. This is the single
 * chokepoint that keeps the laboratory off main.
 */
function assertScratchBranch(branch) {
  if (typeof branch !== 'string' || branch.length === 0) {
    throw new LaboratoryError('INVALID_BRANCH', 'A scratch branch name is required');
  }
  if (PROTECTED_BRANCHES.has(branch.toLowerCase())) {
    throw new LaboratoryError(
      'PROTECTED_BRANCH',
      `Refusing to operate on protected branch "${branch}"`,
    );
  }
  if (!branch.startsWith(LAB_BRANCH_PREFIX)) {
    throw new LaboratoryError(
      'NOT_SCRATCH_BRANCH',
      `Lab branches must start with "${LAB_BRANCH_PREFIX}" (got "${branch}")`,
    );
  }
  if (
    /[\s~^:?*[\\]/.test(branch) ||
    branch.includes('..') ||
    branch.endsWith('/') ||
    branch.endsWith('.lock')
  ) {
    throw new LaboratoryError('INVALID_BRANCH', `Invalid branch name "${branch}"`);
  }
  return branch;
}

function assertRepository(repoRoot) {
  const top = git(repoRoot, ['rev-parse', '--show-toplevel']);
  if (path.resolve(top) !== path.resolve(repoRoot)) {
    throw new LaboratoryError(
      'NOT_REPOSITORY_ROOT',
      `"${repoRoot}" is not the repository root (git reports "${top}")`,
    );
  }
  return top;
}

class LabWorkspace {
  constructor({ repoRoot, labRoot, id }) {
    if (!repoRoot) throw new LaboratoryError('MISSING_REPO_ROOT', 'repoRoot is required');
    if (!id || !/^[a-z0-9][a-z0-9-]*$/.test(id)) {
      throw new LaboratoryError(
        'INVALID_LAB_ID',
        `Lab id must be lowercase alphanumeric with hyphens (got "${id}")`,
      );
    }
    this.repoRoot = path.resolve(repoRoot);
    this.labRoot = path.resolve(labRoot || path.join(this.repoRoot, '.data', 'lab'));
    this.id = id;
    this.branch = `${LAB_BRANCH_PREFIX}${id}`;
    this.worktreePath = path.join(this.labRoot, id);
    this.created = false;
  }

  async create({ baseRef = 'HEAD' } = {}) {
    assertRepository(this.repoRoot);
    assertScratchBranch(this.branch);
    if (this.created) {
      throw new LaboratoryError('ALREADY_CREATED', `Lab "${this.id}" is already open`);
    }
    if (fs.existsSync(this.worktreePath)) {
      throw new LaboratoryError(
        'WORKTREE_EXISTS',
        `Worktree path already exists: ${this.worktreePath}`,
      );
    }
    const existing = git(this.repoRoot, ['branch', '--list', this.branch]);
    if (existing) {
      throw new LaboratoryError('BRANCH_EXISTS', `Branch "${this.branch}" already exists`);
    }
    fs.mkdirSync(this.labRoot, { recursive: true });
    git(this.repoRoot, ['worktree', 'add', '-b', this.branch, this.worktreePath, baseRef]);
    this.created = true;
    this.assertIsolated();
    return this;
  }

  /**
   * Fail closed unless this worktree is on its own scratch branch. Called
   * before every read and write so a drifted worktree can never be used.
   */
  assertIsolated() {
    if (!fs.existsSync(this.worktreePath)) {
      throw new LaboratoryError(
        'WORKTREE_MISSING',
        `Lab worktree is not open: ${this.worktreePath}`,
      );
    }
    const current = git(this.worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (current !== this.branch) {
      throw new LaboratoryError(
        'BRANCH_DRIFT',
        `Lab worktree is on "${current}", expected "${this.branch}"`,
      );
    }
    if (PROTECTED_BRANCHES.has(current.toLowerCase())) {
      throw new LaboratoryError(
        'PROTECTED_BRANCH',
        `Lab worktree is on protected branch "${current}"`,
      );
    }
    return true;
  }

  status() {
    this.assertIsolated();
    return git(this.worktreePath, ['status', '--porcelain']);
  }

  diff({ baseRef = 'HEAD' } = {}) {
    this.assertIsolated();
    return git(this.worktreePath, ['diff', baseRef]);
  }

  diffStat({ baseRef = 'HEAD' } = {}) {
    this.assertIsolated();
    return git(this.worktreePath, ['diff', '--stat', baseRef]);
  }

  commitAll(message) {
    this.assertIsolated();
    if (!message || typeof message !== 'string') {
      throw new LaboratoryError('MISSING_MESSAGE', 'A commit message is required');
    }
    git(this.worktreePath, ['add', '-A']);
    const staged = git(this.worktreePath, ['diff', '--cached', '--name-only']);
    if (!staged) {
      throw new LaboratoryError('NOTHING_TO_COMMIT', 'No changes to commit in the lab worktree');
    }
    git(this.worktreePath, ['commit', '-m', message]);
    return git(this.worktreePath, ['rev-parse', 'HEAD']);
  }

  head() {
    this.assertIsolated();
    return git(this.worktreePath, ['rev-parse', 'HEAD']);
  }

  /**
   * Tear the lab down. The branch is deleted by default so a lab cannot be
   * silently reused; pass keepBranch to retain it for inspection.
   */
  async destroy({ keepBranch = false } = {}) {
    if (fs.existsSync(this.worktreePath)) {
      git(this.repoRoot, ['worktree', 'remove', '--force', this.worktreePath]);
    }
    if (!keepBranch) {
      const exists = git(this.repoRoot, ['branch', '--list', this.branch]);
      if (exists) git(this.repoRoot, ['branch', '-D', this.branch]);
    }
    this.created = false;
  }
}

module.exports = {
  LabWorkspace,
  LaboratoryError,
  assertScratchBranch,
  assertRepository,
  PROTECTED_BRANCHES,
  LAB_BRANCH_PREFIX,
};
