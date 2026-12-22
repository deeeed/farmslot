import { Methods } from '../../rpc/registry.js';
import { RESOURCE_PUBLISH_INTERVAL_MS, RESOURCE_RETRY_MAX_WAIT_MS } from '../keys.js';
import { nativeHistoryStorageId } from '../native-history-query.js';
import type { ResourceQueryError, ResourceQueryPlacement } from '../types.js';

import type { CacheNotifier } from './notifications.js';
import type { StoreLifecycleController } from './store-lifecycle.js';
import {
  type CacheState,
  EVICTION_CODES,
  legacyChatHistoryId,
  type PendingRead,
  type QueryEntry,
  queryError,
} from './types.js';

export function joinPendingRead(
  pending: PendingRead,
  prefetch: ResourceQueryPlacement | undefined,
): void {
  pending.shared = true;
  // Any caller that is not a prefetch makes the shared read an opened one.
  const shared = pending.prefetch;
  pending.prefetch =
    shared && prefetch
      ? {
          origin: 'prefetch',
          cohort: shared.cohort === 'gate' ? 'gate' : prefetch.cohort,
          maxStoredBytes: Math.min(
            shared.maxStoredBytes ?? Infinity,
            prefetch.maxStoredBytes ?? Infinity,
          ),
        }
      : undefined;
}

export function computeRereadWait(entry: QueryEntry): number {
  // A read already wanted for another reason (an observer, a failed read, an unpaced change) is
  // not held back by slot changes that come after it.
  entry.rereadFloor ??= 0;
  const interval = entry.query.dependencies.reduce(
    (maximum, key) => Math.max(maximum, RESOURCE_PUBLISH_INTERVAL_MS[key.family] ?? 0),
    entry.rereadFloor,
  );
  return Math.max(
    interval - (performance.now() - (entry.lastRequestedAt ?? -Infinity)),
    (entry.retryAt ?? -Infinity) - performance.now(),
  );
}

export function isPendingStale(
  state: CacheState,
  pending: PendingRead,
  entry: QueryEntry,
  checkStoreDeleted = false,
): boolean {
  return (
    state.disposed ||
    (checkStoreDeleted && state.store.deleted) ||
    pending.version !== state.version ||
    pending.serial !== entry.serial ||
    pending.controller.signal.aborted
  );
}

export function checkCapabilitySupport(
  state: CacheState,
  entry: QueryEntry,
  notifier: CacheNotifier,
): boolean {
  const caps = state.connection.capabilities?.resourceChanges;
  if (entry.query.requiresWorkspaceRead && caps?.workspaceReads !== 1) {
    entry.state = {
      ...entry.state,
      status: 'unsupported',
      error: {
        code: 'RESOURCE_OBSERVATION_UNSUPPORTED',
        message: 'This gateway cannot observe mutable workspace sources.',
      },
    };
    entry.dirty = false;
    notifier.notify(entry);
    return false;
  }
  if (entry.query.requiresObservedRead && caps?.observedReads !== 1) {
    entry.state = {
      ...entry.state,
      status: 'unsupported',
      error: {
        code: 'RESOURCE_OBSERVATION_UNSUPPORTED',
        message: 'This gateway does not verify node observation admission.',
      },
    };
    entry.dirty = false;
    notifier.notify(entry);
    return false;
  }
  return true;
}

export function validateSourceObservation(entry: QueryEntry, data: unknown) {
  // `null` is an explicit non-upstream answer: its status follows coverage, with no source time.
  const sourceObservation = entry.query.sourceObservation?.(data);
  if (entry.query.sourceObservation && sourceObservation === undefined) {
    throw Object.assign(new Error('The gateway supplied no upstream source observation.'), {
      code: 'RESOURCE_SOURCE_STATE_MISSING',
    });
  }
  if (
    sourceObservation &&
    sourceObservation.observedAt === undefined &&
    entry.state.sourceObservation?.observedAt !== undefined
  ) {
    throw Object.assign(
      new Error(
        sourceObservation.error?.message ?? 'The gateway has not observed an upstream value.',
      ),
      {
        code: sourceObservation.error?.code ?? 'UPSTREAM_UNOBSERVED',
      },
    );
  }
  return sourceObservation;
}

function startRefusedEntryEviction(
  state: CacheState,
  notifier: CacheNotifier,
  lifecycle: StoreLifecycleController,
  entry: QueryEntry,
  failure: ResourceQueryError,
): Promise<void> | undefined {
  const evictingStore = state.store;
  const evictingIncarnation = state.storeVersion;
  entry.acceptedJson = undefined;
  entry.state = { status: 'error', error: failure };
  // Commit an accepted refusal before a listener queues its profile's close.
  const eviction = lifecycle.updateStore(
    evictingStore,
    () =>
      evictingStore === state.store &&
      evictingIncarnation === state.storeVersion &&
      !evictingStore.deleted,
    async () => {
      await evictingStore.deleteQuery(nativeHistoryStorageId(entry.query));
      const legacyId = legacyChatHistoryId(entry.query);
      if (legacyId) await evictingStore.deleteQuery(legacyId);
    },
    // Refusals must not wait for another tab's admission lock before enqueueing deletion.
    false,
  );
  notifier.notify(entry);
  // An authorization refusal settles its callers in the reply's own task, so a prefetch
  // stops before a store callback can release another read. The eviction is queued.
  if (failure.code === 'AUTH_FORBIDDEN' || failure.code === 'AUTH_REQUIRED') return undefined;
  return eviction;
}

/**
 * Handles a failed read synchronously and returns the pending eviction promise only when the
 * caller must await store eviction before notifying again and releasing `entry.pending`.
 */
export function handleQueryReadError(
  state: CacheState,
  notifier: CacheNotifier,
  lifecycle: StoreLifecycleController,
  entry: QueryEntry,
  error: unknown,
  pending: PendingRead,
): Promise<void> | undefined {
  if (isPendingStale(state, pending, entry)) return undefined;
  const failure = queryError(error);
  // A gateway too slow to answer may still be working on the read, so asking again at once
  // piles the same work up there. The wait starts at the failed read's length and doubles.
  const failedAt = performance.now();
  entry.retryAt =
    failedAt +
    Math.min(
      (failedAt - (entry.lastRequestedAt ?? failedAt)) * 2 ** entry.failures++,
      RESOURCE_RETRY_MAX_WAIT_MS,
    );
  // An intervening write still needs one read after failed I/O. Terminal
  // refusals retire that work; an unchanged failed source never retries.
  entry.dirty &&=
    !EVICTION_CODES.has(failure.code) && failure.code !== 'RESOURCE_OBSERVATION_UNSUPPORTED';
  // A healthy source can supersede the first page before this reader has an interest.
  // Keep one paced reread even when its change notice could not reach this reader yet.
  entry.dirty ||=
    entry.query.method === Methods.NATIVE_SESSION_READ &&
    failure.code === 'RESOURCE_OBSERVATION_CHANGED';
  if (EVICTION_CODES.has(failure.code)) {
    return startRefusedEntryEviction(state, notifier, lifecycle, entry, failure);
  }
  entry.state = {
    ...entry.state,
    status:
      failure.code === 'RESOURCE_OBSERVATION_UNSUPPORTED'
        ? 'unsupported'
        : entry.state.data === undefined
          ? 'error'
          : 'stale',
    error: failure,
  };
  notifier.notify(entry);
  return undefined;
}
