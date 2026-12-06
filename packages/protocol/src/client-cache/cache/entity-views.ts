import {
  buildAppliedRevisionStamp,
  createEntityPersistScheduler,
  type EntityPersistScheduler,
  hydrateEntityViewFromStore,
} from '../entity-persist-scheduler.js';
import {
  createFleetEntityView,
  createPREntityView,
  type EntityView,
  prEntityStoreId,
  prViewProject,
} from '../entity-views.js';
import type { ResourceQuery } from '../registry.js';
import type { ResourceCacheConnection, ResourceConnectionReason } from '../types.js';

import type { CacheMetricsController } from './metrics.js';
import type { CacheNotifier } from './notifications.js';
import type { StoreLifecycleController } from './store-lifecycle.js';
import {
  type CacheState,
  canPersist,
  EVICTION_CODES,
  type QueryEntry,
  queryError,
  type ReadReply,
} from './types.js';

export interface EntityViewsController {
  entitySyncOn(): boolean;
  entityViews(): EntityView[];
  entityViewFor(query: ResourceQuery): EntityView | undefined;
  forgetEntityViews(): void;
  unverifyAll(): void;
  onConnectionTransition(
    next: ResourceCacheConnection,
    revoke: boolean,
    scopeChanged: boolean,
    authorityChanged: boolean,
    reason?: ResourceConnectionReason,
  ): void;
  readEntityView(entry: QueryEntry, view: EntityView, signal: AbortSignal): Promise<ReadReply>;
  refreshEntityView(view: EntityView): void;
  prepareDispose(deleting: boolean): void;
}

interface EntityViewsContext {
  state: CacheState;
  metrics: CacheMetricsController;
  notifier: CacheNotifier;
  lifecycle: StoreLifecycleController;
  entityPersist: EntityPersistScheduler;
  fetchEntry: (entry: QueryEntry, observedOnly: boolean) => Promise<void>;
}

/** Rows a previous session stored, loaded once per store before the view's first versions read. */
function hydrateEntityView(ctx: EntityViewsContext, view: EntityView): Promise<void> {
  const { state, lifecycle } = ctx;
  return hydrateEntityViewFromStore(view, {
    getStore: () => state.store,
    getStoreVersion: () => state.storeVersion,
    getOwnerVersion: () => state.hydrationOwnerVersion,
    getGeneration: () => state.entityViewGeneration,
    isDisposed: () => state.disposed,
    recoverStore: (error, failed) => lifecycle.recoverStore(error, failed),
  });
}

/** An entity view after one sync: pages publish their rows as they land. */
async function readEntityViewImpl(
  ctx: EntityViewsContext,
  entry: QueryEntry,
  view: EntityView,
  signal: AbortSignal,
): Promise<ReadReply> {
  const { state, metrics, notifier, lifecycle, entityPersist } = ctx;
  // What a full read put on screen is the newest this client holds: it seeds an empty view,
  // and the listing alone says which rows have gone. Stored rows fill a view nothing seeded.
  view.seed(entry.state.data);
  if (!view.held) await hydrateEntityView(ctx, view);
  // The read was cancelled while the store answered (a new connection): it sends nothing.
  if (signal.aborted) {
    throw Object.assign(new Error('Entity view read superseded'), {
      code: 'RESOURCE_READ_SUPERSEDED',
    });
  }
  let requested = false;
  const publishPage = (done: number, total: number) => {
    const partial = view.answer();
    entry.state = {
      ...entry.state,
      ...(partial ? { data: partial.data } : {}),
      catchUpProgress: { done, total },
    };
    notifier.notify(entry);
  };
  try {
    await view.sync(async (params, readSignal) => {
      requested = true;
      return (await metrics.request<unknown>(entry.query.method, params, readSignal)).data;
    }, publishPage);
  } catch (error) {
    if (EVICTION_CODES.has(queryError(error).code)) {
      const evictingStore = state.store;
      entityPersist.cancel(view);
      view.clear();
      void lifecycle.updateStore(
        evictingStore,
        () => evictingStore === state.store && !evictingStore.deleted,
        () => evictingStore.deleteQuery(view.storeId),
        false,
      );
    }
    throw error;
  } finally {
    if (entry.state.catchUpProgress !== undefined) {
      entry.state = { ...entry.state, catchUpProgress: undefined };
    }
  }
  entityPersist.schedule(view, requested);
  const answer = view.answer();
  if (!answer) return metrics.request(entry.query.method, entry.query.params, signal);
  return {
    data: answer.data,
    resourceState: buildAppliedRevisionStamp(
      state.connection.capabilities?.resourceChanges?.epoch,
      entry.query.dependencies,
      state.revisions,
    ),
    ...(answer.current ? {} : { incomplete: true }),
    ...(requested ? {} : { assembled: true }),
    observedAt: Date.now(),
  };
}

/** A notification changed an entity view: reassemble it now; a read follows only if needed. */
function refreshEntityViewImpl(ctx: EntityViewsContext, view: EntityView): void {
  const { state, fetchEntry } = ctx;
  for (const entry of state.entries.values()) {
    if (!view.serves(entry.query)) continue;
    entry.dirty = true;
    if (!entry.listeners.size) {
      // Nobody observes it now: it is stale until someone does, and reassembled then.
      if (entry.state.status === 'ready') entry.state = { ...entry.state, status: 'stale' };
      continue;
    }
    if (entry.queued) continue;
    entry.queued = true;
    queueMicrotask(() => {
      entry.queued = false;
      // Pushed changes are not paced: assembling them costs no read.
      if (entry.listeners.size && state.usable && !state.disposed) void fetchEntry(entry, false);
    });
  }
}

/**
 * Entity sync (ADR-071 Amendment 4): fleet.status and each pr.list scope are answered from
 * entity collections when the gateway advertises entitySync. Rows outlive a connection; their
 * listing is verified by a versions read on every connection before the view is current.
 */
export function createEntityViewsController(
  state: CacheState,
  metrics: CacheMetricsController,
  notifier: CacheNotifier,
  lifecycle: StoreLifecycleController,
  fetchEntry: (entry: QueryEntry, observedOnly: boolean) => Promise<void>,
): EntityViewsController {
  const fleetView = createFleetEntityView();
  const prViews = new Map<string, EntityView>();
  const entitySyncOn = () => state.connection.capabilities?.resourceChanges?.entitySync === true;
  const entityViews = () => [fleetView, ...prViews.values()];

  const entityPersist = createEntityPersistScheduler({
    debounceMs: state.options.entityPersistDebounceMs,
    getStore: () => state.store,
    getStoreVersion: () => state.storeVersion,
    canPersist: () => canPersist(state.connection),
    isDisposed: () => state.disposed,
    isFlushing: () => state.entityFlush,
    updateStore: (target, current, update) => lifecycle.updateStore(target, current, update),
  });
  const ctx: EntityViewsContext = {
    state,
    metrics,
    notifier,
    lifecycle,
    entityPersist,
    fetchEntry,
  };

  function forgetEntityViews(): void {
    state.entityViewGeneration++;
    entityPersist.cancel();
    for (const view of entityViews()) view.clear();
    prViews.clear();
  }

  function unverifyAll(): void {
    for (const view of entityViews()) view.unverify();
  }

  return {
    entitySyncOn,
    entityViews,
    entityViewFor(query) {
      if (!entitySyncOn()) return undefined;
      if (fleetView.serves(query)) return fleetView;
      const scope = prViewProject(query);
      const collectionKey = query.dependencies.find((key) => key.family === 'upstream');
      if (!scope || !collectionKey) return undefined;
      const storeId = prEntityStoreId(scope.project);
      let view = prViews.get(storeId);
      if (!view) {
        view = createPREntityView(scope.project, collectionKey);
        prViews.set(storeId, view);
      }
      return view;
    },
    forgetEntityViews,
    unverifyAll,
    onConnectionTransition(next, revoke, scopeChanged, authorityChanged, reason) {
      // A new connection or epoch: rows stay displayed, unverified until a versions read. A gateway
      // without entity sync replaces the screen with full reads, which a view held from before
      // would be older than: the next entity sync starts from what is displayed then.
      if (next.connected && next.capabilities?.resourceChanges?.entitySync !== true) {
        forgetEntityViews();
        return;
      }
      if (
        !revoke &&
        !scopeChanged &&
        !authorityChanged &&
        (!next.connected || next.foreground === false || reason === 'background')
      ) {
        entityPersist.flush();
      }
      unverifyAll();
    },
    readEntityView: (entry, view, signal) => readEntityViewImpl(ctx, entry, view, signal),
    refreshEntityView: (view) => refreshEntityViewImpl(ctx, view),
    prepareDispose(deleting) {
      if (deleting) {
        entityPersist.cancel();
      } else {
        state.entityFlush = true;
        entityPersist.flush();
      }
    },
  };
}
