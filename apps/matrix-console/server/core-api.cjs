/**
 * Matrix Console Core API — repository file access for the Matrix IDE.
 *
 * Contract: packages/contracts/index.d.ts (M4 SECTION).
 *
 * Design rules (deliberate, do not relax):
 *   1. Fail closed. A path that cannot be proven confined to the repository
 *      root is denied. A missing file is a denial, not an empty result.
 *   2. The denylist (.git, .env*, node_modules, .data, .vibe) is checked on
 *      every segment of every request, after resolution, before any I/O.
 *   3. Symlinks are resolved with realpath before the confinement check, so
 *      a link pointing outside the root is rejected.
 *   4. Writes are owner-gated (RADARMATRIX_CORE_WRITE=1) and atomic
 *      (same-directory temp file + rename). No write path is ever "best
 *      effort": a failed write changes nothing.
 *   5. No fabrication. Unknown paths return 404 with the exact reason.
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DENYLIST_SEGMENTS = new Set(['.git', 'node_modules', '.data', '.vibe']);
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_ENTRIES = 2000;

class CoreApiError extends Error {
  constructor(code, message, status) {
    super(message);
    this.name = 'CoreApiError';
    this.code = code;
    this.status = status;
  }
}

function isDeniedSegment(segment) {
  return DENYLIST_SEGMENTS.has(segment) || segment.startsWith('.env');
}

/** Reject absolute paths, traversal segments and denylist segments. */
function validateRelativePath(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    throw new CoreApiError('BAD_PATH', 'path must be a non-empty repository-relative string', 400);
  }
  if (rawPath.includes('\0') || path.isAbsolute(rawPath)) {
    throw new CoreApiError('BAD_PATH', 'absolute paths are not accepted', 400);
  }
  const normalized = path.posix.normalize(rawPath.replace(/\\/g, '/'));
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) {
    throw new CoreApiError('PATH_ESCAPES_ROOT', 'path traversal outside the repository root is denied', 403);
  }
  for (const segment of normalized.split('/')) {
    if (segment === '..' || isDeniedSegment(segment)) {
      throw new CoreApiError('PROTECTED_PATH', `path segment "${segment}" is protected and always denied`, 403);
    }
  }
  return normalized;
}

/** Resolve a validated relative path and prove it stays inside the root. */
function resolveInsideRoot(repoRoot, rawPath) {
  const relative = validateRelativePath(rawPath);
  const rootReal = fs.realpathSync(repoRoot);
  const target = path.resolve(rootReal, relative);
  let targetReal;
  try {
    targetReal = fs.realpathSync(target);
  } catch {
    throw new CoreApiError('NOT_FOUND', `path not found in the repository: ${relative}`, 404);
  }
  if (targetReal !== rootReal && !targetReal.startsWith(rootReal + path.sep)) {
    throw new CoreApiError('PATH_ESCAPES_ROOT', 'resolved path escaped the repository root', 403);
  }
  return { relative, absolute: targetReal, rootReal };
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function entryFor(rootReal, relative, absolute, name) {
  const stats = fs.statSync(absolute);
  return {
    name,
    path: relative,
    kind: stats.isDirectory() ? 'directory' : 'file',
    ...(stats.isFile() ? { size_bytes: stats.size } : {}),
  };
}

function listTree(repoRoot, rawPath) {
  const { relative, absolute } = resolveInsideRoot(repoRoot, rawPath === '' ? '.' : rawPath);
  const stats = fs.statSync(absolute);
  if (!stats.isDirectory()) {
    throw new CoreApiError('NOT_A_DIRECTORY', `path is a file, not a directory: ${relative}`, 400);
  }
  const names = fs.readdirSync(absolute).filter((name) => !isDeniedSegment(name)).sort();
  const entries = [];
  let truncated = false;
  for (const name of names) {
    if (entries.length >= MAX_ENTRIES) {
      truncated = true;
      break;
    }
    const childRelative = relative === '.' ? name : `${relative}/${name}`;
    const childAbsolute = path.join(absolute, name);
    const childReal = fs.realpathSync(childAbsolute);
    const rootReal = fs.realpathSync(repoRoot);
    if (childReal !== rootReal && !childReal.startsWith(rootReal + path.sep)) {
      continue;
    }
    entries.push(entryFor(rootReal, childRelative, childReal, name));
  }
  return { path: relative, entries, truncated };
}

function readCoreFile(repoRoot, rawPath) {
  const { relative, absolute } = resolveInsideRoot(repoRoot, rawPath);
  const stats = fs.statSync(absolute);
  if (!stats.isFile()) {
    throw new CoreApiError('NOT_A_FILE', `path is a directory, not a file: ${relative}`, 400);
  }
  if (stats.size > MAX_FILE_BYTES) {
    throw new CoreApiError('FILE_TOO_LARGE', `file exceeds the ${MAX_FILE_BYTES}-byte Core API limit`, 413);
  }
  const content = fs.readFileSync(absolute, 'utf8');
  return { path: relative, content, size_bytes: stats.size, revision: sha256(content) };
}

function writeCoreFile(repoRoot, rawPath, content, baseRevision) {
  if (typeof content !== 'string') {
    throw new CoreApiError('BAD_CONTENT', 'content must be a string', 400);
  }
  if (Buffer.byteLength(content, 'utf8') > MAX_FILE_BYTES) {
    throw new CoreApiError('FILE_TOO_LARGE', `content exceeds the ${MAX_FILE_BYTES}-byte Core API limit`, 413);
  }
  const { relative, absolute } = resolveInsideRoot(repoRoot, rawPath);
  const stats = fs.statSync(absolute);
  if (!stats.isFile()) {
    throw new CoreApiError('NOT_A_FILE', `path is a directory, not a file: ${relative}`, 400);
  }
  const currentContent = fs.readFileSync(absolute, 'utf8');
  const currentRevision = sha256(currentContent);
  if (typeof baseRevision === 'string' && baseRevision !== currentRevision) {
    throw new CoreApiError('REVISION_CONFLICT', 'the file changed since it was read; reload and re-apply', 409);
  }
  const tempPath = `${absolute}.core-temp-${process.pid}-${Date.now()}`;
  let tempHandle;
  try {
    tempHandle = fs.openSync(tempPath, 'wx', 0o600);
    fs.writeFileSync(tempHandle, content, 'utf8');
    fs.closeSync(tempHandle);
    tempHandle = null;
    fs.renameSync(tempPath, absolute);
  } catch (error) {
    throw new CoreApiError('WRITE_FAILED', `the write failed and nothing was changed: ${error.message}`, 500);
  } finally {
    if (tempHandle !== null) {
      try { fs.closeSync(tempHandle); } catch { /* already closed */ }
    }
    try { fs.unlinkSync(tempPath); } catch { /* rename succeeded */ }
  }
  const written = fs.readFileSync(absolute, 'utf8');
  return {
    path: relative,
    revision: sha256(written),
    written_at: new Date().toISOString(),
  };
}

/**
 * Route a Core API request. Returns { status, payload } or null when the
 * pathname is not a Core API route (the caller falls through).
 */
function handleCoreApi({ method, pathname, searchParams, body, repoRoot, allowWrites }) {
  const send = (status, payload) => ({ status, payload });
  if (pathname === '/api/core/status' && method === 'GET') {
    return send(200, {
      root: path.basename(fs.realpathSync(repoRoot)),
      writes: Boolean(allowWrites),
      max_file_bytes: MAX_FILE_BYTES,
    });
  }
  if (pathname === '/api/core/tree' && method === 'GET') {
    try {
      return send(200, listTree(repoRoot, searchParams.get('path') || ''));
    } catch (error) {
      if (error instanceof CoreApiError) return send(error.status, { error: { code: error.code, message: error.message } });
      throw error;
    }
  }
  if (pathname === '/api/core/file' && method === 'GET') {
    try {
      return send(200, readCoreFile(repoRoot, searchParams.get('path') || ''));
    } catch (error) {
      if (error instanceof CoreApiError) return send(error.status, { error: { code: error.code, message: error.message } });
      throw error;
    }
  }
  if (pathname === '/api/core/file' && method === 'PUT') {
    if (!allowWrites) {
      return send(403, {
        error: {
          code: 'WRITE_DISABLED',
          message: 'Repository writes are owner-gated. Start the Core API with RADARMATRIX_CORE_WRITE=1 to enable them.',
        },
      });
    }
    try {
      return send(200, writeCoreFile(repoRoot, body.path, body.content, body.base_revision));
    } catch (error) {
      if (error instanceof CoreApiError) return send(error.status, { error: { code: error.code, message: error.message } });
      throw error;
    }
  }
  return null;
}

module.exports = {
  CoreApiError,
  handleCoreApi,
  listTree,
  readCoreFile,
  writeCoreFile,
  validateRelativePath,
  MAX_FILE_BYTES,
};
