import {
  createMemoryResourceStore,
  type ResourceStoreMetadata,
  resourceStoreScopeId,
  sameResourceAuthority,
} from '../store.js';
import type { ResourceCacheConnection, ResourceConnectionReason } from '../types.js';
import { upstreamRetentionEvictions } from '../upstream-retention.js';

import type { NativeConversationsController } from './conversations.js';
import type { EntityViewsController } from './entity-views.js';
import type { CacheMetricsController } from './metrics.js';
import type { CacheNotifier } from './notifications.js';
import type { QueryFetchController } from './query-fetch.js';
import type { ResidentContentCache } from './resident-content.js';
import type { RunListController } from './run-list.js';
import type { StoreLifecycleController } from './store-lifecycle.js';
import {
  type CacheState,
  canPersist,
  DELETION_REASONS,
  normalizeConnection,
  profileId,
  queryError,
  updateCollectors,
} from './types.js';

interface ConnectionContext {
  state: CacheState;
  metrics: CacheMetricsController;
  resident: ResidentContentCache;
  notifier: CacheNotifier;
  lifecycle: StoreLifecycleController;
  entityViews: EntityViewsController;
  runList: RunListController;
  conversations: NativeConversationsController;
  fetcher: QueryFetchController;
}

function fenceConnectionTransition(
  ctx: ConnectionContext,
  next: ResourceCacheConnection,
  revoke: boolean,
  scopeChanged: boolean,
  authorityChanged: boolean,
  reason?: ResourceConnectionReason,
): number {
  const { state, metrics, resident, notifier, entityViews, runList, conversations } = ctx;
  const ticket = ++state.version;
  state.recoveryAttempted = false;
  state.failedWriteKey = undefined;
  runList.abortRunList();
  entityViews.onConnectionTransition(next, revoke, scopeChanged, authorityChanged, reason);
  // Stored facts belong to an owner, not a socket attempt. Fence a revoked
  // owner's pending I/O synchronously, before queued deletion can run.
  const ownerChanged = revoke || scopeChanged || authorityChanged;
  if (ownerChanged) {
    metrics.recorder?.resetScope();
    resident.clear();
    state.hydrationOwnerVersion++;
    runList.forgetRunList();
    entityViews.forgetEntityViews();
  }
  state.connection = next;
  conversations.connectionChanged(ownerChanged);
  state.usable = false;
  runList.refreshDetailTargets();
  updateCollectors(state);
  state.revisions.clear();
  for (const entry of state.entries.values()) {
    entry.lastRequestedAt = undefined;
    entry.retryAt = undefined;
    notifier.invalidate(entry, ownerChanged);
  }
  return ticket;
}

async function retireCurrentStore(ctx: ConnectionContext, deleteData: boolean): Promise<void> {
  const { state, resident, notifier, lifecycle, entityViews, runList } = ctx;
  resident.clear();
  state.storeVersion++;
  runList.forgetRunList();
  entityViews.forgetEntityViews();
  for (const entry of state.entries.values()) notifier.invalidate(entry, true);
  if (deleteData) {
    state.deletionRequired = true;
    state.retiringStore = true;
    try {
      await state.store.deleteAll();
    } finally {
      state.retiringStore = false;
    }
    state.deletionRequired = false;
  }
  await state.store.close();
  lifecycle.replaceStore(createMemoryResourceStore());
  state.metadata = undefined;
  state.needsStore = true;
}

function classifyStoreRetirement(
  state: CacheState,
  next: ResourceCacheConnection,
  revoke: boolean,
): { retire: boolean; deleteData: boolean } {
  const meta = state.metadata;
  const storedScopeChanged =
    meta !== undefined && resourceStoreScopeId(meta.scope) !== resourceStoreScopeId(next.scope);
  const storedAuthorityChanged =
    meta !== undefined &&
    next.authority !== undefined &&
    !sameResourceAuthority(meta.authority, next.authority);
  const previousProfile = meta
    ? resourceStoreScopeId({ gatewayUrl: meta.scope.gatewayUrl, profileId: meta.scope.profileId })
    : undefined;
  const switchingProfile =
    !revoke && previousProfile !== undefined && previousProfile !== profileId(next);
  const authorityTransition =
    (next.connected || next.authority !== undefined) &&
    (storedScopeChanged || storedAuthorityChanged);
  const retire =
    revoke ||
    state.deletionRequired ||
    state.store.deleted ||
    switchingProfile ||
    authorityTransition;
  // Switching profiles retains the old profile's store; revoked authority deletes it.
  const deleteData = !switchingProfile || revoke || state.deletionRequired;
  return { retire, deleteData };
}

async function openAndPersistMetadata(
  ctx: ConnectionContext,
  next: ResourceCacheConnection,
  nextMetadata: ResourceStoreMetadata | undefined,
  revoke: boolean,
): Promise<void> {
  const { state, lifecycle } = ctx;
  if (!nextMetadata || revoke) return;
  if (state.needsStore && (next.connected || (!state.metadata && canPersist(next)))) {
    await lifecycle.openFreshStore(nextMetadata, next);
  }
  if (!next.connected) return;
  state.metadata = nextMetadata;
  try {
    await state.store.setMetadata(state.metadata);
  } catch (error) {
    await lifecycle.recoverStore(error);
  }
}

async function reconcileStoreAuthority(
  ctx: ConnectionContext,
  next: ResourceCacheConnection,
  revoke: boolean,
): Promise<void> {
  const { state, notifier, lifecycle } = ctx;
  if (!state.metadata) {
    try {
      state.metadata = await state.store.getMetadata();
    } catch (error) {
      await lifecycle.recoverStore(error);
    }
  }
  const { retire, deleteData } = classifyStoreRetirement(state, next, revoke);
  if (retire) await retireCurrentStore(ctx, deleteData);
  if (next.connected && state.store.persistent && !canPersist(next)) {
    await state.store.close();
    lifecycle.replaceStore(createMemoryResourceStore());
    for (const entry of state.entries.values()) notifier.invalidate(entry, true);
  }
  const nextMetadata = next.authority
    ? { scope: next.scope, authority: next.authority }
    : undefined;
  await openAndPersistMetadata(ctx, next, nextMetadata, revoke);
}

async function sweepUpstreamRetention(ctx: ConnectionContext): Promise<void> {
  const { state, lifecycle } = ctx;
  if (!state.store.persistent || state.retentionSweptStore === state.store) return;
  const target = state.store;
  try {
    await lifecycle.withStoreWriteLock(target, async () => {
      for (const id of upstreamRetentionEvictions(await target.listQueries())) {
        await target.deleteQuery(id);
      }
      state.retentionSweptStore = target;
    });
  } catch (error) {
    await lifecycle.recoverStore(error, target);
  }
}

function markStoreScopeFailed(ctx: ConnectionContext, error: unknown): void {
  // An authority deletion failure must not admit reads or render the old principal's data.
  const { state, notifier } = ctx;
  state.usable = false;
  updateCollectors(state);
  for (const entry of state.entries.values()) {
    entry.state = {
      status: 'error',
      error: { ...queryError(error), code: 'STORE_SCOPE_FAILED' },
    };
    notifier.notify(entry);
  }
}

export function createConnectionChangeHandler(
  state: CacheState,
  metrics: CacheMetricsController,
  resident: ResidentContentCache,
  notifier: CacheNotifier,
  lifecycle: StoreLifecycleController,
  entityViews: EntityViewsController,
  runList: RunListController,
  conversations: NativeConversationsController,
  fetcher: QueryFetchController,
): (input: ResourceCacheConnection, reason?: ResourceConnectionReason) => void {
  const ctx: ConnectionContext = {
    state,
    metrics,
    resident,
    notifier,
    lifecycle,
    entityViews,
    runList,
    conversations,
    fetcher,
  };

  return function changedConnection(
    input: ResourceCacheConnection,
    reason?: ResourceConnectionReason,
  ): void {
    if (state.disposed) return;
    const next = normalizeConnection(input);
    const revoke = reason !== undefined && DELETION_REASONS.has(reason);
    const previousScope = state.connection.connected
      ? state.connection.scope
      : (state.metadata?.scope ?? state.connection.scope);
    const previousAuthority = state.connection.authority ?? state.metadata?.authority;
    const scopeChanged = resourceStoreScopeId(previousScope) !== resourceStoreScopeId(next.scope);
    const authorityChanged = Boolean(
      previousAuthority &&
      next.authority &&
      !sameResourceAuthority(previousAuthority, next.authority),
    );
    if (
      state.usable &&
      next.connected &&
      next.foreground !== false &&
      state.connection.id === next.id &&
      !scopeChanged &&
      !authorityChanged &&
      !revoke
    ) {
      if (state.connection.metered !== next.metered) {
        state.connection = { ...state.connection, metered: next.metered };
        runList.refreshDetailTargets();
      }
      return;
    }
    const ticket = fenceConnectionTransition(
      ctx,
      next,
      revoke,
      scopeChanged,
      authorityChanged,
      reason,
    );
    state.barrier = state.barrier
      .then(async () => {
        // Process every authority transition in order, even if a newer connect is queued.
        // In particular, reconnect must never skip an earlier sign-out deletion.
        await reconcileStoreAuthority(ctx, next, revoke);
        await sweepUpstreamRetention(ctx);
        if (state.disposed || ticket !== state.version) return;
        if (!revoke && canPersist(next)) await lifecycle.warmStoredQueries();
        if (state.disposed || ticket !== state.version) return;
        state.usable = next.connected && next.foreground !== false && !revoke;
        notifier.notifySync();
        runList.refreshDetailTargets();
        updateCollectors(state);
        if (state.usable) for (const entry of state.entries.values()) fetcher.schedule(entry);
      })
      .catch((error: unknown) => markStoreScopeFailed(ctx, error));
  };
}
