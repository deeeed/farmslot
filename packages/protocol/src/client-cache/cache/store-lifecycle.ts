import { RUN_LIST_COLLECTION_ID } from '../run-list-versions.js';
import {
  createMemoryResourceStore,
  type ResourceStore,
  type ResourceStoreMetadata,
  resourceStoreScopeId,
  sameResourceAuthority,
  type StoredResourceRows,
} from '../store.js';
import type { ResourceCacheConnection } from '../types.js';

import type { CacheNotifier } from './notifications.js';
import type { ResidentContentCache } from './resident-content.js';
import { warmStoredQueries as runWarmStoredQueries } from './startup-warm.js';
import {
  type CacheState,
  canPersist,
  type QueryEntry,
  queryError,
  updateCollectors,
} from './types.js';

export interface StoreLifecycleHooks {
  onStoreDeletedNotifyConversations(): void;
  onStoreDeletedForgetCollections(): void;
  onStoreReplaced(): void;
  onStoreRecovered(): void;
  hydrateEntry(entry: QueryEntry): void;
  scheduleEntry(entry: QueryEntry): void;
  hydrateRunList(rows: StoredResourceRows): void;
}

export interface StoreLifecycleController {
  attach(): void;
  detach(): void;
  withStoreWriteLock<T>(target: ResourceStore, write: () => Promise<T>): Promise<T>;
  updateStore(
    target: ResourceStore,
    current: () => boolean,
    update: () => Promise<void>,
    lockWrites?: boolean,
    writeKey?: string,
  ): Promise<void>;
  confirmPersistentWrite(target: ResourceStore, key: string): void;
  replaceStore(next: ResourceStore): void;
  recoverStore(error: unknown, failed?: ResourceStore, writeKey?: string): Promise<void>;
  openFreshStore(
    next: ResourceStoreMetadata,
    nextConnection: ResourceCacheConnection,
    hydrate?: boolean,
  ): Promise<void>;
  warmStoredQueries(): Promise<void>;
}

interface StoreLifecycleInternals {
  state: CacheState;
  resident: ResidentContentCache;
  notifier: CacheNotifier;
  hooks: StoreLifecycleHooks;
  replaceStore(next: ResourceStore): void;
  recoverStore(error: unknown, failed?: ResourceStore, writeKey?: string): Promise<void>;
  openFreshStore(
    next: ResourceStoreMetadata,
    nextConnection: ResourceCacheConnection,
    hydrate?: boolean,
  ): Promise<void>;
}

function withStoreWriteLock<T>(target: ResourceStore, write: () => Promise<T>): Promise<T> {
  return target.withWriteLock ? target.withWriteLock(write) : write();
}

async function openConfiguredStore(
  state: CacheState,
  next: ResourceStoreMetadata,
  nextConnection: ResourceCacheConnection,
): Promise<ResourceStore> {
  return state.options.openStore && canPersist(nextConnection)
    ? await state.options.openStore(next)
    : createMemoryResourceStore();
}

async function resetStoreOnAuthorityMismatch(
  ctx: StoreLifecycleInternals,
  next: ResourceStoreMetadata,
  nextConnection: ResourceCacheConnection,
): Promise<void> {
  const { state } = ctx;
  const stored = await state.store.getMetadata();
  if (
    !stored ||
    (resourceStoreScopeId(stored.scope) === resourceStoreScopeId(next.scope) &&
      sameResourceAuthority(stored.authority, next.authority))
  ) {
    return;
  }
  state.retiringStore = true;
  try {
    await state.store.deleteAll();
  } finally {
    state.retiringStore = false;
  }
  await state.store.close();
  ctx.replaceStore(await openConfiguredStore(state, next, nextConnection));
}

function updateStorageNotice(state: CacheState, nextConnection: ResourceCacheConnection): void {
  if (state.store.persistent) {
    state.storageNotice = undefined;
    state.options.onStorageNotice?.(undefined);
  } else if (state.options.openStore && !canPersist(nextConnection)) {
    state.storageNotice = 'Offline data will not survive a restart with this gateway version.';
    state.options.onStorageNotice?.(state.storageNotice);
  }
  state.needsStore =
    state.options.openStore !== undefined && !state.store.persistent && canPersist(nextConnection);
}

async function openFreshStoreImpl(
  ctx: StoreLifecycleInternals,
  next: ResourceStoreMetadata,
  nextConnection: ResourceCacheConnection,
  hydrate = true,
): Promise<void> {
  const { state, hooks } = ctx;
  // Hydration/content failures can recover outside the write barrier. Serialize
  // every opener with connection-lifecycle opens, without recursively holding it on failure.
  const opening = state.storeOpening.then(async () => {
    if (state.disposed) return;
    const previous = state.store;
    const recoveringMemory = state.metadata !== undefined && !previous.persistent;
    state.metadata = next;
    const opened = await openConfiguredStore(state, next, nextConnection);
    if (state.disposed) {
      await opened.close();
      return;
    }
    if (opened !== previous) {
      if (recoveringMemory && !opened.persistent) {
        // A failed retry must not discard the active fallback's cached bodies.
        await opened.close();
      } else {
        ctx.replaceStore(opened);
        await previous.close();
      }
    }
    await resetStoreOnAuthorityMismatch(ctx, next, nextConnection);
    updateStorageNotice(state, nextConnection);
    // Same-owner recovery must not replace a newer visible reply with older disk data.
    if (hydrate) {
      for (const entry of state.entries.values()) {
        if (entry.state.data === undefined && entry.state.status !== 'ready') {
          hooks.hydrateEntry(entry);
        }
      }
    }
  });
  // The caller handles failures; a later opener still gets a usable queue.
  state.storeOpening = opening.then(
    () => undefined,
    () => undefined,
  );
  try {
    await opening;
  } catch (error) {
    await ctx.recoverStore(error);
  }
}

async function attemptRecoveryReopen(ctx: StoreLifecycleInternals): Promise<boolean> {
  const { state } = ctx;
  if (
    !state.needsStore ||
    !state.metadata ||
    !state.connection.connected ||
    state.connection.foreground === false ||
    state.recoveryAttempted
  ) {
    return false;
  }
  state.recoveryAttempted = true;
  const ticket = state.version;
  const nextMetadata = state.metadata;
  await ctx.openFreshStore(nextMetadata, state.connection, false);
  if (state.disposed || ticket !== state.version) return true;
  try {
    const recoveredStore = state.store;
    await withStoreWriteLock(recoveredStore, async () => {
      if (state.disposed || ticket !== state.version || recoveredStore !== state.store) return;
      await recoveredStore.setMetadata(nextMetadata);
      await recoveredStore.deleteQuery(RUN_LIST_COLLECTION_ID);
    });
  } catch (retryError) {
    await ctx.recoverStore(retryError);
  }
  return false;
}

async function recoverStoreImpl(
  ctx: StoreLifecycleInternals,
  error: unknown,
  failed: ResourceStore,
  writeKey?: string,
): Promise<void> {
  const { state, notifier, hooks } = ctx;
  // A retired store's late I/O failure cannot replace the new principal's store.
  if (failed !== state.store || state.disposed) return;
  state.failedWriteKey = writeKey;
  ctx.replaceStore(createMemoryResourceStore());
  state.needsStore = state.options.openStore !== undefined && canPersist(state.connection);
  state.storageNotice = `Cached data will not survive a restart: ${queryError(error).message}`;
  if (state.metadata) await state.store.setMetadata(state.metadata);
  try {
    await failed.close();
  } catch (closeError) {
    // Data stays in memory; retain both failures in the visible storage notice.
    state.storageNotice += `; ${queryError(closeError).message}`;
  }
  state.options.onStorageNotice?.(state.storageNotice);
  // An I/O failure may have lost a collection merge. Keep visible values, but
  // require a full gateway versions read and never hydrate its old disk rows.
  hooks.onStoreRecovered();
  for (const entry of state.entries.values()) notifier.invalidate(entry);
  if (await attemptRecoveryReopen(ctx)) return;
  for (const entry of state.entries.values()) {
    notifier.notify(entry);
    if (state.usable) hooks.scheduleEntry(entry);
  }
}

export function createStoreLifecycle(
  state: CacheState,
  resident: ResidentContentCache,
  notifier: CacheNotifier,
  hooks: StoreLifecycleHooks,
): StoreLifecycleController {
  let unsubscribeStore: () => void = () => undefined;

  function storeDeleted(): void {
    if (state.disposed || state.retiringStore) return;
    state.usable = false;
    hooks.onStoreDeletedNotifyConversations();
    updateCollectors(state);
    resident.clear();
    state.hydrationOwnerVersion++;
    state.version++;
    hooks.onStoreDeletedForgetCollections();
    for (const entry of state.entries.values()) notifier.invalidate(entry, true);
    state.options.transport.resynchronize();
  }

  function replaceStore(next: ResourceStore): void {
    unsubscribeStore();
    resident.clear();
    state.store = next;
    state.storeVersion++;
    state.startupStore = undefined;
    state.startupQueries.clear();
    hooks.onStoreReplaced();
    unsubscribeStore = state.store.onDeleted(storeDeleted);
  }

  const ctx: StoreLifecycleInternals = {
    state,
    resident,
    notifier,
    hooks,
    replaceStore,
    recoverStore: (error, failed = state.store, writeKey) =>
      recoverStoreImpl(ctx, error, failed, writeKey),
    openFreshStore: (next, nextConnection, hydrate = true) =>
      openFreshStoreImpl(ctx, next, nextConnection, hydrate),
  };

  /** Retention, writes and lifecycle changes share one ordered store boundary. */
  function updateStore(
    target: ResourceStore,
    current: () => boolean,
    update: () => Promise<void>,
    lockWrites = true,
    writeKey?: string,
  ): Promise<void> {
    const updating = state.barrier.then(async () => {
      if (!current()) return;
      try {
        const write = async () => {
          // A queued cross-tab write must recheck the owner after acquiring its lock.
          if (current()) await update();
        };
        if (lockWrites) await withStoreWriteLock(target, write);
        else await write();
      } catch (error) {
        await ctx.recoverStore(error, target, writeKey);
      }
    });
    state.barrier = updating;
    return updating;
  }

  return {
    attach: () => {
      unsubscribeStore = state.store.onDeleted(storeDeleted);
    },
    detach: () => unsubscribeStore(),
    withStoreWriteLock,
    updateStore,
    // Healthy small queries and admission no-ops cannot confirm that the failed
    // collection/row can be persisted. Only that same completed write re-arms it.
    confirmPersistentWrite(target, key) {
      if (target === state.store && target.persistent && key === state.failedWriteKey) {
        state.recoveryAttempted = false;
        state.failedWriteKey = undefined;
      }
    },
    replaceStore,
    recoverStore: ctx.recoverStore,
    openFreshStore: ctx.openFreshStore,
    warmStoredQueries: () =>
      runWarmStoredQueries(state, resident, hooks.hydrateRunList, ctx.recoverStore),
  };
}
