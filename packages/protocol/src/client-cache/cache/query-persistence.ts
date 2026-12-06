import { Methods } from '../../rpc/registry.js';
import { isEntityStoreId } from '../entity-views.js';
import { nativeHistoryStorageId } from '../native-history.js';
import { RUN_LIST_COLLECTION_ID } from '../run-list-versions.js';
import { type ResourceStore, type StoredResourceQuery, utf8ByteLength } from '../store.js';
import type { ResourceQueryPlacement } from '../types.js';
import { isUpstreamStoredQuery } from '../upstream-retention.js';
import { workspaceRetentionEvictions } from '../workspace-retention.js';

import type { ResidentContentCache } from './resident-content.js';
import type { StoreLifecycleController } from './store-lifecycle.js';
import {
  type CacheState,
  canPersist,
  DEFAULT_CONTENT_BUDGET_BYTES,
  ENTITY_SNAPSHOT_INTERVAL_MS,
  legacyChatHistoryId,
  type PendingRead,
  type QueryEntry,
  type ReadReply,
} from './types.js';

export interface PreparedQueryPersistence {
  persistResult: boolean;
  saved: StoredResourceQuery | undefined;
}

export function prepareQueryPersistence(
  state: CacheState,
  entry: QueryEntry,
  reply: ReadReply,
  observedAt: number,
  previousData: unknown,
  pending: PendingRead,
): PreparedQueryPersistence {
  // Version-list views are derived from the run collection, which is stored on its own.
  // A view assembled from pushed entities already stored the rows that changed; its whole
  // snapshot follows no more often than a full read would have been reread.
  const paced =
    reply.assembled === true &&
    Date.now() - (entry.snapshotStoredAt ?? 0) < ENTITY_SNAPSHOT_INTERVAL_MS;
  const persistResult =
    entry.query.persisted &&
    canPersist(state.connection) &&
    reply.incomplete === undefined &&
    !paced;
  if (persistResult) entry.snapshotStoredAt = Date.now();
  const persistedPayload = persistResult
    ? entry.query.persistedData
      ? entry.query.persistedData(reply.data)
      : reply.data
    : undefined;
  const serialized = persistResult ? JSON.stringify(persistedPayload) : undefined;
  const bytes = serialized === undefined ? 0 : utf8ByteLength(serialized);
  if (!entry.query.persistedData && serialized !== undefined && bytes <= entry.query.maxBytes) {
    if (
      entry.acceptedJson &&
      entry.acceptedJson.data === previousData &&
      entry.acceptedJson.json === serialized
    ) {
      entry.state = { ...entry.state, data: previousData };
    }
    entry.acceptedJson = { data: entry.state.data, json: serialized };
  } else {
    entry.acceptedJson = undefined;
  }
  const retention = entry.query.retention;
  const saved: StoredResourceQuery | undefined =
    serialized !== undefined &&
    bytes <= entry.query.maxBytes &&
    (entry.listeners.size > 0 || bytes <= (pending.prefetch?.maxStoredBytes ?? Infinity)) &&
    (!retention || bytes <= retention.maxBytes)
      ? {
          id: nativeHistoryStorageId(entry.query),
          data: persistedPayload,
          serializedData: serialized,
          observedAt,
          accessedAt: Date.now(),
          bytes,
        }
      : undefined;
  return { persistResult, saved };
}

async function applyWorkspaceRetention(
  state: CacheState,
  resident: ResidentContentCache,
  writingStore: ResourceStore,
  entry: QueryEntry,
  saved: StoredResourceQuery,
  prefetched: ResourceQueryPlacement | undefined,
  current: () => boolean,
): Promise<StoredResourceQuery | undefined> {
  const stored = await writingStore.listQueries();
  const previous = stored.find((value) => value.id === saved.id);
  // A prefetch write evicts only what prefetch may evict, even when it refreshes a
  // snapshot the user opened; that row stays opened. Gate outranks run.
  const write: StoredResourceQuery = prefetched
    ? {
        ...saved,
        origin: 'prefetch',
        cohort: previous?.cohort === 'gate' ? 'gate' : (prefetched.cohort ?? 'run'),
      }
    : saved;
  const row = !previous || previous.origin === 'prefetch' ? write : saved;
  const victims = workspaceRetentionEvictions(
    entry.query,
    write,
    stored,
    state.options.contentBudgetBytes ?? DEFAULT_CONTENT_BUDGET_BYTES,
    await writingStore.listContent(),
  );
  if (!current()) return undefined;
  if (!victims) {
    if (!prefetched) await writingStore.deleteQuery(saved.id);
    return undefined;
  }
  for (const id of victims.queries) {
    await writingStore.deleteQuery(id);
    if (!current()) return undefined;
  }
  for (const key of victims.content) {
    await resident.removeStoredContent(writingStore, key);
    if (!current()) return undefined;
  }
  return row;
}

async function applyCohortRetention(
  state: CacheState,
  writingStore: ResourceStore,
  entry: QueryEntry,
  saved: StoredResourceQuery,
  retention: NonNullable<QueryEntry['query']['retention']>,
  current: () => boolean,
): Promise<boolean> {
  const previous = (await writingStore.listQueries())
    .filter(
      (value) =>
        value.id !== saved.id &&
        // The run collection is bounded by its own body budget, never by its views.
        value.id !== RUN_LIST_COLLECTION_ID &&
        // Entity rows are bounded by their collection, never by its views.
        !isEntityStoreId(value.id) &&
        (retention.cohort === 'upstream'
          ? isUpstreamStoredQuery(value.id)
          : value.id.startsWith(`${entry.query.method}:`)),
    )
    .sort(
      (a, b) =>
        (entry.query.method === Methods.RUN_GET
          ? (a.accessedAt ?? a.observedAt) - (b.accessedAt ?? b.observedAt)
          : a.observedAt - b.observedAt) ||
        (state.entries.get(a.id)?.lastUsed ?? 0) - (state.entries.get(b.id)?.lastUsed ?? 0),
    );
  if (!current()) return false;
  let count = previous.length + 1;
  let total = previous.reduce((sum, value) => sum + value.bytes, saved.bytes);
  for (const oldest of previous) {
    if (count <= retention.maxEntries && total <= retention.maxBytes) break;
    await writingStore.deleteQuery(oldest.id);
    if (!current()) return false;
    count--;
    total -= oldest.bytes;
  }
  return true;
}

export function persistQueryResult(
  state: CacheState,
  resident: ResidentContentCache,
  lifecycle: StoreLifecycleController,
  params: {
    entry: QueryEntry;
    saved: StoredResourceQuery | undefined;
    observedAt: number;
    acceptedData: unknown;
    writingStore: ResourceStore;
    writingIncarnation: number;
    prefetched: ResourceQueryPlacement | undefined;
  },
): Promise<void> | undefined {
  const { entry, saved, observedAt, acceptedData, writingStore, writingIncarnation, prefetched } =
    params;
  // This reply is already accepted. A transport pause may make it stale
  // without changing its owner or value. Authority changes clear data
  // synchronously; a newer accepted reply replaces its data or timestamp.
  const current = () =>
    !state.disposed &&
    state.entries.get(entry.query.id) === entry &&
    entry.state.data === acceptedData &&
    entry.state.observedAt === observedAt &&
    writingIncarnation === state.storeVersion &&
    writingStore === state.store &&
    !writingStore.deleted;
  if (!current()) return undefined;
  const retention = entry.query.retention;
  return lifecycle.updateStore(
    writingStore,
    current,
    async () => {
      // Prefetch never removes a row it could not replace, including one the user opened.
      if (!saved) {
        if (!prefetched) await writingStore.deleteQuery(nativeHistoryStorageId(entry.query));
        return;
      }
      let row: StoredResourceQuery | undefined = saved;
      if (retention?.cohort === 'workspace') {
        row = await applyWorkspaceRetention(
          state,
          resident,
          writingStore,
          entry,
          saved,
          prefetched,
          current,
        );
        if (!row) return;
      } else if (retention) {
        const ok = await applyCohortRetention(
          state,
          writingStore,
          entry,
          saved,
          retention,
          current,
        );
        if (!ok) return;
      }
      if (!current()) return;
      await writingStore.putQuery(row);
      if (current()) lifecycle.confirmPersistentWrite(writingStore, row.id);
      const legacyId = legacyChatHistoryId(entry.query);
      if (legacyId && current()) await writingStore.deleteQuery(legacyId);
    },
    true,
    nativeHistoryStorageId(entry.query),
  );
}
