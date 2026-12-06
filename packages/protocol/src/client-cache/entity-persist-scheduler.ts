import type { EntityView } from './entity-views.js';
import { type ResourceKey, resourceKeyId, type ResourceReadStamp } from './keys.js';
import type { ResourceStore } from './store.js';

export const DEFAULT_ENTITY_PERSIST_DEBOUNCE_MS = 1_000;
export const DEFAULT_ENTITY_PERSIST_MAX_WAIT_MS = 5_000;

export interface EntityPersistSchedulerOptions {
  debounceMs?: number;
  getStore: () => ResourceStore;
  getStoreVersion: () => number;
  canPersist: () => boolean;
  isDisposed: () => boolean;
  isFlushing: () => boolean;
  updateStore: (
    target: ResourceStore,
    current: () => boolean,
    update: () => Promise<void>,
  ) => Promise<void>;
}

export interface EntityPersistScheduler {
  schedule(view: EntityView, immediate?: boolean): void;
  cancel(view?: EntityView): void;
  flush(): void;
}

/** Debounces pushed entity-view SQLite writes with a maxWait cap and deterministic flush/cancel. */
export function createEntityPersistScheduler(
  options: EntityPersistSchedulerOptions,
): EntityPersistScheduler {
  const debounceMs = options.debounceMs ?? DEFAULT_ENTITY_PERSIST_DEBOUNCE_MS;
  const maxWaitMs = Math.max(debounceMs * 5, DEFAULT_ENTITY_PERSIST_MAX_WAIT_MS);
  const timers = new Map<EntityView, { timer: ReturnType<typeof setTimeout>; firstAt: number }>();

  function cancel(view?: EntityView): void {
    if (view) {
      const pending = timers.get(view);
      if (pending !== undefined) {
        clearTimeout(pending.timer);
        timers.delete(view);
      }
      return;
    }
    for (const pending of timers.values()) clearTimeout(pending.timer);
    timers.clear();
  }

  function persistNow(view: EntityView): void {
    cancel(view);
    const writingStore = options.getStore();
    const incarnation = options.getStoreVersion();
    const changes = view.takeUnstored();
    const mergeRows = writingStore.mergeRows?.bind(writingStore);
    if (!mergeRows || !options.canPersist() || changes.data === undefined) return;
    if (!changes.metaChanged && !changes.upserts.length && !changes.deletes.length) return;
    const current = () =>
      (!options.isDisposed() || options.isFlushing()) &&
      writingStore === options.getStore() &&
      incarnation === options.getStoreVersion() &&
      !writingStore.deleted;
    const now = Date.now();
    void options.updateStore(writingStore, current, () =>
      mergeRows(view.storeId, {
        entry: {
          id: view.storeId,
          data: changes.data,
          observedAt: now,
          accessedAt: now,
          bytes: changes.bytes,
        },
        upserts: changes.upserts.map(({ id, version, body, bytes }) => ({
          id,
          version,
          projection: {},
          body,
          bytes,
        })),
        deletes: changes.deletes,
      }),
    );
  }

  function flush(): void {
    for (const [view, pending] of [...timers]) {
      clearTimeout(pending.timer);
      timers.delete(view);
      persistNow(view);
    }
  }

  function schedule(view: EntityView, immediate = false): void {
    if (immediate || debounceMs <= 0) {
      persistNow(view);
      return;
    }
    const now = Date.now();
    const existing = timers.get(view);
    const firstAt = existing?.firstAt ?? now;
    if (existing !== undefined) {
      clearTimeout(existing.timer);
      timers.delete(view);
    }
    const elapsed = Math.max(0, now - firstAt);
    const remainingMax = maxWaitMs - elapsed;
    if (remainingMax <= 0) {
      persistNow(view);
      return;
    }
    const delay = Math.min(debounceMs, remainingMax);
    const timer = setTimeout(() => {
      timers.delete(view);
      if (!options.isDisposed()) persistNow(view);
    }, delay);
    timers.set(view, { timer, firstAt });
  }

  return { schedule, cancel, flush };
}

/** Hydrates stored entity rows once per store incarnation with stale-owner fencing. */
export async function hydrateEntityViewFromStore(
  view: EntityView,
  options: {
    getStore: () => ResourceStore;
    getStoreVersion: () => number;
    getOwnerVersion: () => number;
    getGeneration: () => number;
    isDisposed: () => boolean;
    recoverStore: (error: unknown, failed: ResourceStore) => Promise<void>;
  },
): Promise<void> {
  const readingStore = options.getStore();
  if (view.hydratedFrom === readingStore || !readingStore.getRows) return;
  view.hydratedFrom = readingStore;
  const incarnation = options.getStoreVersion();
  const owner = options.getOwnerVersion();
  const generation = options.getGeneration();
  let stored: Awaited<ReturnType<NonNullable<ResourceStore['getRows']>>>;
  try {
    stored = await readingStore.getRows(view.storeId);
  } catch (error) {
    await options.recoverStore(error, readingStore);
    return;
  }
  if (
    options.isDisposed() ||
    options.getStore() !== readingStore ||
    readingStore.deleted ||
    incarnation !== options.getStoreVersion() ||
    owner !== options.getOwnerVersion() ||
    generation !== options.getGeneration()
  ) {
    return;
  }
  view.hydrate(stored);
}

/** Delivers notifications to each entry in a batch, then fires sync observers once. */
export function deliverNotificationBatch<TEntry>(
  batch: Iterable<TEntry>,
  notifyEntry: (entry: TEntry) => void,
  notifySync: () => void,
): void {
  let any = false;
  for (const entry of batch) {
    any = true;
    notifyEntry(entry);
  }
  if (any) notifySync();
}

/** Builds the applied revision stamp for a verified entity view on the current epoch. */
export function buildAppliedRevisionStamp(
  epoch: string | undefined,
  dependencies: readonly ResourceKey[],
  revisions: ReadonlyMap<string, number>,
): ResourceReadStamp | undefined {
  return epoch
    ? {
        epoch,
        dependencies: dependencies.map((key) => ({
          key,
          revision: revisions.get(resourceKeyId(key)) ?? 0,
        })),
      }
    : undefined;
}
