import { Methods } from '../../rpc/registry.js';
import { FLEET_ENTITY_STORE_ID, isEntityStoreId } from '../entity-views.js';
import { nativeHistoryStorageId } from '../native-history-query.js';
import { RESOURCE_QUERY_DEFINITIONS, type ResourceQueryDefinition } from '../registry.js';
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

const cohortPrefixCache = new Map<string, readonly string[]>();
function cohortPrefixes(cohort: string): readonly string[] {
  let prefixes = cohortPrefixCache.get(cohort);
  if (!prefixes) {
    prefixes = Object.entries(RESOURCE_QUERY_DEFINITIONS)
      .filter(([, def]) => (def as ResourceQueryDefinition).retention?.cohort === cohort)
      .map(([method]) => `${method}:`);
    cohortPrefixCache.set(cohort, prefixes);
  }
  return prefixes;
}

/**
 * Deterministic 64-bit fingerprint (dual independent 32-bit FNV-1a passes) plus lengths.
 * Preserves duplicate-payload reference reuse without retaining multi-MB serialized JSON strings.
 */
export function fingerprintSerializedJson(serialized: string, byteLength: number): string {
  let hi = 0x811c9dc5;
  let lo = 0x050c5d1f;
  const length = serialized.length;
  for (let i = 0; i < length; i++) {
    const code = serialized.charCodeAt(i);
    hi = Math.imul(Math.imul(hi ^ (code & 0xff), 0x01000193) ^ (code >>> 8), 0x01000193);
    lo = Math.imul(
      Math.imul(lo ^ ((code ^ i) & 0xff), 0x01000193) ^ (code >>> 8) ^ ((i >>> 8) & 0xff),
      0x01000193,
    );
  }
  return `${hi >>> 0}:${lo >>> 0}:${byteLength}:${length}`;
}

function updateAcceptedFingerprint(
  entry: QueryEntry,
  previousData: unknown,
  serialized: string | undefined,
  bytes: number,
): void {
  if (entry.query.persistedData || serialized === undefined || bytes > entry.query.maxBytes) {
    entry.acceptedJson = undefined;
    return;
  }
  const fp = fingerprintSerializedJson(serialized, bytes);
  if (
    entry.acceptedJson &&
    entry.acceptedJson.data === previousData &&
    entry.acceptedJson.fp === fp
  ) {
    entry.state = { ...entry.state, data: previousData };
  }
  entry.acceptedJson = { data: entry.state.data, fp };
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
  updateAcceptedFingerprint(entry, previousData, serialized, bytes);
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

function resolveWorkspacePlacement(
  saved: StoredResourceQuery,
  previous: { origin?: string; cohort?: string } | undefined,
  prefetched: ResourceQueryPlacement | undefined,
): { write: StoredResourceQuery; row: StoredResourceQuery } {
  // A prefetch write evicts only what prefetch may evict, even when it refreshes a
  // snapshot the user opened; that row stays opened. Gate outranks run.
  const write: StoredResourceQuery = prefetched
    ? {
        ...saved,
        origin: 'prefetch',
        cohort: previous?.cohort === 'gate' ? 'gate' : (prefetched.cohort ?? 'run'),
      }
    : saved;
  return { write, row: !previous || previous.origin === 'prefetch' ? write : saved };
}

async function tryFastWorkspaceRetention(
  writingStore: ResourceStore,
  entry: QueryEntry,
  saved: StoredResourceQuery,
  prefetched: ResourceQueryPlacement | undefined,
  budget: number,
  current: () => boolean,
): Promise<{ handled: boolean; row?: StoredResourceQuery }> {
  const retention = entry.query.retention;
  if (
    retention?.cohort !== 'workspace' ||
    !writingStore.queryCohortStats ||
    (prefetched && !writingStore.getQueryInfo)
  ) {
    return { handled: false };
  }
  const [totals, stats, previous] = await Promise.all([
    writingStore.byteTotals(),
    writingStore.queryCohortStats({
      prefixes: cohortPrefixes('workspace'),
      excludeIds: [saved.id],
    }),
    prefetched ? writingStore.getQueryInfo!(saved.id) : Promise.resolve(undefined),
  ]);
  if (!current()) return { handled: true, row: undefined };
  const { write, row } = resolveWorkspacePlacement(saved, previous, prefetched);
  const limit = write.origin === 'prefetch' ? budget / 2 : budget;
  if (
    stats.count + 1 <= retention.maxEntries &&
    totals.content + stats.bytes + write.bytes <= limit
  ) {
    return { handled: true, row };
  }
  return { handled: false };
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
  const budget = state.options.contentBudgetBytes ?? DEFAULT_CONTENT_BUDGET_BYTES;
  const fast = await tryFastWorkspaceRetention(
    writingStore,
    entry,
    saved,
    prefetched,
    budget,
    current,
  );
  if (fast.handled) return fast.row;
  const stored = await writingStore.listQueries();
  const previous = stored.find((value) => value.id === saved.id);
  const { write, row } = resolveWorkspacePlacement(saved, previous, prefetched);
  const victims = workspaceRetentionEvictions(
    entry.query,
    write,
    stored,
    budget,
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

const PR_ENTITY_SUFFIX_FILTER = {
  prefix: `${Methods.PR_LIST}:`,
  suffix: '"versions":true}',
} as const;

async function applyCohortRetention(
  state: CacheState,
  writingStore: ResourceStore,
  entry: QueryEntry,
  saved: StoredResourceQuery,
  retention: NonNullable<QueryEntry['query']['retention']>,
  current: () => boolean,
): Promise<boolean> {
  // Fast path: skip full listQueries scan and sorting when cohort count and bytes fit within caps.
  if (writingStore.queryCohortStats) {
    const prefixes =
      retention.cohort === 'upstream' ? cohortPrefixes('upstream') : [`${entry.query.method}:`];
    const stats = await writingStore.queryCohortStats({
      prefixes,
      excludeIds: [saved.id, RUN_LIST_COLLECTION_ID, FLEET_ENTITY_STORE_ID],
      ...(retention.cohort === 'upstream' || entry.query.method === Methods.PR_LIST
        ? { excludePrefixSuffix: PR_ENTITY_SUFFIX_FILTER }
        : {}),
    });
    if (!current()) return false;
    if (
      stats.count + 1 <= retention.maxEntries &&
      stats.bytes + saved.bytes <= retention.maxBytes
    ) {
      return true;
    }
  }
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
