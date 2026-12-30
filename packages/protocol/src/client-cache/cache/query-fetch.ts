import type {
  NativeSessionReadResult,
  NativeSessionTargetParams,
} from '../../rpc/native-session.js';
import type {
  NativeSessionListReply,
  NativeSessionListResult,
} from '../../rpc/native-session-list.js';
import { Methods } from '../../rpc/registry.js';
import type { WorkspaceIndexResult } from '../../rpc/workspace-index.js';
import type { NativeHistoryReader } from '../native-history-read.js';
import { readNativeSessionList } from '../native-session-list-query.js';
import type { ResourceStore } from '../store.js';
import type { ResourceQueryPlacement } from '../types.js';
import { isWorkspaceIndexMethod, readWorkspaceIndex } from '../workspace-index-query.js';

import type { EntityViewsController } from './entity-views.js';
import type { CacheMetricsController } from './metrics.js';
import type { CacheNotifier } from './notifications.js';
import {
  checkCapabilitySupport,
  computeRereadWait,
  handleQueryReadError,
  isPendingStale,
  joinPendingRead,
  validateSourceObservation,
} from './query-fetch-errors.js';
import { persistQueryResult, prepareQueryPersistence } from './query-persistence.js';
import type { ResidentContentCache } from './resident-content.js';
import type { RunListController } from './run-list.js';
import type { StoreLifecycleController } from './store-lifecycle.js';
import {
  type CacheState,
  isRunListView,
  type PendingRead,
  type QueryEntry,
  type ReadReply,
  runListRowView,
  stampCovers,
} from './types.js';

export interface QueryFetchController {
  schedule(entry: QueryEntry): void;
  fetchEntry(
    entry: QueryEntry,
    observedOnly?: boolean,
    placement?: ResourceQueryPlacement,
    signal?: AbortSignal,
  ): Promise<void>;
}

interface QueryFetchContext {
  state: CacheState;
  metrics: CacheMetricsController;
  resident: ResidentContentCache;
  notifier: CacheNotifier;
  lifecycle: StoreLifecycleController;
  entityViews: EntityViewsController;
  runList: RunListController;
  schedule(entry: QueryEntry): void;
}

function executeRead(
  ctx: QueryFetchContext,
  entry: QueryEntry,
  signal: AbortSignal,
): Promise<ReadReply> {
  const { state, metrics, entityViews, runList } = ctx;
  const fromRunList =
    isRunListView(entry.query) &&
    state.connection.capabilities?.resourceChanges?.versionLists === true;
  const entityView = entityViews.entityViewFor(entry.query);
  if (entityView) return entityViews.readEntityView(entry, entityView, signal);
  if (fromRunList) return runList.readRunListView(entry, signal);
  if (isWorkspaceIndexMethod(entry.query.method)) {
    const held = entry.state.data as WorkspaceIndexResult | undefined;
    const request = (params: unknown) =>
      metrics.request<WorkspaceIndexResult>(entry.query.method, params, signal);
    // An unchanged list keeps the one already stored; only its age moved.
    return readWorkspaceIndex(entry.query.params, held, request).then((reply) =>
      reply.data === held ? { ...reply, assembled: true } : reply,
    );
  }
  if (entry.query.method === Methods.NATIVE_SESSION_LIST) {
    const held = entry.state.data as NativeSessionListResult | undefined;
    const request = (params: unknown) =>
      metrics.request<NativeSessionListReply>(Methods.NATIVE_SESSION_LIST, params, signal);
    // As above: an unchanged list keeps the one already stored.
    return readNativeSessionList(entry.query.params, held, request).then((reply) =>
      reply.data === held ? { ...reply, assembled: true } : reply,
    );
  }
  if (entry.query.method === Methods.NATIVE_SESSION_READ) {
    const target = entry.query.params as NativeSessionTargetParams;
    const previous = entry.state.data as NativeSessionReadResult | undefined;
    const request: NativeHistoryReader = (params, readSignal) =>
      metrics.request<NativeSessionReadResult>(Methods.NATIVE_SESSION_READ, params, readSignal);
    const source = state.options.conversationRuntime;
    const runtime = source.current();
    return runtime
      ? runtime.readHistory(target, previous, request, signal)
      : source.load().then((loaded) => loaded.readHistory(target, previous, request, signal));
  }
  if (
    entry.query.method === Methods.RUN_LIST &&
    runListRowView(state) === 'summary' &&
    entry.query.params &&
    typeof entry.query.params === 'object' &&
    Reflect.get(entry.query.params, 'view') === undefined
  ) {
    return metrics.request(
      entry.query.method,
      { ...(entry.query.params as Record<string, unknown>), view: 'summary' },
      signal,
    );
  }
  return metrics.request(entry.query.method, entry.query.params, signal);
}

function acceptReadReply(
  ctx: QueryFetchContext,
  entry: QueryEntry,
  reply: ReadReply,
  pending: PendingRead,
  unknownGeneration: number,
  writingStore: ResourceStore,
  writingIncarnation: number,
): Promise<void> | undefined {
  const { state, resident, notifier, lifecycle } = ctx;
  const caps = state.connection.capabilities?.resourceChanges;
  const supported = entry.query.live && caps?.version === 1;
  const covered =
    supported &&
    stampCovers(entry, reply.resourceState, caps?.epoch, state.revisions) &&
    (!entry.query.collector || state.collectors.has(entry.query)) &&
    entry.unknownGeneration === unknownGeneration &&
    // A view is current only once every listed run is held at its listed version.
    !reply.incomplete;
  const observedAt = reply.observedAt ?? Date.now();
  const sourceObservation = validateSourceObservation(entry, reply.data);
  entry.metricSource = 'network';
  const previousData = entry.state.data;
  entry.state = {
    status: covered
      ? sourceObservation && sourceObservation.status !== 'ready'
        ? 'stale'
        : 'ready'
      : supported
        ? 'stale'
        : 'unsupported',
    data: reply.data,
    observedAt,
    resourceState: reply.resourceState,
    ...(sourceObservation ? { sourceObservation, error: sourceObservation.error } : {}),
    ...(!reply.resourceState && supported
      ? {
          error: {
            code: 'RESOURCE_STATE_MISSING',
            message: 'The gateway read supplied no resource revision stamp.',
          },
        }
      : {}),
  };
  // Only a real intervening invalidation needs a follow-up; missing metadata is not a retry loop.
  entry.dirty = supported && !covered && entry.dirty;
  entry.failures = 0;
  entry.retryAt = undefined;
  entry.lastUsed = ++state.lastUsed;
  const { persistResult, saved } = prepareQueryPersistence(
    state,
    entry,
    reply,
    observedAt,
    previousData,
    pending,
  );
  const acceptedData = entry.state.data;
  notifier.notify(entry);
  // A snapshot someone observes is opened, whoever started the read.
  const prefetched = entry.listeners.size ? undefined : pending.prefetch;
  return persistResult
    ? persistQueryResult(state, resident, lifecycle, {
        entry,
        saved,
        observedAt,
        acceptedData,
        writingStore,
        writingIncarnation,
        prefetched,
      })
    : undefined;
}

function startPendingRead(
  ctx: QueryFetchContext,
  entry: QueryEntry,
  observedOnly: boolean,
  prefetch: ResourceQueryPlacement | undefined,
): PendingRead {
  const { state, metrics, notifier, lifecycle } = ctx;
  notifier.cancelScheduledRead(entry);
  const pending: PendingRead = {
    version: state.version,
    serial: ++entry.serial,
    controller: new AbortController(),
    promise: Promise.resolve(),
    prefetch,
  };
  entry.pending = pending;
  const refreshStarted = metrics.recorder?.clock();
  const refreshEpoch = metrics.recorder?.epoch;
  const blocking = entry.state.data === undefined;
  metrics.setReadContext(pending.controller.signal, { identity: entry, blocking });
  entry.dirty = false;
  entry.rereadFloor = undefined;
  const unknownGeneration = entry.unknownGeneration;
  const nextStatus = entry.state.data === undefined ? 'loading' : entry.state.status;
  const nextError = entry.state.data === undefined ? undefined : entry.state.error;
  if (
    entry.state.data === undefined ||
    entry.state.status !== nextStatus ||
    entry.state.error !== nextError
  ) {
    entry.state = {
      ...entry.state,
      status: nextStatus,
      // A cold connected retry can show loading; saved data keeps its last
      // failure visible until a successful read replaces that observation.
      error: nextError,
    };
    notifier.notify(entry);
  }
  pending.promise = (async () => {
    try {
      if (
        state.disposed ||
        pending.version !== state.version ||
        pending.controller.signal.aborted
      ) {
        return;
      }
      if (entry.query.collector) {
        await state.collectors.require(entry.query, !observedOnly);
        if (
          state.disposed ||
          pending.version !== state.version ||
          pending.controller.signal.aborted
        ) {
          return;
        }
      }
      entry.lastRequestedAt = performance.now();
      const reply = await executeRead(ctx, entry, pending.controller.signal);
      if (isPendingStale(state, pending, entry, true)) return;
      const persistPromise = acceptReadReply(
        ctx,
        entry,
        reply,
        pending,
        unknownGeneration,
        state.store,
        state.storeVersion,
      );
      if (persistPromise) await persistPromise;
      if (state.store.persistent && entry.query.method === Methods.RUN_LIST) {
        ctx.runList.recordFallbackTargets(reply.data);
      }
    } catch (error) {
      const eviction = handleQueryReadError(state, notifier, lifecycle, entry, error, pending);
      if (eviction) {
        await eviction;
        if (!isPendingStale(state, pending, entry)) notifier.notify(entry);
      }
    } finally {
      metrics.recordRefreshDuration(entry, blocking, refreshStarted, refreshEpoch);
      if (entry.pending === pending) {
        entry.pending = undefined;
        if (entry.dirty && entry.listeners.size && state.usable) ctx.schedule(entry);
        notifier.prune((error, failed) => lifecycle.recoverStore(error, failed));
      }
    }
  })();
  return pending;
}

async function fetchEntryImpl(
  ctx: QueryFetchContext,
  entry: QueryEntry,
  observedOnly = false,
  placement?: ResourceQueryPlacement,
  signal?: AbortSignal,
): Promise<void> {
  const { state, notifier } = ctx;
  const prefetch = placement?.origin === 'prefetch' ? placement : undefined;
  await state.barrier;
  if (signal?.aborted) return;
  await entry.hydration;
  if (
    signal?.aborted ||
    state.disposed ||
    !state.usable ||
    state.entries.get(entry.query.id) !== entry ||
    (observedOnly && !entry.listeners.size)
  ) {
    return;
  }
  if (!checkCapabilitySupport(state, entry, notifier)) return;
  if (entry.pending?.version === state.version) {
    joinPendingRead(entry.pending, prefetch);
    return entry.pending.promise;
  }
  const wait = computeRereadWait(entry);
  if (observedOnly && wait > 0) {
    // A slow read's follow-up can finish just before the next producer notice.
    // Coalesce that automatic read too, rather than exceeding the family's bound.
    // The wait only shortens until the next read, so the timer follows the latest one.
    notifier.cancelScheduledRead(entry);
    entry.readTimer = setTimeout(() => {
      entry.readTimer = undefined;
      if (entry.dirty || entry.state.status !== 'ready') ctx.schedule(entry);
    }, wait);
    return;
  }
  const pending = startPendingRead(ctx, entry, observedOnly, prefetch);
  if (signal) {
    // A read only this caller wants stops with it: no response is written after the abort.
    const cancel = () => {
      if (entry.pending === pending && !pending.shared && !entry.listeners.size) {
        notifier.invalidate(entry);
      }
    };
    signal.addEventListener('abort', cancel, { once: true });
    void pending.promise.finally(() => signal.removeEventListener('abort', cancel));
  }
  return pending.promise;
}

export function createQueryFetcher(
  state: CacheState,
  metrics: CacheMetricsController,
  resident: ResidentContentCache,
  notifier: CacheNotifier,
  lifecycle: StoreLifecycleController,
  entityViews: EntityViewsController,
  runList: RunListController,
): QueryFetchController {
  const ctx: QueryFetchContext = {
    state,
    metrics,
    resident,
    notifier,
    lifecycle,
    entityViews,
    runList,
    schedule(entry) {
      if (entry.queued || state.disposed) return;
      entry.queued = true;
      queueMicrotask(() => {
        entry.queued = false;
        if (entry.listeners.size && state.usable && !state.disposed) {
          void fetchEntryImpl(ctx, entry, true);
        }
      });
    },
  };

  return {
    schedule: ctx.schedule,
    fetchEntry: (entry, observedOnly, placement, signal) =>
      fetchEntryImpl(ctx, entry, observedOnly, placement, signal),
  };
}
