import type { NativeSessionTargetParams } from '../../rpc/native-session.js';
import { Methods } from '../../rpc/registry.js';
import { resourceKeyId } from '../keys.js';
import { nativeHistoryStorageId, storedNativeHistoryMatches } from '../native-history-query.js';
import type { ResourceQuery } from '../registry.js';
import type { StoredResourceQuery } from '../store.js';

import type { CacheNotifier } from './notifications.js';
import type { RunListController } from './run-list.js';
import type { StoreLifecycleController } from './store-lifecycle.js';
import {
  type CacheState,
  isRunListView,
  legacyChatHistoryId,
  type QueryEntry,
  queryError,
} from './types.js';

export interface QueryHydrationController {
  entryFor(query: ResourceQuery): QueryEntry;
  hydrateEntry(entry: QueryEntry): void;
  touchWorkspaceQuery(query: ResourceQuery, entry: QueryEntry): void;
}

interface QueryHydrationContext {
  state: CacheState;
  notifier: CacheNotifier;
  lifecycle: StoreLifecycleController;
  runList: RunListController;
}

function takeStartupQuery(
  state: CacheState,
  query: ResourceQuery,
): StoredResourceQuery | undefined {
  if (
    state.startupStore !== state.store ||
    state.startupOwnerVersion !== state.hydrationOwnerVersion
  ) {
    return undefined;
  }
  const id = nativeHistoryStorageId(query);
  const legacyId = legacyChatHistoryId(query);
  const saved =
    state.startupQueries.get(id) ?? (legacyId ? state.startupQueries.get(legacyId) : undefined);
  state.startupQueries.delete(id);
  if (legacyId) state.startupQueries.delete(legacyId);
  return saved;
}

function applyStoredQuery(
  entry: QueryEntry,
  saved: StoredResourceQuery | undefined,
  origin: 'memory' | 'stored' = 'stored',
): boolean {
  const query = entry.query;
  if (
    !saved ||
    !query.persisted ||
    saved.bytes > query.maxBytes ||
    (query.method === Methods.NATIVE_SESSION_READ &&
      !storedNativeHistoryMatches(query.params as NativeSessionTargetParams, saved.data))
  ) {
    return false;
  }
  entry.metricSource = origin;
  const sourceObservation = query.sourceObservation?.(saved.data);
  entry.state = {
    status: 'stale',
    data: saved.data,
    observedAt: saved.observedAt,
    ...(sourceObservation ? { sourceObservation, error: sourceObservation.error } : {}),
  };
  return true;
}

async function readPersistedEntry(
  ctx: QueryHydrationContext,
  query: ResourceQuery,
  readingStore: CacheState['store'],
): Promise<StoredResourceQuery | undefined> {
  if (!query.persisted) return undefined;
  const fromStartup = takeStartupQuery(ctx.state, query);
  if (fromStartup) return fromStartup;
  if (isRunListView(query)) {
    const fromRunList = await ctx.runList.storedRunListView(query, readingStore);
    if (fromRunList) return fromRunList;
  }
  const direct = await readingStore.getQuery(nativeHistoryStorageId(query));
  if (direct) return direct;
  const legacyId = legacyChatHistoryId(query);
  return legacyId ? await readingStore.getQuery(legacyId) : undefined;
}

function hydrateEntryImpl(ctx: QueryHydrationContext, entry: QueryEntry): void {
  const { state, notifier, lifecycle } = ctx;
  const query = entry.query;
  const hydrationSerial = ++entry.hydrationSerial;
  entry.hydrated = false;
  entry.hydration = (async () => {
    await state.barrier;
    if (
      state.disposed ||
      entry.hydrationSerial !== hydrationSerial ||
      state.entries.get(query.id) !== entry
    ) {
      return;
    }
    const incarnation = state.storeVersion;
    const ownerVersion = state.hydrationOwnerVersion;
    const readingStore = state.store;
    try {
      const saved = await readPersistedEntry(ctx, query, readingStore);
      if (
        !state.disposed &&
        !readingStore.deleted &&
        state.entries.get(query.id) === entry &&
        incarnation === state.storeVersion &&
        ownerVersion === state.hydrationOwnerVersion &&
        entry.hydrationSerial === hydrationSerial &&
        entry.state.status !== 'ready' &&
        applyStoredQuery(entry, saved)
      ) {
        notifier.notify(entry);
      }
    } catch (error) {
      await lifecycle.recoverStore(error, readingStore);
    } finally {
      if (entry.hydrationSerial === hydrationSerial) {
        entry.hydrated = true;
        notifier.prune((error, failed) => lifecycle.recoverStore(error, failed));
      }
    }
  })();
}

function entryForImpl(ctx: QueryHydrationContext, query: ResourceQuery): QueryEntry {
  const { state, notifier, lifecycle, runList } = ctx;
  const existing = state.entries.get(query.id);
  if (existing) {
    existing.lastUsed = ++state.lastUsed;
    return existing;
  }
  const entry: QueryEntry = {
    query,
    dependencyIds: new Set(query.dependencies.map(resourceKeyId)),
    state: { status: 'loading' },
    listeners: new Set(),
    hydration: Promise.resolve(),
    hydrated: false,
    hydrationSerial: 0,
    queued: false,
    serial: 0,
    unknownGeneration: 0,
    lastUsed: ++state.lastUsed,
    dirty: true,
    failures: 0,
  };
  state.entries.set(query.id, entry);
  const saved = isRunListView(query)
    ? runList.heldRunListView(query)
    : takeStartupQuery(state, query);
  if (applyStoredQuery(entry, saved, 'memory')) {
    entry.hydrated = true;
    queueMicrotask(() => notifier.prune((error, failed) => lifecycle.recoverStore(error, failed)));
  } else {
    hydrateEntryImpl(ctx, entry);
  }
  return entry;
}

function touchWorkspaceQueryImpl(
  ctx: QueryHydrationContext,
  query: ResourceQuery,
  entry: QueryEntry,
): void {
  const { state, notifier, lifecycle } = ctx;
  const bindingVersion = state.version;
  const sessionId = state.connection.id;
  const hydrationVersion = state.hydrationOwnerVersion;
  const entryQuery = entry.query;
  const accessedAt = Date.now();
  const sameBinding = () =>
    !state.disposed &&
    state.connection.id === sessionId &&
    state.version === bindingVersion &&
    state.hydrationOwnerVersion === hydrationVersion &&
    state.entries.get(query.id) === entry &&
    entry.query === entryQuery;
  const touch = async () => {
    // Let cold hydration establish the saved authority before selecting the store to touch.
    await entry.hydration;
    if (!sameBinding()) return;
    const accessedStore = state.store;
    const incarnation = state.storeVersion;
    const authority = state.metadata;
    const current = () =>
      sameBinding() &&
      state.metadata === authority &&
      state.store === accessedStore &&
      state.storeVersion === incarnation &&
      !accessedStore.deleted;
    await lifecycle.updateStore(accessedStore, current, async () => {
      if (current()) {
        await accessedStore.touchQuery?.(nativeHistoryStorageId(query), accessedAt, 'opened');
      }
    });
  };
  void touch().catch((error: unknown) => {
    if (!sameBinding()) return;
    state.storageNotice = `Cache recency could not be saved: ${queryError(error).message}`;
    state.options.onStorageNotice?.(state.storageNotice);
    notifier.notify(entry);
  });
}

export function createQueryHydration(
  state: CacheState,
  notifier: CacheNotifier,
  lifecycle: StoreLifecycleController,
  runList: RunListController,
): QueryHydrationController {
  const ctx: QueryHydrationContext = { state, notifier, lifecycle, runList };
  return {
    entryFor: (query) => entryForImpl(ctx, query),
    hydrateEntry: (entry) => hydrateEntryImpl(ctx, entry),
    touchWorkspaceQuery: (query, entry) => touchWorkspaceQueryImpl(ctx, query, entry),
  };
}
