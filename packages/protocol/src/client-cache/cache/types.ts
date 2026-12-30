import { Methods } from '../../rpc/registry.js';
import type { RunListViewMode } from '../../runs/list-row.js';
import { ResourceCollectorAdmission } from '../collector-admission.js';
import {
  canonicalResourceJson,
  RESOURCE_REREAD_INTERVAL_MS,
  resourceKeyId,
  type ResourceReadStamp,
} from '../keys.js';
import type { ResourceQuery } from '../registry.js';
import { isRunListCollectionRead } from '../run-list-versions.js';
import {
  type ContentKey,
  createMemoryResourceStore,
  normalizeResourceStoreScope,
  type ResourceStore,
  type ResourceStoreMetadata,
  resourceStoreScopeId,
  type StoredResourceQuery,
} from '../store.js';
import type { ResourceSyncState } from '../sync-state.js';
import type {
  ResourceCacheConnection,
  ResourceCacheCoreOptions,
  ResourceConnectionReason,
  ResourceQueryError,
  ResourceQueryPlacement,
  ResourceQueryState,
  ResourceReadResult,
} from '../types.js';

export interface PendingRead {
  version: number;
  serial: number;
  controller: AbortController;
  promise: Promise<void>;
  /** Set only while every caller sharing this read is a prefetch. */
  prefetch?: ResourceQueryPlacement;
  /** Another caller joined, so the starting caller's abort no longer cancels the read. */
  shared?: boolean;
}

export interface AcceptedJson {
  data: unknown;
  bytes: number;
}

export interface QueryEntry {
  query: ResourceQuery;
  /** Canonical ids of `query.dependencies`, which every change notification is matched against. */
  dependencyIds: ReadonlySet<string>;
  state: ResourceQueryState;
  /** Last accepted value and its serialized size; a reply of another size cannot be identical. */
  acceptedJson?: AcceptedJson;
  metricSource?: 'memory' | 'stored' | 'network';
  listeners: Set<(state: ResourceQueryState) => void>;
  hydration: Promise<void>;
  hydrated: boolean;
  hydrationSerial: number;
  queued: boolean;
  serial: number;
  unknownGeneration: number;
  lastUsed: number;
  pending?: PendingRead;
  dirty: boolean;
  lastRequestedAt?: number;
  /** Failed reads since the last answer, and the earliest an automatic reread may follow them. */
  failures: number;
  retryAt?: number;
  /** How long after the last read the changes since it may wait; any unpaced key lifts it. */
  rereadFloor?: number;
  /** When this entry's whole snapshot was last handed to the store. */
  snapshotStoredAt?: number;
  readTimer?: ReturnType<typeof setTimeout>;
}

/** A read's reply; a run list view served from the collection carries the collection's time. */
export type ReadReply = ResourceReadResult<unknown> & {
  incomplete?: boolean;
  observedAt?: number;
  /** An entity view put together from what the client holds, without a request. */
  assembled?: boolean;
};

export const DELETION_REASONS = new Set<ResourceConnectionReason>([
  'sign-out',
  'principal-change',
  'credential-refused',
  'session-ended',
]);

export const EVICTION_CODES = new Set([
  'AUTH_FORBIDDEN',
  'AUTH_REQUIRED',
  'NOT_FOUND',
  'RUN_NOT_FOUND',
  'RESOURCE_NOT_FOUND',
  // drop.compare no longer vouches for this pair.
  'DROP_REVISION_STALE',
  'DROP_REVISION_CORRUPT',
]);

export const DEFAULT_CONTENT_BUDGET_BYTES = 500 * 1024 * 1024;
export const STARTUP_QUERY_BYTES = 8 * 1024 * 1024;

/**
 * A view assembled from pushed entities stores its whole snapshot at most this often; pushed row
 * merges are coalesced on a trailing debounce window. It is the floor a full read of the fleet rereads at.
 */
export const ENTITY_SNAPSHOT_INTERVAL_MS = RESOURCE_REREAD_INTERVAL_MS.slots ?? 10_000;

/**
 * The gateway refused the read: the resource is gone or not this principal's. The
 * cache evicts saved data on these; a network failure or timeout is not one.
 */
export function readRefused(error: ResourceQueryError | undefined): boolean {
  return Boolean(error && EVICTION_CODES.has(error.code));
}

export function queryError(error: unknown): ResourceQueryError {
  const code = error && typeof error === 'object' ? Reflect.get(error, 'code') : undefined;
  return {
    code: typeof code === 'string' ? code : 'READ_FAILED',
    message: error instanceof Error ? error.message : String(error),
  };
}

export function canPersist(connection: ResourceCacheConnection): boolean {
  return (
    connection.authMode === 'none' ||
    (typeof connection.scope.principalId === 'string' &&
      Number.isSafeInteger(connection.scope.principalGeneration) &&
      connection.scope.principalGeneration! >= 0)
  );
}

export function normalizeConnection(connection: ResourceCacheConnection): ResourceCacheConnection {
  const scope = normalizeResourceStoreScope(connection.scope);
  return {
    ...connection,
    scope:
      connection.authMode === 'none'
        ? { gatewayUrl: scope.gatewayUrl, profileId: scope.profileId }
        : scope,
  };
}

// Only the identity crosses the store seam, never a caller's other fields.
export const contentKey = ({ kind, id }: ContentKey): ContentKey => ({ kind, id });

export function profileId(connection: ResourceCacheConnection): string {
  return resourceStoreScopeId({
    gatewayUrl: connection.scope.gatewayUrl,
    profileId: connection.scope.profileId,
  });
}

/** The row view this client asks for. Offline, its saved rows are read as the view it prefers. */
export function runListRowView({ options, connection }: CacheState): RunListViewMode | undefined {
  const served = connection.capabilities?.resourceChanges;
  const tooOld = served && (served.summaryRows ?? 1) < (options.runListSummaryRevision ?? 1);
  return tooOld ? 'full' : options.runListRowView;
}

export function isRunListView(query: ResourceQuery): boolean {
  return query.method === Methods.RUN_LIST && !isRunListCollectionRead(query.params);
}

export function legacyChatHistoryId(query: ResourceQuery): string | undefined {
  return query.method === Methods.CHAT_ARCHIVE
    ? `chat.history:${canonicalResourceJson(query.params)}`
    : undefined;
}

export function stampCovers(
  entry: QueryEntry,
  stamp: ResourceReadStamp | undefined,
  epoch: string | undefined,
  revisions: ReadonlyMap<string, number>,
): boolean {
  if (!stamp || !Array.isArray(stamp.dependencies) || stamp.epoch !== epoch) return false;
  return entry.query.dependencies.every((key) => {
    const id = resourceKeyId(key);
    const covered = stamp.dependencies.find(
      (dependency) => resourceKeyId(dependency.key) === id,
    )?.revision;
    return (
      covered !== undefined && Number.isSafeInteger(covered) && covered >= (revisions.get(id) ?? 0)
    );
  });
}

export interface CacheState {
  options: ResourceCacheCoreOptions;
  store: ResourceStore;
  metadata: ResourceStoreMetadata | undefined;
  startupStore: ResourceStore | undefined;
  startupOwnerVersion: number;
  startupQueries: Map<string, StoredResourceQuery>;
  connection: ResourceCacheConnection;
  usable: boolean;
  disposed: boolean;
  conversationFlush: boolean;
  entityFlush: boolean;
  version: number;
  storeVersion: number;
  hydrationOwnerVersion: number;
  lastUsed: number;
  storageNotice: string | undefined;
  needsStore: boolean;
  deletionRequired: boolean;
  recoveryAttempted: boolean;
  failedWriteKey: string | undefined;
  barrier: Promise<void>;
  storeOpening: Promise<void>;
  entries: Map<string, QueryEntry>;
  revisions: Map<string, number>;
  syncListeners: Map<
    (state: ResourceSyncState) => void,
    ((query: ResourceQuery) => boolean) | undefined
  >;
  collectors: ResourceCollectorAdmission;
  retiringStore: boolean;
  retentionSweptStore: ResourceStore | undefined;
  entityViewGeneration: number;
}

export function createCacheState(options: ResourceCacheCoreOptions): CacheState {
  return {
    options,
    store: options.store ?? createMemoryResourceStore(),
    metadata: undefined,
    startupStore: undefined,
    startupOwnerVersion: -1,
    startupQueries: new Map(),
    connection: normalizeConnection(options.transport.getConnection()),
    usable: false,
    disposed: false,
    conversationFlush: false,
    entityFlush: false,
    version: 0,
    storeVersion: 0,
    hydrationOwnerVersion: 0,
    lastUsed: 0,
    storageNotice: undefined,
    needsStore: options.store === undefined && options.openStore !== undefined,
    deletionRequired: false,
    recoveryAttempted: false,
    failedWriteKey: undefined,
    barrier: Promise.resolve(),
    storeOpening: Promise.resolve(),
    entries: new Map(),
    revisions: new Map(),
    syncListeners: new Map(),
    collectors: new ResourceCollectorAdmission(options.transport),
    retiringStore: false,
    retentionSweptStore: undefined,
    entityViewGeneration: 0,
  };
}

export function updateCollectors(state: CacheState): void {
  state.collectors.update(
    { ...state.connection, foreground: state.usable && state.connection.foreground !== false },
    state.usable
      ? [...state.entries.values()]
          .filter((entry) => entry.listeners.size)
          .map((entry) => entry.query)
      : [],
  );
}
