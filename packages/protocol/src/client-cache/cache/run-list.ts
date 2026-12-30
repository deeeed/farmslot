import { Methods } from '../../rpc/registry.js';
import type { RunGetResult, RunListParams, RunListResult } from '../../rpc/run.js';
import { runListVersion } from '../../runs/list-version.js';
import { type ResourceQuery, resourceQuery } from '../registry.js';
import { createRunDetailSync, type RunDetailTarget, runDetailTarget } from '../run-details.js';
import {
  RUN_LIST_COLLECTION_ID,
  RunListCollection,
  runListSummaryFlags,
} from '../run-list-versions.js';
import type { ResourceStore, StoredResourceQuery, StoredResourceRows } from '../store.js';
import type { ResourceQueryPlacement, ResourceQueryState } from '../types.js';

import type { ContentStoreController } from './content-store.js';
import type { CacheMetricsController } from './metrics.js';
import type { StoreLifecycleController } from './store-lifecycle.js';
import {
  type CacheState,
  canPersist,
  EVICTION_CODES,
  isRunListView,
  type QueryEntry,
  queryError,
  type ReadReply,
  runListRowView,
  stampCovers,
} from './types.js';

export interface RunListController {
  refreshDetailTargets(): void;
  forgetRunList(): void;
  abortRunList(): void;
  resetDetailSync(): void;
  hydrateFromRows(rows: StoredResourceRows): void;
  storedRunListView(
    query: ResourceQuery,
    readingStore: ResourceStore,
  ): Promise<StoredResourceQuery | undefined>;
  heldRunListView(query: ResourceQuery): StoredResourceQuery | undefined;
  readRunListView(entry: QueryEntry, signal: AbortSignal): Promise<ReadReply>;
  recordFallbackTargets(replyData: unknown): void;
  projections(): ReturnType<RunListCollection['projections']>;
}

interface RunListContext {
  state: CacheState;
  metrics: CacheMetricsController;
  lifecycle: StoreLifecycleController;
  runList: RunListCollection;
  fallbackDetailTargets: Map<string, RunDetailTarget>;
  forgetRunList(): void;
  refreshDetailTargets(): void;
}

function heldRunListViewImpl(
  runList: RunListCollection,
  query: ResourceQuery,
): StoredResourceQuery | undefined {
  const data = runList.view(query.params as RunListParams);
  return data && runList.observedAt !== undefined
    ? { id: query.id, data, observedAt: runList.observedAt, bytes: 0 }
    : undefined;
}

/** Summary flags every observed view needs, so one versions read serves them all. */
function collectRunListFlags(state: CacheState): ReturnType<typeof runListSummaryFlags> {
  const flags: ReturnType<typeof runListSummaryFlags> = {};
  for (const entry of state.entries.values()) {
    if (entry.listeners.size && isRunListView(entry.query)) {
      Object.assign(flags, runListSummaryFlags(entry.query.params as RunListParams));
    }
  }
  return flags;
}

/** Version lists rules 3-5: a view of the shared collection after its one shared refresh. */
async function readRunListViewImpl(
  ctx: RunListContext,
  entry: QueryEntry,
  signal: AbortSignal,
): Promise<ReadReply> {
  const { state, metrics, lifecycle, runList } = ctx;
  const params = entry.query.params as RunListParams;
  const flags = collectRunListFlags(state);
  const epoch = state.connection.capabilities?.resourceChanges?.epoch;
  try {
    // A new view of a current collection needs no read: no runs change since its version reply.
    if (
      !runList.complete ||
      !runList.serves(flags) ||
      !stampCovers(entry, runList.resourceState, epoch, state.revisions)
    ) {
      const refreshingStore = state.store;
      const incarnation = state.storeVersion;
      await runList.refresh(flags);
      // Earlier pages cannot prove that the failed later page can be stored.
      // Confirm only a complete refresh that never switched its store.
      if (
        state.store === refreshingStore &&
        state.storeVersion === incarnation &&
        runList.complete
      ) {
        lifecycle.confirmPersistentWrite(refreshingStore, RUN_LIST_COLLECTION_ID);
      }
    }
  } catch (error) {
    // A refused collection read evicts the stored collection, like every refused read.
    if (EVICTION_CODES.has(queryError(error).code)) {
      const evictingStore = state.store;
      ctx.forgetRunList();
      void lifecycle.updateStore(
        evictingStore,
        () => evictingStore === state.store && !evictingStore.deleted,
        () => evictingStore.deleteQuery(RUN_LIST_COLLECTION_ID),
        // Queue one-statement refusal evictions before their callers settle.
        false,
      );
    }
    throw error;
  }
  const data = runList.view(params);
  // A view is a projection of the collection, so it was observed when the collection was.
  if (data) {
    return {
      data,
      resourceState: runList.resourceState,
      incomplete: !runList.complete,
      observedAt: runList.observedAt,
    };
  }
  // A view whose summaries the version reply cannot answer keeps its own full read.
  const requestParams =
    runListRowView(state) === 'summary' && params.view === undefined
      ? { ...params, view: 'summary' as const }
      : params;
  return metrics.request<RunListResult>(Methods.RUN_LIST, requestParams, signal);
}

function recordFallbackTargetsImpl(ctx: RunListContext, replyData: unknown): void {
  const listed = replyData as RunListResult;
  if (Array.isArray(listed.runs)) {
    for (const run of listed.runs) {
      // A slim row (it carries the gateway's evidenceSummary) hashes to no version the
      // gateway serves: its version comes only from the version list, and until that is
      // held its detail is not treated as changed. An older gateway's trimmed full row is
      // the version basis itself, so it keeps the derived version. Trim markers cannot
      // tell the two apart: trimRunForList rows carry payloadTrimmed too.
      if (run.evidenceSummary !== undefined) {
        ctx.fallbackDetailTargets.delete(run.id);
        continue;
      }
      ctx.fallbackDetailTargets.set(run.id, runDetailTarget(run, runListVersion(run)));
    }
  }
  ctx.refreshDetailTargets();
}

function createDetailSyncAdapter(
  state: CacheState,
  lifecycle: StoreLifecycleController,
  contentStore: ContentStoreController,
  retryQuery: <T>(
    query: ResourceQuery<T>,
    placement?: ResourceQueryPlacement,
    signal?: AbortSignal,
  ) => Promise<ResourceQueryState<T>>,
) {
  return createRunDetailSync({
    connection: () => state.connection,
    list: async () =>
      (await contentStore.readStoredContent((target) => target.listQueries())) ?? [],
    stored: (runId) =>
      contentStore.readStoredContent((target) =>
        target.getQuery<RunGetResult>(resourceQuery(Methods.RUN_GET, { runId }).id),
      ),
    touch: async (runId) => {
      const target = state.store;
      const ownerVersion = state.hydrationOwnerVersion;
      await lifecycle.updateStore(
        target,
        () =>
          target === state.store && !target.deleted && ownerVersion === state.hydrationOwnerVersion,
        () =>
          target.touchQuery?.(resourceQuery(Methods.RUN_GET, { runId }).id, Date.now()) ??
          Promise.resolve(),
      );
    },
    fetch: (runId, maxStoredBytes, signal) =>
      retryQuery<RunGetResult>(
        resourceQuery(Methods.RUN_GET, { runId }),
        { origin: 'prefetch', cohort: 'run', maxStoredBytes },
        signal,
      ),
    onError: (error) =>
      state.options.onStorageNotice?.(
        `Background run details could not sync: ${queryError(error).message}`,
      ),
  });
}

/** Version lists: one shared run collection answers every run.list view and feeds detail sync. */
export function createRunListController(
  state: CacheState,
  metrics: CacheMetricsController,
  lifecycle: StoreLifecycleController,
  contentStore: ContentStoreController,
  retryQuery: <T>(
    query: ResourceQuery<T>,
    placement?: ResourceQueryPlacement,
    signal?: AbortSignal,
  ) => Promise<ResourceQueryState<T>>,
): RunListController {
  const runList = new RunListCollection({
    request: (params, signal) => metrics.request<RunListResult>(Methods.RUN_LIST, params, signal),
    persist: (merge) => {
      const writingStore = state.store;
      const incarnation = state.storeVersion;
      if (!writingStore.mergeRows || !canPersist(state.connection)) return Promise.resolve();
      const current = () =>
        !state.disposed &&
        writingStore === state.store &&
        incarnation === state.storeVersion &&
        !writingStore.deleted;
      return lifecycle.updateStore(
        writingStore,
        current,
        () => writingStore.mergeRows!(RUN_LIST_COLLECTION_ID, merge),
        true,
        RUN_LIST_COLLECTION_ID,
      );
    },
    maxBodyBytes: resourceQuery(Methods.RUN_LIST).maxBytes,
    // Read each time: it follows the connected gateway.
    get rowView() {
      return runListRowView(state);
    },
  });

  let runListLoad: { store: ResourceStore; promise: Promise<void> } | undefined;
  const fallbackDetailTargets = new Map<string, RunDetailTarget>();
  const detailSync = createDetailSyncAdapter(state, lifecycle, contentStore, retryQuery);

  function refreshDetailTargets(): void {
    const versioned = runList.detailTargets();
    detailSync.setTargets(
      state.store.persistent && state.usable
        ? runList.held
          ? versioned
          : [...fallbackDetailTargets.values()]
        : [],
    );
  }

  function forgetRunList(): void {
    runList.clear();
    runListLoad = undefined;
    fallbackDetailTargets.clear();
    detailSync.reset();
  }

  const ctx: RunListContext = {
    state,
    metrics,
    lifecycle,
    runList,
    fallbackDetailTargets,
    forgetRunList,
    refreshDetailTargets,
  };

  return {
    refreshDetailTargets,
    forgetRunList,
    abortRunList: () => runList.abort(),
    resetDetailSync: () => detailSync.reset(),
    hydrateFromRows: (rows) => runList.hydrate(rows),
    async storedRunListView(query, readingStore) {
      if (!runList.held && readingStore.getRows) {
        if (runListLoad?.store !== readingStore) {
          runListLoad = {
            store: readingStore,
            promise: readingStore.getRows(RUN_LIST_COLLECTION_ID).then((stored) => {
              if (state.store === readingStore && !readingStore.deleted) runList.hydrate(stored);
            }),
          };
        }
        await runListLoad.promise;
      }
      return heldRunListViewImpl(runList, query);
    },
    heldRunListView: (query) => heldRunListViewImpl(runList, query),
    readRunListView: (entry, signal) => readRunListViewImpl(ctx, entry, signal),
    recordFallbackTargets: (replyData) => recordFallbackTargetsImpl(ctx, replyData),
    projections: () => runList.projections(),
  };
}
