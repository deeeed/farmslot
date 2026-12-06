import type { ResourceQuery } from '../registry.js';
import type {
  GatewayResourceCache,
  ResourceConnectionReason,
  ResourceQueryPlacement,
  ResourceQueryState,
} from '../types.js';

import type { ContentStoreController } from './content-store.js';
import type { NativeConversationsController } from './conversations.js';
import type { EntityViewsController } from './entity-views.js';
import type { CacheMetricsController } from './metrics.js';
import type { CacheNotifier } from './notifications.js';
import type { QueryFetchController } from './query-fetch.js';
import type { QueryHydrationController } from './query-hydration.js';
import type { ResidentContentCache } from './resident-content.js';
import type { RunListController } from './run-list.js';
import type { StoreLifecycleController } from './store-lifecycle.js';
import { type CacheState, DELETION_REASONS, updateCollectors } from './types.js';

export interface CacheFacadeDeps {
  state: CacheState;
  metrics: CacheMetricsController;
  resident: ResidentContentCache;
  notifier: CacheNotifier;
  lifecycle: StoreLifecycleController;
  contentStore: ContentStoreController;
  entityViews: EntityViewsController;
  runList: RunListController;
  conversations: NativeConversationsController;
  hydration: QueryHydrationController;
  fetcher: QueryFetchController;
  unsubscribeTransport: () => void;
}

async function retryQueryImpl<T>(
  deps: CacheFacadeDeps,
  query: ResourceQuery<T>,
  placement?: ResourceQueryPlacement,
  signal?: AbortSignal,
): Promise<ResourceQueryState<T>> {
  if (deps.state.disposed) throw new Error('Resource cache is disposed');
  const entry = deps.hydration.entryFor(query);
  await deps.fetcher.fetchEntry(entry, false, placement, signal);
  return entry.state as ResourceQueryState<T>;
}

function observeQueryImpl<T>(
  deps: CacheFacadeDeps,
  query: ResourceQuery<T>,
  listener: (state: ResourceQueryState<T>) => void,
): () => void {
  const { state, metrics, notifier, lifecycle, hydration, fetcher } = deps;
  if (state.disposed) throw new Error('Resource cache is disposed');
  const started = metrics.recorder?.clock();
  const epoch = metrics.recorder?.epoch;
  const alreadyHeld = state.entries.get(query.id)?.state.data !== undefined;
  const entry = hydration.entryFor(query);
  const blocking = entry.state.data === undefined;
  let first = true;
  let active = true;
  let cancelPaint: (() => void) | undefined;
  const receive = (nextState: ResourceQueryState) => {
    listener(nextState as ResourceQueryState<T>);
    if (nextState.data === undefined) return;
    const source = alreadyHeld ? 'memory' : (entry.metricSource ?? 'unknown');
    metrics.recordRead(entry, source, blocking && first);
    if (!first || started === undefined) return;
    first = false;
    cancelPaint = metrics.schedulePaintObservation(
      query.method,
      source,
      started,
      epoch,
      () => active,
    );
  };
  entry.listeners.add(receive);
  updateCollectors(state);
  if (query.retention?.cohort === 'workspace') hydration.touchWorkspaceQuery(query, entry);
  notifier.deliver(entry, receive);
  notifier.notifySync();
  if (entry.state.status !== 'ready' || entry.dirty) fetcher.schedule(entry);
  return () => {
    active = false;
    cancelPaint?.();
    entry.listeners.delete(receive);
    notifier.notifySync();
    updateCollectors(state);
    if (!entry.listeners.size) {
      notifier.cancelScheduledRead(entry);
      if (entry.pending) notifier.invalidate(entry);
    }
    entry.lastUsed = ++state.lastUsed;
    notifier.prune((error, failed) => lifecycle.recoverStore(error, failed));
  };
}

async function disposeCacheImpl(
  deps: CacheFacadeDeps,
  reason?: ResourceConnectionReason,
): Promise<void> {
  const {
    state,
    metrics,
    resident,
    notifier,
    lifecycle,
    entityViews,
    runList,
    conversations,
    unsubscribeTransport,
  } = deps;
  if (reason && reason !== 'network' && reason !== 'background' && reason !== 'token-refresh') {
    metrics.recorder?.resetScope();
  }
  if (state.disposed) return;
  const deleting = Boolean(reason && DELETION_REASONS.has(reason));
  state.conversationFlush = true;
  const flushingConversations = conversations.dispose(deleting);
  entityViews.prepareDispose(deleting);
  const withdrawing = state.collectors.close();
  state.disposed = true;
  resident.clear();
  runList.resetDetailSync();
  state.version++;
  unsubscribeTransport();
  lifecycle.detach();
  for (const entry of state.entries.values()) {
    entry.serial++;
    notifier.cancelScheduledRead(entry);
    entry.pending?.controller.abort();
    entry.listeners.clear();
  }
  state.entries.clear();
  state.syncListeners.clear();
  await flushingConversations;
  state.conversationFlush = false;
  await state.barrier;
  state.entityFlush = false;
  await state.storeOpening;
  try {
    if (deleting) await state.store.deleteAll();
    await withdrawing;
  } finally {
    await state.store.close();
  }
}

export function createGatewayResourceCacheApi(deps: CacheFacadeDeps): GatewayResourceCache {
  const { state, metrics, notifier, contentStore, runList, conversations, hydration, fetcher } =
    deps;

  return {
    conversations: conversations.api,
    observedKey(match) {
      for (const entry of state.entries.values()) {
        if (entry.listeners.size && entry.query.dependencies.some(match)) return true;
      }
      return false;
    },
    observe: (query, listener) => observeQueryImpl(deps, query, listener),
    observeSync(listener, match) {
      state.syncListeners.set(listener, match);
      notifier.notifySync();
      return () => {
        state.syncListeners.delete(listener);
      };
    },
    peek<T>(query: ResourceQuery<T>) {
      if (state.disposed) return undefined;
      return state.entries.get(query.id)?.state as ResourceQueryState<T> | undefined;
    },
    read<T>(query: ResourceQuery<T>) {
      if (state.disposed) throw new Error('Resource cache is disposed');
      const entry = hydration.entryFor(query);
      metrics.recordRead(entry, 'memory', entry.state.data === undefined);
      return entry.state as ResourceQueryState<T>;
    },
    async readStored<T>(query: ResourceQuery<T>, refresh = true) {
      if (state.disposed) throw new Error('Resource cache is disposed');
      const ownerVersion = state.hydrationOwnerVersion;
      await state.barrier;
      const entry = hydration.entryFor(query);
      await entry.hydration;
      if (state.disposed || ownerVersion !== state.hydrationOwnerVersion) {
        throw new Error('The offline store owner changed');
      }
      // fetchEntry records network refusals in the query state and notifies its readers.
      if (refresh && entry.state.data !== undefined) void fetcher.fetchEntry(entry);
      return entry.state as ResourceQueryState<T>;
    },
    retry: (query, placement, signal) => retryQueryImpl(deps, query, placement, signal),
    async retryAfterPending<T>(query: ResourceQuery<T>) {
      if (state.disposed) throw new Error('Resource cache is disposed');
      const entry = hydration.entryFor(query);
      if (entry.pending) await Promise.allSettled([entry.pending.promise]);
      await fetcher.fetchEntry(entry, false);
      return entry.state as ResourceQueryState<T>;
    },
    hasContent: contentStore.hasContent,
    readContent: contentStore.readContent,
    runListProjections: runList.projections,
    openContent: contentStore.openContent,
    forgetContent: contentStore.forgetContent,
    peekContentByAlias: contentStore.peekContentByAlias,
    readContentByAlias: contentStore.readContentByAlias,
    openContentByAlias: contentStore.openContentByAlias,
    storeContent: contentStore.storeContent,
    retainContent: contentStore.retainContent,
    contentWriteToken: contentStore.contentWriteToken,
    dispose: (reason) => disposeCacheImpl(deps, reason),
  };
}
