import type { ReviewDiffSnapshot } from '../contracts/runs.js';
import type { PerformanceActionClass, PerformanceRecorder } from '../performance/index.js';
import type { GatewayAuthConnectResult, GatewayAuthMode } from '../rpc/auth.js';
import type { NativeConversationCursor } from '../rpc/native-session.js';
import type {
  ResourceObserversReplaceParams,
  ResourceObserversReplaceResult,
  UpstreamObservation,
} from '../rpc/resource-observers.js';
import type { RunListViewMode } from '../runs/list-row.js';
import type { RunListProjection } from '../runs/run-list-filter.js';
import type { ResourceChangedPayload } from '../transport/events.js';

import type { NativeConversationRuntimeSource } from './cache/conversation-runtime.js';
import type { ResourceKey, ResourceReadStamp } from './keys.js';
import type {
  NativeConversationCache,
  NativeConversationTransport,
} from './native-conversation.js';
import type { ResourceQuery, ResourceReadMethod } from './registry.js';
import type {
  ContentKey,
  ResourceContentCohort,
  ResourceContentOrigin,
  ResourceContentPlacement,
  ResourceStore,
  ResourceStoreAuthority,
  ResourceStoreMetadata,
  ResourceStoreScope,
} from './store.js';
import type { ResourceSyncState } from './sync-state.js';

export type ResourceQueryStatus = 'loading' | 'ready' | 'stale' | 'error' | 'unsupported';
export interface ResourceQueryError {
  code: string;
  message: string;
}
export interface ResourceQueryState<T = unknown> {
  status: ResourceQueryStatus;
  data?: T;
  observedAt?: number;
  sourceObservation?: UpstreamObservation;
  resourceState?: ResourceReadStamp;
  /** Authority is current only while the exact observation-only stream remains attached. */
  conversation?: NativeConversationCursor;
  error?: ResourceQueryError;
  storageNotice?: string;
  /**
   * Entity-sync catch-up progress. Set by EntityCollection while paging through the
   * ids-catch-up loop; cleared when done === total. Drives ResourceSyncState 'catch-up'.
   */
  catchUpProgress?: { done: number; total: number };
}

export interface ResourceReadResult<T> {
  data: T;
  resourceState?: ResourceReadStamp;
}
export interface ResourceReadOptions {
  signal?: AbortSignal;
  includeResourceState?: boolean;
  performanceClass?: PerformanceActionClass;
}
export interface ResourceCacheConnection {
  /** Transport connection identity, not the gateway epoch. Token refresh retains it. */
  id: number | string;
  connected: boolean;
  foreground?: boolean;
  /** Unknown cost is treated conservatively by automatic history-detail sync. */
  metered?: boolean;
  authMode: GatewayAuthMode;
  scope: ResourceStoreScope;
  authority?: ResourceStoreAuthority;
  capabilities?: GatewayAuthConnectResult['capabilities'];
}

export type ResourceConnectionReason =
  | 'network'
  | 'background'
  | 'access-token-expired'
  | 'token-refresh'
  | 'sign-out'
  | 'principal-change'
  | 'credential-refused'
  | 'session-ended'
  | 'profile-change';

export interface ResourceCacheTransport {
  readonly conversations?: NativeConversationTransport;
  readonly performance?: PerformanceRecorder;
  getConnection(): ResourceCacheConnection;
  onConnectionChange(
    listener: (connection: ResourceCacheConnection, reason?: ResourceConnectionReason) => void,
  ): () => void;
  onResourceChanged(listener: (payload: ResourceChangedPayload) => void): () => void;
  request<T>(
    method: ResourceReadMethod,
    params: unknown,
    signal: AbortSignal,
    performanceClass?: PerformanceActionClass,
  ): Promise<ResourceReadResult<T>>;
  replaceObservers?(
    params: ResourceObserversReplaceParams,
    signal: AbortSignal,
  ): Promise<ResourceObserversReplaceResult>;
  /** A changed epoch or broken change feed requires the transport's normal reconnect path. */
  resynchronize(): void;
}

export interface GatewayResourceCacheOptions {
  onStorageNotice?: (notice: string | undefined) => void;
  performance?: PerformanceRecorder;
  afterPaint?: (callback: () => void) => (() => void) | undefined;
  transport: ResourceCacheTransport;
  store?: ResourceStore;
  /** Reopens a fresh scoped incarnation after authority deletion or a profile switch. */
  openStore?: (metadata: ResourceStoreMetadata) => Promise<ResourceStore>;
  maxInactiveEntries?: number;
  /** Shared workspace/content budget supplied once by the platform owner. */
  contentBudgetBytes?: number;
  /** Coalescing window in ms for high-frequency native conversation delta notifications. */
  deltaNotifyCoalesceMs?: number;
  /** Trailing debounce window in ms for pushed entity-view persistence. Defaults to 1000ms. */
  entityPersistDebounceMs?: number;
  /** Optional `run.list` wire projection mode (`'summary'` reduces payload bytes on mobile clients). */
  runListRowView?: RunListViewMode;
  /** Reads full rows from a connected gateway whose summary rows are older than this revision. */
  runListSummaryRevision?: number;
}

export interface ResourceCacheCoreOptions extends GatewayResourceCacheOptions {
  /** Where the conversation runtime comes from, for a client that loads it on first use. */
  conversationRuntime: NativeConversationRuntimeSource;
}

/** Opaque: the connection, owner and store incarnation a content read started under. */
export interface ResourceContentWriteToken {
  readonly connectionId: number | string;
  readonly ownerVersion: number;
  readonly storeVersion: number;
}

export interface ResourceContentInput {
  key: ContentKey;
  data: Uint8Array;
  origin: ResourceContentOrigin;
  cohort: ResourceContentCohort;
  /** A diff's untracked-file manifest, which its `diffHash` fingerprints. */
  untrackedFiles?: ReviewDiffSnapshot['untrackedFiles'];
  /** Captured before the fetch; the write is refused if any part has changed since. */
  token?: ResourceContentWriteToken;
  /** Also finds the content by this name, such as a frozen review diff; the latest store wins. */
  alias?: string;
}

export interface ResourceContentRetain extends ResourceContentPlacement {
  token?: ResourceContentWriteToken;
}

export interface ResourceQueryPlacement extends ResourceContentPlacement {
  /** A background batch must not persist a reply larger than its remaining byte budget. */
  maxStoredBytes?: number;
}

export interface GatewayResourceCache {
  /** Sync status of the currently observed views. Optional for older test doubles. */
  observeSync?(
    listener: (state: ResourceSyncState) => void,
    match?: (query: ResourceQuery) => boolean,
  ): () => void;
  /** Absent while a client that loads the conversation runtime on first use has not loaded it. */
  readonly conversations?: NativeConversationCache;
  observe<T>(query: ResourceQuery<T>, listener: (state: ResourceQueryState<T>) => void): () => void;
  /**
   * Pure, side-effect-free snapshot lookup for `useSyncExternalStore`. Never creates an entry,
   * triggers hydration, mutates recency, or records read metrics. Optional for test doubles.
   */
  peek?<T>(query: ResourceQuery<T>): ResourceQueryState<T> | undefined;
  read<T>(query: ResourceQuery<T>): ResourceQueryState<T>;
  /** Waits only for local hydration, then refreshes in the background. Optional for test doubles. */
  readStored?<T>(query: ResourceQuery<T>, refresh?: boolean): Promise<ResourceQueryState<T>>;
  /**
   * A `prefetch` placement persists a workspace snapshot as prefetched content: it counts toward
   * the prefetch half of the budget and evicts only what prefetch may evict. A later read the user
   * observes, or a read without a placement, keeps it as opened. Once `signal` aborts, the read
   * is not sent, and a read no other caller or observer shares is cancelled without a result.
   */
  /**
   * Version lists: every live run's projection from the shared run collection, newest first.
   * Undefined without one, before the first versions read or a stored collection's hydrate.
   * Optional for test doubles; the shared cache always provides it.
   */
  runListProjections?(): readonly RunListProjection[] | undefined;
  /**
   * Whether a query someone observes declares a key `match` accepts, such as an open view of a
   * slot's workspace. Optional for test doubles; the shared cache always provides it.
   */
  observedKey?(match: (key: ResourceKey) => boolean): boolean;
  retry<T>(
    query: ResourceQuery<T>,
    placement?: ResourceQueryPlacement,
    signal?: AbortSignal,
  ): Promise<ResourceQueryState<T>>;
  /**
   * Like `retry`, but never joins a read already in flight, which may have sampled the resource
   * before the caller learned of a change: it reads once that read settles. Optional for test
   * doubles; the shared cache always provides it.
   */
  retryAfterPending?<T>(query: ResourceQuery<T>): Promise<ResourceQueryState<T>>;
  /** Presence for this owner, without loading the bytes or changing their recency. */
  hasContent(key: ContentKey): Promise<boolean>;
  /** Stored bytes for this owner, without changing their recency. */
  readContent(key: ContentKey): Promise<Uint8Array | undefined>;
  /** Stored bytes the user opened: refreshes recency and protects them from prefetch eviction. */
  openContent(key: ContentKey): Promise<Uint8Array | undefined>;
  /** An explicit refusal removes held bytes and their aliases. */
  forgetContent(key: ContentKey): Promise<void>;
  /** Bounded resident bytes for first paint. Never performs I/O or opens content. */
  peekContentByAlias?(alias: string): Uint8Array | undefined;
  readContentByAlias(alias: string): Promise<Uint8Array | undefined>;
  openContentByAlias(alias: string): Promise<Uint8Array | undefined>;
  /** Verifies, applies the caps and the shared budget, and returns false when refused. */
  storeContent(input: ResourceContentInput): Promise<boolean>;
  contentWriteToken(): ResourceContentWriteToken;
  /**
   * Refreshes held content and applies the stronger origin and cohort without transferring its
   * bytes. False when it is not held or the write is refused.
   */
  retainContent(key: ContentKey, retain: ResourceContentRetain): Promise<boolean>;
  dispose(reason?: ResourceConnectionReason): Promise<void>;
}
