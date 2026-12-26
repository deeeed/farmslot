import type {
  NativeSessionEvent,
  NativeWorkerControlTarget,
  NativeWorkspaceChangesResult,
  NativeWorkspaceDiffResult,
  NativeWorkspaceDiffScope,
  NativeWorkspaceListResult,
  NativeWorkspaceReadResult,
} from '@farmslot/protocol';

export const DEFAULT_SWR_TTL_MS = 5_000;
export const HOVER_PREFETCH_DELAY_MS = 80;
export const MAX_READ_CACHE_CHARS = 4_000_000;
export const MAX_DIFF_CACHE_CHARS = 2_000_000;

export interface CacheEntry<T> {
  value: T;
  storedAt: number;
  invalidated: boolean;
  weight: number;
}

/** Bounded in-memory LRU cache supporting entry-count and byte/character-weight caps plus SWR. */
export class LruCache<T> {
  private readonly store = new Map<string, CacheEntry<T>>();
  private totalWeight = 0;

  constructor(
    private readonly maxEntries: number,
    private readonly maxWeight = Number.POSITIVE_INFINITY,
    private readonly measure: (value: T) => number = () => 1,
  ) {}

  get size(): number {
    return this.store.size;
  }

  get weight(): number {
    return this.totalWeight;
  }

  peek(key: string): CacheEntry<T> | undefined {
    return this.store.get(key);
  }

  get(key: string): CacheEntry<T> | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    this.store.delete(key);
    this.store.set(key, entry);
    return entry;
  }

  set(key: string, value: T, now = Date.now()): CacheEntry<T> {
    const prev = this.store.get(key);
    if (prev) {
      this.totalWeight -= prev.weight;
      this.store.delete(key);
    }
    const weight = Math.max(0, this.measure(value));
    const entry: CacheEntry<T> = { value, storedAt: now, invalidated: false, weight };
    if (weight > this.maxWeight) {
      return entry;
    }
    this.store.set(key, entry);
    this.totalWeight += weight;
    while (this.store.size > this.maxEntries || this.totalWeight > this.maxWeight) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.store.get(oldestKey);
      this.store.delete(oldestKey);
      if (oldest) this.totalWeight -= oldest.weight;
    }
    return entry;
  }

  delete(key: string): boolean {
    const prev = this.store.get(key);
    if (!prev) return false;
    this.totalWeight -= prev.weight;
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
    this.totalWeight = 0;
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

export function diffScopeCacheKey(scope?: NativeWorkspaceDiffScope, baseRef?: string): string {
  if (scope !== 'branch') return 'working-tree';
  return baseRef ? `branch:${baseRef}` : 'branch';
}

export function diffEntryCacheKey(
  path: string,
  scope?: NativeWorkspaceDiffScope,
  baseRef?: string,
): string {
  return `${diffScopeCacheKey(scope, baseRef)}\u001f${path}`;
}

/**
 * Per-session bounded cache for native workspace reads, directory listings, diffs, and changes.
 * Scoped to `(sessionId, executionNodeId, worker)` so switching sessions never leaks stale files,
 * and keyed by `(scope, baseRef)` for changes/diffs so working-tree and branch views never collide.
 */
export class NativeWorkspaceCache {
  readonly reads = new LruCache<NativeWorkspaceReadResult>(
    60,
    MAX_READ_CACHE_CHARS,
    (value) => value.content.length,
  );
  readonly lists = new LruCache<NativeWorkspaceListResult>(40);
  readonly diffs = new LruCache<NativeWorkspaceDiffResult>(
    40,
    MAX_DIFF_CACHE_CHARS,
    (value) => value.diff.length,
  );
  readonly changesByScope = new LruCache<NativeWorkspaceChangesResult>(12);

  private scope = '';
  private readonly inFlight = new Set<string>();

  get changes(): CacheEntry<NativeWorkspaceChangesResult> | undefined {
    return this.changesByScope.peek(diffScopeCacheKey());
  }

  ensureScope(scope: string): boolean {
    if (this.scope === scope) return false;
    this.scope = scope;
    this.clear();
    return true;
  }

  getChanges(
    scope?: NativeWorkspaceDiffScope,
    baseRef?: string,
  ): CacheEntry<NativeWorkspaceChangesResult> | undefined {
    return this.changesByScope.get(diffScopeCacheKey(scope, baseRef));
  }

  peekChanges(
    scope?: NativeWorkspaceDiffScope,
    baseRef?: string,
  ): CacheEntry<NativeWorkspaceChangesResult> | undefined {
    return this.changesByScope.peek(diffScopeCacheKey(scope, baseRef));
  }

  setChanges(
    value: NativeWorkspaceChangesResult,
    now = Date.now(),
    scope?: NativeWorkspaceDiffScope,
    baseRef?: string,
  ): CacheEntry<NativeWorkspaceChangesResult> {
    const key = diffScopeCacheKey(scope ?? value.scope, baseRef ?? value.baseRef);
    return this.changesByScope.set(key, value, now);
  }

  invalidateForLiveEdit(): void {
    this.reads.invalidateAll();
    this.lists.invalidateAll();
    this.diffs.invalidateAll();
    this.changesByScope.invalidateAll();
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
    this.changesByScope.clear();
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
      event.type === 'files.restored' ||
      event.type === 'turn.completed'
    ) {
      return event.sequence;
    }
  }
  return 0;
}
