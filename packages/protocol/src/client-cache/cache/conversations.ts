import type { NativeSessionTargetParams } from '../../rpc/native-session.js';
import { Methods } from '../../rpc/registry.js';
import { canonicalResourceJson } from '../keys.js';
import {
  createNativeConversationCache,
  NATIVE_CONVERSATION_STORAGE_PREFIX,
  type NativeConversationSnapshot,
  nativeConversationStorageId,
} from '../native-conversation.js';
import {
  nativeHistoryParams,
  nativeHistoryQuery,
  type NativeHistorySnapshot,
  nativeHistoryStorageId,
  storedNativeHistoryMatches,
} from '../native-history.js';
import { readNativeHistory } from '../native-history-read.js';
import { utf8ByteLength } from '../store.js';

import type { ContentStoreController } from './content-store.js';
import type {
  NativeConversationRuntime,
  NativeConversationRuntimeSource,
  NativeConversationsController,
} from './conversation-runtime.js';
import type { CacheMetricsController } from './metrics.js';
import type { CacheNotifier } from './notifications.js';
import type { StoreLifecycleController } from './store-lifecycle.js';
import { type CacheState, canPersist } from './types.js';

function loadConversationSnapshot(
  state: CacheState,
  contentStore: ContentStoreController,
  target: NativeSessionTargetParams,
) {
  return contentStore.readStoredContent(async (source) => {
    const saved = await source.getQuery<NativeConversationSnapshot>(
      nativeConversationStorageId(target),
    );
    if (saved?.data) return { snapshot: saved.data, observedAt: saved.observedAt };
    // Old cached native facts have no host cursor. They remain readable offline,
    // but cannot grant action authority or request replay before a live reset.
    const legacyId = nativeHistoryStorageId(
      nativeHistoryQuery(target, state.connection.scope.principalId ?? ''),
    );
    const previous = await source.getQuery<NativeHistorySnapshot>(legacyId);
    if (!previous || !storedNativeHistoryMatches(target, previous.data)) return undefined;
    return {
      snapshot: {
        ...previous.data,
        historyBefore: 0,
        truncated: false,
        retainedBytes: previous.data.events.reduce(
          (total, event) => total + utf8ByteLength(JSON.stringify(event)),
          0,
        ),
      },
      observedAt: previous.observedAt,
    };
  });
}

async function saveConversationSnapshot(
  state: CacheState,
  lifecycle: StoreLifecycleController,
  conversationDenials: Map<string, number>,
  target: NativeSessionTargetParams,
  snapshot: NativeConversationSnapshot,
  observedAt: number | undefined,
): Promise<void> {
  const id = nativeConversationStorageId(target);
  const denial = conversationDenials.get(id);
  const owner = state.hydrationOwnerVersion;
  await state.barrier;
  if (
    (state.disposed && !state.conversationFlush) ||
    owner !== state.hydrationOwnerVersion ||
    denial !== conversationDenials.get(id) ||
    !canPersist(state.connection)
  ) {
    return;
  }
  const writingStore = state.store;
  const incarnation = state.storeVersion;
  const current = () =>
    (!state.disposed || state.conversationFlush) &&
    owner === state.hydrationOwnerVersion &&
    denial === conversationDenials.get(id) &&
    incarnation === state.storeVersion &&
    writingStore === state.store &&
    !writingStore.deleted;
  const serialized = JSON.stringify(snapshot);
  const bytes = utf8ByteLength(serialized);
  if (bytes > 1024 * 1024) return;
  await lifecycle.updateStore(writingStore, current, async () => {
    const rows = (await writingStore.listQueries())
      .filter((row) => row.id.startsWith(NATIVE_CONVERSATION_STORAGE_PREFIX) && row.id !== id)
      .sort((a, b) => b.observedAt - a.observedAt);
    for (const row of rows.slice(9)) {
      if (!current()) return;
      await writingStore.deleteQuery(row.id);
    }
    if (current()) {
      await writingStore.putQuery({
        id,
        data: snapshot,
        serializedData: serialized,
        bytes,
        observedAt: observedAt ?? Date.now(),
        accessedAt: Date.now(),
      });
    }
  });
}

function forgetConversationSnapshot(
  state: CacheState,
  notifier: CacheNotifier,
  lifecycle: StoreLifecycleController,
  conversationDenials: Map<string, number>,
  target: NativeSessionTargetParams,
): Promise<void> {
  const id = nativeConversationStorageId(target);
  // Invalidate saves already awaiting a barrier or a cross-tab write lock.
  conversationDenials.set(id, (conversationDenials.get(id) ?? 0) + 1);
  const deletingStore = state.store;
  const incarnation = state.storeVersion;
  // Enqueue an accepted refusal before any observer can close the profile.
  // Privacy deletion bypasses cross-tab budget admission, as generic refusals do.
  const deleting = lifecycle.updateStore(
    deletingStore,
    () =>
      deletingStore === state.store && incarnation === state.storeVersion && !deletingStore.deleted,
    async () => {
      await deletingStore.deleteQuery(nativeConversationStorageId(target));
      const legacyId = nativeHistoryStorageId(
        nativeHistoryQuery(target, state.connection.scope.principalId ?? ''),
      );
      const previous = await deletingStore.getQuery(legacyId);
      if (previous && storedNativeHistoryMatches(target, previous.data)) {
        await deletingStore.deleteQuery(legacyId);
      }
    },
    false,
  );
  const wanted = canonicalResourceJson(nativeHistoryParams(target));
  for (const entry of state.entries.values()) {
    if (
      entry.query.method === Methods.NATIVE_SESSION_READ &&
      canonicalResourceJson(nativeHistoryParams(entry.query.params)) === wanted
    ) {
      notifier.invalidate(entry, true);
      notifier.notify(entry);
    }
  }
  return deleting;
}

function createConversationsController(
  state: CacheState,
  metrics: CacheMetricsController,
  notifier: CacheNotifier,
  lifecycle: StoreLifecycleController,
  contentStore: ContentStoreController,
): NativeConversationsController {
  const conversationDenials = new Map<string, number>();

  return createNativeConversationCache(
    state.options.transport.conversations,
    {
      load: (target) => loadConversationSnapshot(state, contentStore, target),
      save: (target, snapshot, observedAt) =>
        saveConversationSnapshot(
          state,
          lifecycle,
          conversationDenials,
          target,
          snapshot,
          observedAt,
        ),
      forget: (target) =>
        forgetConversationSnapshot(state, notifier, lifecycle, conversationDenials, target),
    },
    () => state.connection,
    {
      performance: metrics.recorder,
      afterPaint: state.options.afterPaint,
      deltaNotifyCoalesceMs: state.options.deltaNotifyCoalesceMs,
    },
  );
}

/** Reads, streams and stores native conversations for a resource cache. */
export const nativeConversationRuntime: NativeConversationRuntime = {
  createConversations: createConversationsController,
  readHistory: readNativeHistory,
};

/** The runtime for clients that ship it with the cache. */
export const bundledConversationRuntime: NativeConversationRuntimeSource = {
  current: () => nativeConversationRuntime,
  load: () => Promise.resolve(nativeConversationRuntime),
};
