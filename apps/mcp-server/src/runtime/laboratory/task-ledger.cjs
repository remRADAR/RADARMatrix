/**
 * RADARMatrix Laboratory — Shared Task Ledger
 *
 * The second laboratory component. A single append-only JSONL file that any
 * agent can read and that RADARMatrix itself files work items into.
 *
 * Design rules (deliberate, do not relax):
 *   1. APPEND-ONLY. There is no update or delete API. A work item moves
 *      forward by appending a new event that references it; history is never
 *      rewritten. This is what makes the ledger safe to share between agents
 *      that do not trust each other.
 *   2. HASH-CHAINED. Every record carries `prev` (the previous record's hash)
 *      and `hash` (sha256 over the canonical record body). `verify()` walks
 *      the chain and reports the first broken link, so silent edits or
 *      deletions are detectable.
 *   3. CONCURRENCY-SAFE ENOUGH. Appends take an exclusive lock file and are
 *      written with a single O_APPEND write of one line, so two agents
 *      appending at once cannot interleave a partial record.
 *   4. NO NETWORK. The ledger is a local file. Sharing it between agents is
 *      the caller's transport problem (git, a shared volume, an MCP tool).
 */

'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const GENESIS = '0'.repeat(64);

const ITEM_STATES = Object.freeze([
  'proposed',
  'claimed',
  'in_progress',
  'blocked',
  'ready_for_review',
  'approved',
  'rejected',
  'merged',
  'abandoned',
]);

// Legal forward transitions. Anything else is refused, which keeps the
// ledger's state machine honest even though the log itself is append-only.
const TRANSITIONS = Object.freeze({
  proposed: ['claimed', 'abandoned'],
  claimed: ['in_progress', 'blocked', 'abandoned'],
  in_progress: ['blocked', 'ready_for_review', 'abandoned'],
  blocked: ['in_progress', 'abandoned'],
  ready_for_review: ['approved', 'rejected', 'in_progress'],
  approved: ['merged', 'abandoned'],
  rejected: ['in_progress', 'abandoned'],
  merged: [],
  abandoned: [],
});

class LedgerError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'LedgerError';
    this.code = code;
    this.details = details;
  }
}

function canonical(value) {
  // Deterministic key ordering so the hash is stable across processes.
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
}

function hashRecord(body) {
  return crypto.createHash('sha256').update(canonical(body)).digest('hex');
}

class TaskLedger {
  constructor({ filePath }) {
    if (!filePath) throw new LedgerError('MISSING_PATH', 'filePath is required');
    this.filePath = path.resolve(filePath);
    this.lockPath = `${this.filePath}.lock`;
  }

  _readRaw() {
    if (!fs.existsSync(this.filePath)) return [];
    const text = fs.readFileSync(this.filePath, 'utf8');
    return text
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line, index) => {
        try {
          return JSON.parse(line);
        } catch (error) {
          throw new LedgerError(
            'CORRUPT_RECORD',
            `Ledger line ${index + 1} is not valid JSON`,
          );
        }
      });
  }

  _lastHash() {
    const records = this._readRaw();
    return records.length === 0 ? GENESIS : records[records.length - 1].hash;
  }

  _withLock(fn) {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    let handle = null;
    const deadline = Date.now() + 5000;
    while (handle === null) {
      try {
        handle = fs.openSync(this.lockPath, 'wx');
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (Date.now() > deadline) {
          throw new LedgerError('LOCK_TIMEOUT', 'Could not acquire ledger lock');
        }
        // Busy-wait briefly; appends are short and rare.
        const until = Date.now() + 15;
        while (Date.now() < until) {
          /* spin */
        }
      }
    }
    try {
      return fn();
    } finally {
      try {
        fs.closeSync(handle);
      } catch {
        /* ignore */
      }
      try {
        fs.unlinkSync(this.lockPath);
      } catch {
        /* ignore */
      }
    }
  }

  _append(type, payload) {
    return this._withLock(() => {
      const prev = this._lastHash();
      const body = {
        seq: this._readRaw().length,
        type,
        at: new Date().toISOString(),
        prev,
        payload,
      };
      const record = { ...body, hash: hashRecord(body) };
      fs.appendFileSync(this.filePath, `${JSON.stringify(record)}\n`, { flag: 'a' });
      return record;
    });
  }

  /** File a new work item against the repository. */
  propose({ id, title, detail = '', author = 'radarmatrix', priority = 'normal', tags = [] }) {
    if (!id || !/^[a-z0-9][a-z0-9-]*$/.test(id)) {
      throw new LedgerError('INVALID_ITEM_ID', `Invalid work item id "${id}"`);
    }
    if (!title) throw new LedgerError('MISSING_TITLE', 'A work item title is required');
    const existing = this.getItem(id);
    if (existing) throw new LedgerError('DUPLICATE_ITEM', `Work item "${id}" already exists`);
    return this._append('item.proposed', {
      id,
      title,
      detail,
      author,
      priority,
      tags,
      state: 'proposed',
    });
  }

  _transition(id, to, extra = {}) {
    if (!ITEM_STATES.includes(to)) {
      throw new LedgerError('INVALID_STATE', `Unknown state "${to}"`);
    }
    const item = this.getItem(id);
    if (!item) throw new LedgerError('UNKNOWN_ITEM', `No work item "${id}"`);
    const allowed = TRANSITIONS[item.state] || [];
    if (!allowed.includes(to)) {
      throw new LedgerError(
        'ILLEGAL_TRANSITION',
        `Cannot move "${id}" from ${item.state} to ${to}`,
      );
    }
    return this._append('item.transition', { id, from: item.state, to, ...extra });
  }

  claim(id, { agent }) {
    if (!agent) throw new LedgerError('MISSING_AGENT', 'An agent id is required to claim');
    return this._transition(id, 'claimed', { agent });
  }

  start(id, { agent }) {
    return this._transition(id, 'in_progress', { agent });
  }

  block(id, { reason }) {
    if (!reason) throw new LedgerError('MISSING_REASON', 'A block reason is required');
    return this._transition(id, 'blocked', { reason });
  }

  readyForReview(id, { labBranch, commit }) {
    if (!labBranch) throw new LedgerError('MISSING_BRANCH', 'labBranch is required');
    return this._transition(id, 'ready_for_review', { labBranch, commit });
  }

  approve(id, { approver, note = '' }) {
    if (!approver) throw new LedgerError('MISSING_APPROVER', 'An approver is required');
    return this._transition(id, 'approved', { approver, note });
  }

  reject(id, { approver, reason }) {
    if (!approver) throw new LedgerError('MISSING_APPROVER', 'An approver is required');
    if (!reason) throw new LedgerError('MISSING_REASON', 'A rejection reason is required');
    return this._transition(id, 'rejected', { approver, reason });
  }

  markMerged(id, { commit }) {
    return this._transition(id, 'merged', { commit });
  }

  abandon(id, { reason }) {
    return this._transition(id, 'abandoned', { reason });
  }

  /** Replay the log into current item state. */
  getItem(id) {
    const records = this._readRaw();
    let item = null;
    for (const record of records) {
      if (record.type === 'item.proposed' && record.payload.id === id) {
        item = { ...record.payload };
      } else if (record.type === 'item.transition' && record.payload.id === id && item) {
        item = { ...item, state: record.payload.to, lastEvent: record.payload };
      }
    }
    return item;
  }

  listItems({ state = null } = {}) {
    const records = this._readRaw();
    const items = new Map();
    for (const record of records) {
      if (record.type === 'item.proposed') {
        items.set(record.payload.id, { ...record.payload });
      } else if (record.type === 'item.transition') {
        const current = items.get(record.payload.id);
        if (current) {
          items.set(record.payload.id, {
            ...current,
            state: record.payload.to,
            lastEvent: record.payload,
          });
        }
      }
    }
    const all = [...items.values()];
    return state ? all.filter((item) => item.state === state) : all;
  }

  /** Items an agent can pick up: proposed, or blocked and unowned. */
  pickable() {
    return this.listItems().filter((item) => item.state === 'proposed');
  }

  /** Walk the hash chain and report the first break, if any. */
  verify() {
    const records = this._readRaw();
    let prev = GENESIS;
    for (let i = 0; i < records.length; i += 1) {
      const record = records[i];
      const { hash, ...body } = record;
      if (body.prev !== prev) {
        return { ok: false, at: i, reason: 'prev-hash-mismatch' };
      }
      if (hashRecord(body) !== hash) {
        return { ok: false, at: i, reason: 'record-hash-mismatch' };
      }
      prev = hash;
    }
    return { ok: true, length: records.length, head: prev };
  }
}

module.exports = {
  TaskLedger,
  LedgerError,
  ITEM_STATES,
  TRANSITIONS,
  GENESIS,
  hashRecord,
  canonical,
};
