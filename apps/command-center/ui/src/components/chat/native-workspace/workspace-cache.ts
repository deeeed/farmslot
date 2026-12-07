import type {
  NativeSessionEvent,
  NativeWorkerControlTarget,
  NativeWorkspaceChangesResult,
  NativeWorkspaceDiffResult,
  NativeWorkspaceListResult,
  NativeWorkspaceReadResult,
} from '@farmslot/protocol';

export const DEFAULT_SWR_TTL_MS = 5_000;
export const HOVER_PREFETCH_DELAY_MS = 80;

export interface CacheEntry<T> {
  value: T;
  storedAt: number;
  invalidated: boolean;
}

/** Bounded in-memory LRU cache supporting stale-while-revalidate invalidation. */
export class LruCache<T> {
  private readonly store = new Map<string, CacheEntry<T>>();

  constructor(private readonly maxEntries: number) {}

  get size(): number {
    return this.store.size;
  }

  peek(key: string): CacheEntry<T> | undefined {
    return this.store.get(key);
  }

  get(key: string): CacheEntry<T> | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    // Refresh recency for LRU order.
    this.store.delete(key);
    this.store.set(key, entry);
    return entry;
  }

  set(key: string, value: T, now = Date.now()): CacheEntry<T> {
    if (this.store.has(key)) this.store.delete(key);
    const entry: CacheEntry<T> = { value, storedAt: now, invalidated: false };
    this.store.set(key, entry);
    while (this.store.size > this.maxEntries) {
      const oldest = this.store.keys().next().value;
      if (oldest === undefined) break;
      this.store.delete(oldest);
    }
    return entry;
  }

  delete(key: string): boolean {
    return this.store.delete(key);
  }

  /** Marks all entries stale without evicting them so clicks still paint in 0ms while revalidating. */
  invalidateAll(): void {
    for (const entry of this.store.values()) {
      entry.invalidated = true;
    }
  }

  clear(): void {
    this.store.clear();
  }
}

export function isCacheEntryFresh(
  entry: Pick<CacheEntry<unknown>, 'storedAt' | 'invalidated'> | undefined,
  ttlMs = DEFAULT_SWR_TTL_MS,
  now = Date.now(),
): boolean {
  if (!entry || entry.invalidated) return false;
  return now - entry.storedAt < ttlMs;
}

export function nativeWorkspaceScopeKey(
  sessionId: string,
  executionNodeId: string,
  worker?: NativeWorkerControlTarget,
): string {
  const workerKey = worker ? JSON.stringify(worker) : '';
  return `${sessionId}\u001f${executionNodeId}\u001f${workerKey}`;
}

/**
 * Per-session bounded cache for native workspace reads, directory listings, diffs, and changes.
 * Scoped to `(sessionId, executionNodeId, worker)` so switching sessions never leaks stale files.
 */
export class NativeWorkspaceCache {
  readonly reads = new LruCache<NativeWorkspaceReadResult>(60);
  readonly lists = new LruCache<NativeWorkspaceListResult>(40);
  readonly diffs = new LruCache<NativeWorkspaceDiffResult>(40);
  changes?: CacheEntry<NativeWorkspaceChangesResult>;

  private scope = '';
  private readonly inFlight = new Set<string>();

  ensureScope(scope: string): boolean {
    if (this.scope === scope) return false;
    this.scope = scope;
    this.clear();
    return true;
  }

  setChanges(
    value: NativeWorkspaceChangesResult,
    now = Date.now(),
  ): CacheEntry<NativeWorkspaceChangesResult> {
    this.changes = { value, storedAt: now, invalidated: false };
    return this.changes;
  }

  invalidateForLiveEdit(): void {
    this.reads.invalidateAll();
    this.lists.invalidateAll();
    this.diffs.invalidateAll();
    if (this.changes) this.changes.invalidated = true;
  }

  isInFlight(key: string): boolean {
    return this.inFlight.has(key);
  }

  beginInFlight(key: string): boolean {
    if (this.inFlight.has(key)) return false;
    this.inFlight.add(key);
    return true;
  }

  endInFlight(key: string): void {
    this.inFlight.delete(key);
  }

  clear(): void {
    this.reads.clear();
    this.lists.clear();
    this.diffs.clear();
    this.changes = undefined;
    this.inFlight.clear();
  }
}

/**
 * Lightweight live-refresh token derived from transcript events.
 * Advances only on tool completion or turn boundary events — never during text/thinking deltas.
 */
export function workspaceRefreshToken(
  events: readonly Pick<NativeSessionEvent, 'type' | 'sequence'>[],
): number {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (
      event.type === 'tool.completed' ||
      event.type === 'turn.changes' ||
      event.type === 'turn.completed'
    ) {
      return event.sequence;
    }
  }
  return 0;
}
