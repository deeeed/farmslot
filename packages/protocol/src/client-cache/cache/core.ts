import type { ResourceQuery } from '../registry.js';
import type {
  GatewayResourceCache,
  ResourceCacheCoreOptions,
  ResourceQueryPlacement,
  ResourceQueryState,
} from '../types.js';

import { createConnectionChangeHandler } from './connection-lifecycle.js';
import { createContentStore } from './content-store.js';
import { bindConversations, type ConversationsBinding } from './conversation-runtime.js';
import { createEntityViewsController, type EntityViewsController } from './entity-views.js';
import { createCacheMetrics } from './metrics.js';
import { createCacheNotifier } from './notifications.js';
import { createGatewayResourceCacheApi } from './observe.js';
import { createQueryFetcher, type QueryFetchController } from './query-fetch.js';
import { createQueryHydration, type QueryHydrationController } from './query-hydration.js';
import { createResidentContentCache } from './resident-content.js';
import { createResourceChangeHandler } from './resource-events.js';
import { createRunListController, type RunListController } from './run-list.js';
import { createStoreLifecycle, type StoreLifecycleHooks } from './store-lifecycle.js';
import { createCacheState } from './types.js';

interface RuntimeBindings {
  conversations?: ConversationsBinding;
  entityViews?: EntityViewsController;
  runList?: RunListController;
  hydration?: QueryHydrationController;
  fetcher?: QueryFetchController;
}

function buildLifecycleHooks(bindings: RuntimeBindings): StoreLifecycleHooks {
  return {
    onStoreDeletedNotifyConversations() {
      bindings.conversations?.connectionChanged(true, false);
    },
    onStoreDeletedForgetCollections() {
      bindings.runList?.forgetRunList();
      bindings.entityViews?.forgetEntityViews();
    },
    onStoreReplaced: () => bindings.runList?.resetDetailSync(),
    onStoreRecovered() {
      bindings.runList?.forgetRunList();
      bindings.entityViews?.forgetEntityViews();
    },
    hydrateEntry: (entry) => bindings.hydration?.hydrateEntry(entry),
    scheduleEntry: (entry) => bindings.fetcher?.schedule(entry),
    hydrateRunList: (rows) => bindings.runList?.hydrateFromRows(rows),
  };
}

/**
 * Experimental ADR-071 controller. It opens no sockets and never accepts a command. The caller
 * says where the conversation runtime comes from; createGatewayResourceCache bundles it.
 */
export function createResourceCacheCore(options: ResourceCacheCoreOptions): GatewayResourceCache {
  const state = createCacheState(options);
  const metrics = createCacheMetrics(state, options);
  const resident = createResidentContentCache(options.contentBudgetBytes);
  const notifier = createCacheNotifier(state);
  const bindings: RuntimeBindings = {};

  const lifecycle = createStoreLifecycle(state, resident, notifier, buildLifecycleHooks(bindings));
  const contentStore = createContentStore(state, resident, lifecycle);
  const entityViews = createEntityViewsController(
    state,
    metrics,
    notifier,
    lifecycle,
    (entry, observedOnly) => bindings.fetcher!.fetchEntry(entry, observedOnly),
  );
  bindings.entityViews = entityViews;

  const retryQuery = async <T>(
    query: ResourceQuery<T>,
    placement?: ResourceQueryPlacement,
    signal?: AbortSignal,
  ): Promise<ResourceQueryState<T>> => {
    if (state.disposed) throw new Error('Resource cache is disposed');
    const entry = bindings.hydration!.entryFor(query);
    await bindings.fetcher!.fetchEntry(entry, false, placement, signal);
    return entry.state as ResourceQueryState<T>;
  };

  const runList = createRunListController(state, metrics, lifecycle, contentStore, retryQuery);
  bindings.runList = runList;

  const conversations = bindConversations(options.conversationRuntime, (runtime) =>
    runtime.createConversations(state, metrics, notifier, lifecycle, contentStore),
  );
  bindings.conversations = conversations;

  const hydration = createQueryHydration(state, notifier, lifecycle, runList);
  bindings.hydration = hydration;

  const fetcher = createQueryFetcher(
    state,
    metrics,
    resident,
    notifier,
    lifecycle,
    entityViews,
    runList,
  );
  bindings.fetcher = fetcher;

  const changedConnection = createConnectionChangeHandler(
    state,
    metrics,
    resident,
    notifier,
    lifecycle,
    entityViews,
    runList,
    conversations,
    fetcher,
  );
  const changedResources = createResourceChangeHandler(
    state,
    notifier,
    entityViews,
    runList,
    conversations,
    fetcher,
  );

  // All runtime bindings above must be populated before attaching store/transport listeners.
  // Listen before any metadata hydration or query read can start.
  lifecycle.attach();
  const unsubscribeChanges = options.transport.onResourceChanged(changedResources);
  const unsubscribeConnection = options.transport.onConnectionChange(changedConnection);
  changedConnection(options.transport.getConnection());

  return createGatewayResourceCacheApi({
    state,
    metrics,
    resident,
    notifier,
    lifecycle,
    contentStore,
    entityViews,
    runList,
    conversations,
    hydration,
    fetcher,
    retryQuery,
    unsubscribeTransport() {
      unsubscribeChanges();
      unsubscribeConnection();
    },
  });
}
