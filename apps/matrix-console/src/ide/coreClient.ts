/**
 * Core API client — the Matrix IDE's OPTIONAL bridge to the real repository.
 *
 * The client probes the Core API once. When the console is served statically
 * (no Core API), every function reports `unavailable` and the IDE stays in
 * its virtual workspace mode with its honest banner. It never fabricates a
 * repository listing.
 */

export type CoreApiMode = 'unavailable' | 'readonly' | 'writable';

export interface CoreApiStatus {
  mode: CoreApiMode;
  root: string | null;
}

export interface CoreFileEntry {
  name: string;
  path: string;
  kind: 'file' | 'directory';
  size_bytes?: number;
}

interface CoreApiEnvelope {
  error?: { code: string; message: string };
}

async function requestJson<T>(input: string, init?: RequestInit): Promise<T> {
  const response = await fetch(input, init);
  const payload = (await response.json()) as T & CoreApiEnvelope;
  if (!response.ok) {
    throw new Error(payload?.error?.message || `Core API request failed with HTTP ${response.status}`);
  }
  return payload;
}

export async function probeCoreApi(): Promise<CoreApiStatus> {
  try {
    const payload = await requestJson<{ root: string; writes: boolean }>('/api/core/status');
    return { mode: payload.writes ? 'writable' : 'readonly', root: payload.root };
  } catch {
    return { mode: 'unavailable', root: null };
  }
}

export async function coreTree(path: string): Promise<{ entries: CoreFileEntry[]; truncated: boolean }> {
  const query = path ? `?path=${encodeURIComponent(path)}` : '';
  return requestJson(`/api/core/tree${query}`);
}

export async function coreRead(path: string): Promise<{ content: string; revision: string }> {
  const payload = await requestJson<{ content: string; revision: string }>(`/api/core/file?path=${encodeURIComponent(path)}`);
  return { content: payload.content, revision: payload.revision };
}

export async function coreWrite(path: string, content: string, baseRevision?: string): Promise<{ revision: string }> {
  return requestJson('/api/core/file', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path, content, ...(baseRevision ? { base_revision: baseRevision } : {}) }),
  });
}
