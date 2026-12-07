import { deliverNotificationBatch } from '../entity-persist-scheduler.js';
import type { ResourceStore } from '../store.js';
import { type ResourceSyncState, resourceSyncState } from '../sync-state.js';
import type { ResourceQueryState } from '../types.js';

import type { CacheState, QueryEntry } from './types.js';

export interface CacheNotifier {
  deliver(entry: QueryEntry, listener: (state: ResourceQueryState) => void): void;
  notifySync(): void;
  notifyEntryListeners(entry: QueryEntry): void;
  notify(entry: QueryEntry): void;
  notifyBatch(batch: Iterable<QueryEntry>): void;
  cancelScheduledRead(entry: QueryEntry): void;
  invalidate(entry: QueryEntry, clear?: boolean): void;
  prune(onStoreError: (error: unknown, failed: ResourceStore) => Promise<void>): void;
}

export function createCacheNotifier(state: CacheState): CacheNotifier {
  /** Observers whose failure was already logged, so a repeating one is reported once. */
  const failedObservers = new WeakSet<(state: ResourceQueryState) => void>();
  const failedSyncObservers = new WeakSet<(state: ResourceSyncState) => void>();

  /** One observer's failure is its own: the other observers and the cache's reads go on. */
  function deliver(entry: QueryEntry, listener: (state: ResourceQueryState) => void): void {
    try {
      listener(entry.state);
    } catch (error) {
      if (failedObservers.has(listener)) return;
      failedObservers.add(listener);
      console.error(`Resource cache observer of ${entry.query.id} failed:`, error);
    }
  }

  function notifySync(): void {
    if (!state.syncListeners.size) return;
    const observed = [...state.entries.values()].filter((entry) => entry.listeners.size > 0);
    for (const [listener, match] of state.syncListeners) {
      const syncState = resourceSyncState(
        observed.filter((entry) => !match || match(entry.query)).map((entry) => entry.state),
        state.usable,
      );
      try {
        listener(syncState);
      } catch (error) {
        if (failedSyncObservers.has(listener)) continue;
        failedSyncObservers.add(listener);
        console.error('Resource cache sync observer failed:', error);
      }
    }
  }

  function notifyEntryListeners(entry: QueryEntry): void {
    entry.state = { ...entry.state, storageNotice: state.storageNotice };
    for (const listener of entry.listeners) deliver(entry, listener);
  }

  function notify(entry: QueryEntry): void {
    notifyEntryListeners(entry);
    notifySync();
  }

  function notifyBatch(batch: Iterable<QueryEntry>): void {
    deliverNotificationBatch(batch, notifyEntryListeners, notifySync);
  }

  function cancelScheduledRead(entry: QueryEntry): void {
    if (entry.readTimer !== undefined) clearTimeout(entry.readTimer);
    entry.readTimer = undefined;
  }

  function invalidate(entry: QueryEntry, clear = false): void {
    cancelScheduledRead(entry);
    entry.rereadFloor = undefined;
    if (clear) {
      entry.lastRequestedAt = undefined;
      entry.retryAt = undefined;
      entry.acceptedJson = undefined;
    }
    entry.serial++;
    entry.pending?.controller.abort();
    entry.pending = undefined;
    entry.dirty = true;
    entry.state = clear ? { status: 'loading' } : { ...entry.state, status: 'stale' };
    notify(entry);
  }

  function prune(onStoreError: (error: unknown, failed: ResourceStore) => Promise<void>): void {
    const inactive = [...state.entries.values()]
      .filter((entry) => !entry.listeners.size && !entry.pending && entry.hydrated)
      .sort((a, b) => a.lastUsed - b.lastUsed);
    const maxInactive = state.options.maxInactiveEntries ?? 100;
    while (inactive.length > maxInactive) {
      const entry = inactive.shift()!;
      entry.serial++;
      cancelScheduledRead(entry);
      state.entries.delete(entry.query.id);
      if (!state.store.persistent) {
        const memory = state.store;
        void memory
          .deleteQuery(entry.query.id)
          .catch((error: unknown) => onStoreError(error, memory));
      }
    }
  }

  return {
    deliver,
    notifySync,
    notifyEntryListeners,
    notify,
    notifyBatch,
    cancelScheduledRead,
    invalidate,
    prune,
  };
}
