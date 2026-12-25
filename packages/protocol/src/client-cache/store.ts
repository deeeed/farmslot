import type { GatewayAuthMode, GatewayWorkspaceAccess } from '../rpc/auth.js';
import type { RoleBinding } from '../rpc/principal.js';

import { canonicalResourceJson } from './keys.js';

export interface ResourceStoreScope {
  gatewayUrl: string;
  profileId?: string;
  principalId?: string;
  principalGeneration?: number;
}

export interface ResourceStoreAuthority {
  roles: RoleBinding[];
  workspaceAccess: GatewayWorkspaceAccess;
}

export interface ResourceStoreMetadata {
  scope: ResourceStoreScope;
  authority: ResourceStoreAuthority;
}

/** Last verified identity only, without credentials, for opening an offline profile. */
export interface ResourceStoreIdentity {
  authMode: GatewayAuthMode;
  metadata: ResourceStoreMetadata;
}

export type ResourceContentOrigin = 'opened' | 'prefetch';
/** Pending-gate content outranks active-run prefetch in eviction. */
export type ResourceContentCohort = 'gate' | 'run';
/** Who placed a budgeted row. A row without an origin was opened. */
export interface ResourceContentPlacement {
  origin?: ResourceContentOrigin;
  cohort?: ResourceContentCohort;
}

export interface StoredResourceQueryInfo extends ResourceContentPlacement {
  id: string;
  observedAt: number;
  accessedAt?: number;
  bytes: number;
}

export interface StoredResourceQuery<T = unknown> extends StoredResourceQueryInfo {
  data: T;
  /** Optional pre-serialized JSON for `data`; SQLite stores write it directly without re-stringifying. */
  serializedData?: string;
}

export { utf8ByteLength } from '../utf8-byte-length.js';

export interface ResourceStoreByteTotals {
  queries: number;
  content: number;
}

export interface ResourceStoreQueryStats {
  count: number;
  bytes: number;
}

export interface ResourceStoreQueryStatsOptions {
  prefixes: readonly string[];
  excludeIds?: readonly string[];
  excludePrefixSuffix?: { prefix: string; suffix: string };
}

/** Content by identity: a review `diffHash`, a git blob id, or an artifact manifest `sha256`. */
export interface ContentKey {
  kind: 'diff' | 'blob' | 'artifact';
  id: string;
}

export interface StoredResourceContentInfo extends ContentKey {
  /** Alias metadata from listContent, without loading body bytes. */
  aliases?: string[];
  bytes: number;
  origin: ResourceContentOrigin;
  cohort: ResourceContentCohort;
  accessedAt: number;
}

export interface StoredResourceContent extends StoredResourceContentInfo {
  data: Uint8Array;
}

/** One row of a row-backed query entry; for the run list, one live run. */
export interface StoredResourceRow {
  /** Unique within its entry: the run id. */
  id: string;
  /** The version the row was served under. */
  version: string;
  /** Always kept: the JSON that filters, search, sorting and totals read. */
  projection: unknown;
  /** The full row as served. Absent past the bound, so the row counts as missing. */
  body?: unknown;
  /** UTF-8 JSON bytes of projection plus body, as the cache counts them. */
  bytes: number;
}

export interface ResourceRowsMerge {
  /** The owning entry, written in the same transaction. Its `bytes` covers its rows after the merge. */
  entry: StoredResourceQuery;
  /** Inserted, or replaced whole, by id. */
  upserts: readonly StoredResourceRow[];
  /**
   * Removed by id; ids with no row are ignored. Deletes apply before upserts, so a row deleted and
   * upserted in the same merge stays stored.
   */
  deletes: readonly string[];
}

export interface StoredResourceRows {
  entry?: StoredResourceQuery;
  rows: StoredResourceRow[];
}

/** Experimental store seam. deleteAll seals this incarnation against late reads and writes. */
export interface ResourceStore {
  readonly persistent: boolean;
  readonly deleted: boolean;
  onDeleted(listener: () => void): () => void;
  /** Serialize a complete cache write/retention unit when multiple clients share this scope. */
  withWriteLock?<T>(write: () => Promise<T>): Promise<T>;
  getMetadata(): Promise<ResourceStoreMetadata | undefined>;
  setMetadata(metadata: ResourceStoreMetadata): Promise<void>;
  getQuery<T = unknown>(id: string): Promise<StoredResourceQuery<T> | undefined>;
  /** Metadata only for one stored query, without loading its JSON body. Optional for custom stores. */
  getQueryInfo?(id: string): Promise<StoredResourceQueryInfo | undefined>;
  /** Newest stored queries within the byte budget, in one platform read. */
  getQueries?(maxBytes: number): Promise<StoredResourceQuery[]>;
  putQuery<T>(entry: StoredResourceQuery<T>): Promise<void>;
  deleteQuery(id: string): Promise<void>;
  /** Access recency never changes observation age. Optional for older custom stores. */
  touchQuery?(id: string, accessedAt: number, origin?: ResourceContentOrigin): Promise<void>;
  listQueries(): Promise<StoredResourceQueryInfo[]>;
  /**
   * Lightweight aggregate count and byte sum for stored queries matching `prefixes`, without
   * transferring every row. Optional for custom stores; callers fall back to `listQueries()`.
   */
  queryCohortStats?(options: ResourceStoreQueryStatsOptions): Promise<ResourceStoreQueryStats>;
  /**
   * The entry and every row of `queryId`, from one serial read, so a hydrate never straddles a
   * merge. Rows belong to the entry with their query id: putQuery keeps them, and deleteQuery and
   * deleteAll remove them. Optional for older custom stores, whose run lists then stay in memory.
   */
  getRows?(queryId: string): Promise<StoredResourceRows>;
  /** Writes `merge.entry`, then its deletes and upserts, in one transaction: all or nothing. */
  mergeRows?(queryId: string, merge: ResourceRowsMerge): Promise<void>;
  /** Presence only, without loading the bytes. */
  hasContent(key: ContentKey): Promise<boolean>;
  getContent(key: ContentKey): Promise<StoredResourceContent | undefined>;
  putContent(entry: StoredResourceContent): Promise<void>;
  /** Points an alias at held content, replacing its previous target; deleting the content drops it. */
  putContentAlias(alias: string, key: ContentKey): Promise<void>;
  getContentByAlias(alias: string): Promise<StoredResourceContent | undefined>;
  /** Recency only, plus an optional origin change; the bytes are never rewritten. */
  touchContent(key: ContentKey, accessedAt: number, origin?: ResourceContentOrigin): Promise<void>;
  /** Refreshes recency and applies only a stronger origin ('opened') or cohort ('gate'). */
  retainContent(
    key: ContentKey,
    accessedAt: number,
    placement: ResourceContentPlacement,
  ): Promise<void>;
  deleteContent(key: ContentKey): Promise<void>;
  listContent(): Promise<StoredResourceContentInfo[]>;
  /**
   * Newest aliased artifacts that fit the byte budget, bodies included, in one platform read.
   * Optional for custom stores; callers fall back to `listContent()` and `getContent()`.
   */
  getAliasedArtifacts?(maxBytes: number): Promise<StoredResourceContent[]>;
  byteTotals(): Promise<ResourceStoreByteTotals>;
  deleteAll(): Promise<void>;
  close(): Promise<void>;
}

function copy<T>(value: T): T {
  // Registered query results are JSON replies, including on React Native without structuredClone.
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Startup keeps recent data first, skipping a query that would exceed the remaining budget. */
export function storedQueryBatch(
  rows: readonly StoredResourceQueryInfo[],
  maxBytes: number,
): StoredResourceQueryInfo[] {
  const selected: StoredResourceQueryInfo[] = [];
  let remaining = maxBytes;
  for (const row of [...rows].sort(
    (a, b) =>
      (b.accessedAt ?? b.observedAt) - (a.accessedAt ?? a.observedAt) || a.id.localeCompare(b.id),
  )) {
    if (row.bytes > remaining) continue;
    selected.push(row);
    remaining -= row.bytes;
  }
  return selected;
}

/** Older custom stores can still hydrate through their existing query API. */
export async function readStoredQueryBatch(
  store: ResourceStore,
  maxBytes: number,
): Promise<StoredResourceQuery[]> {
  if (store.getQueries) return store.getQueries(maxBytes);
  const rows = storedQueryBatch(await store.listQueries(), maxBytes);
  const values = await Promise.all(rows.map((row) => store.getQuery(row.id)));
  return values.filter((value): value is StoredResourceQuery => value !== undefined);
}

/**
 * Newest first. Each artifact costs its real body once per alias; a missing or oversized one is
 * skipped without using the budget. No read starts once `current` ends.
 */
export async function takeAliasedArtifacts(
  content: readonly StoredResourceContentInfo[],
  maxBytes: number,
  read: (info: StoredResourceContentInfo) => Promise<{ data: Uint8Array } | undefined>,
  current: () => boolean,
): Promise<StoredResourceContent[]> {
  const candidates = content
    .filter((entry) => entry.kind === 'artifact' && entry.aliases?.length)
    .sort((a, b) => b.accessedAt - a.accessedAt);
  const result: StoredResourceContent[] = [];
  let remaining = maxBytes;
  for (const info of candidates) {
    const count = info.aliases?.length ?? 0;
    if (info.bytes * count > remaining) continue;
    if (!current()) break;
    const saved = await read(info);
    if (!saved || saved.data.byteLength * count > remaining) continue;
    remaining -= saved.data.byteLength * count;
    result.push({ ...info, data: saved.data });
  }
  return result;
}

/** The caller must check `current` again before it uses the result. */
export async function readAliasedArtifacts(
  store: ResourceStore,
  maxBytes: number,
  current: () => boolean,
): Promise<StoredResourceContent[]> {
  if (store.getAliasedArtifacts) return store.getAliasedArtifacts(maxBytes);
  const content = await store.listContent();
  return takeAliasedArtifacts(content, maxBytes, (info) => store.getContent(info), current);
}

export function resourceContentId(key: ContentKey): string {
  return `${key.kind}:${key.id}`;
}

function contentInfo({
  kind,
  id,
  bytes,
  origin,
  cohort,
  accessedAt,
}: StoredResourceContentInfo): StoredResourceContentInfo {
  return { kind, id, bytes, origin, cohort, accessedAt };
}

export function resourceStoreScopeId(scope: ResourceStoreScope): string {
  return canonicalResourceJson(normalizeResourceStoreScope(scope));
}

export function normalizeResourceStoreScope(scope: ResourceStoreScope): ResourceStoreScope {
  const url = new URL(scope.gatewayUrl);
  url.hash = '';
  url.search = '';
  url.username = '';
  url.password = '';
  return { ...scope, gatewayUrl: url.href };
}

export function sameResourceAuthority(
  a: ResourceStoreAuthority,
  b: ResourceStoreAuthority,
): boolean {
  const roles = (authority: ResourceStoreAuthority) =>
    [...new Set(authority.roles.map(canonicalResourceJson))].sort();
  return (
    a.workspaceAccess === b.workspaceAccess &&
    canonicalResourceJson(roles(a)) === canonicalResourceJson(roles(b))
  );
}

function memoryQueryInfo(entry: StoredResourceQuery): StoredResourceQueryInfo {
  const { id, observedAt, accessedAt, bytes, origin, cohort } = entry;
  return { id, observedAt, accessedAt, bytes, origin, cohort };
}

function computeMemoryQueryCohortStats(
  entries: Iterable<StoredResourceQuery>,
  options: ResourceStoreQueryStatsOptions,
): ResourceStoreQueryStats {
  if (!options.prefixes.length) return { count: 0, bytes: 0 };
  const excluded = options.excludeIds?.length ? new Set(options.excludeIds) : undefined;
  const suffixFilter = options.excludePrefixSuffix;
  let count = 0;
  let bytes = 0;
  for (const entry of entries) {
    if (excluded?.has(entry.id)) continue;
    if (
      suffixFilter &&
      entry.id.startsWith(suffixFilter.prefix) &&
      entry.id.endsWith(suffixFilter.suffix)
    ) {
      continue;
    }
    if (options.prefixes.some((prefix) => entry.id.startsWith(prefix))) {
      count++;
      bytes += entry.bytes;
    }
  }
  return { count, bytes };
}

function groupAliasesById(aliases: Iterable<[string, string]>): Map<string, string[]> {
  const byId = new Map<string, string[]>();
  for (const [alias, id] of aliases) {
    const list = byId.get(id);
    if (list) list.push(alias);
    else byId.set(id, [alias]);
  }
  return byId;
}

export function createMemoryResourceStore(): ResourceStore {
  const entries = new Map<string, StoredResourceQuery>();
  const rows = new Map<string, Map<string, StoredResourceRow>>();
  const contents = new Map<string, StoredResourceContent>();
  const aliases = new Map<string, string>();
  let metadata: ResourceStoreMetadata | undefined;
  let deleted = false;
  let closed = false;
  const deletionListeners = new Set<() => void>();
  const available = () => !deleted && !closed;
  return {
    persistent: false,
    get deleted() {
      return deleted;
    },
    onDeleted(listener) {
      deletionListeners.add(listener);
      return () => {
        deletionListeners.delete(listener);
      };
    },
    async getMetadata() {
      return available() && metadata ? copy(metadata) : undefined;
    },
    async setMetadata(next) {
      if (available()) metadata = copy(next);
    },
    async getQuery<T>(id: string) {
      return available() && entries.has(id)
        ? copy(entries.get(id) as StoredResourceQuery<T>)
        : undefined;
    },
    async getQueryInfo(id: string) {
      const entry = available() ? entries.get(id) : undefined;
      return entry ? memoryQueryInfo(entry) : undefined;
    },
    async getQueries(maxBytes) {
      if (!available()) return [];
      return storedQueryBatch([...entries.values()], maxBytes).map((entry) =>
        copy(entries.get(entry.id)!),
      );
    },
    async putQuery(entry) {
      if (!available()) return;
      const { data, serializedData, ...meta } = entry;
      const parsed: unknown =
        serializedData !== undefined ? JSON.parse(serializedData) : copy(data);
      entries.set(entry.id, { ...copy(meta), data: parsed });
    },
    async touchQuery(id, accessedAt, origin) {
      if (available()) {
        const entry = entries.get(id);
        if (entry) entry.accessedAt = accessedAt;
        if (entry && origin) entry.origin = origin;
      }
    },
    async deleteQuery(id) {
      if (!available()) return;
      entries.delete(id);
      rows.delete(id);
    },
    async getRows(queryId) {
      const entry = available() ? entries.get(queryId) : undefined;
      return {
        ...(entry ? { entry: copy(entry) } : {}),
        rows: available() ? [...(rows.get(queryId)?.values() ?? [])].map(copy) : [],
      };
    },
    async mergeRows(queryId, merge) {
      if (!available()) return;
      if (merge.entry.id !== queryId) throw new Error('A row merge writes its own entry');
      // Copy everything before changing anything, so a failure leaves the store as it was.
      const entry = copy(merge.entry);
      const upserts = merge.upserts.map(copy);
      const next = new Map(rows.get(queryId));
      for (const id of merge.deletes) next.delete(id);
      for (const row of upserts) next.set(row.id, row);
      entries.set(queryId, entry);
      rows.set(queryId, next);
    },
    async listQueries() {
      return available() ? [...entries.values()].map(memoryQueryInfo) : [];
    },
    async queryCohortStats(options) {
      return available()
        ? computeMemoryQueryCohortStats(entries.values(), options)
        : { count: 0, bytes: 0 };
    },
    async hasContent(key) {
      return available() && contents.has(resourceContentId(key));
    },
    async getContent(key) {
      const entry = available() ? contents.get(resourceContentId(key)) : undefined;
      return entry ? { ...contentInfo(entry), data: new Uint8Array(entry.data) } : undefined;
    },
    async putContentAlias(alias, key) {
      if (available() && contents.has(resourceContentId(key)))
        aliases.set(alias, resourceContentId(key));
    },
    async getContentByAlias(alias) {
      const id = available() ? aliases.get(alias) : undefined;
      const entry = id === undefined ? undefined : contents.get(id);
      return entry ? { ...contentInfo(entry), data: new Uint8Array(entry.data) } : undefined;
    },
    async putContent(entry) {
      if (available())
        contents.set(resourceContentId(entry), {
          ...contentInfo(entry),
          data: new Uint8Array(entry.data),
        });
    },
    async touchContent(key, accessedAt, origin) {
      const entry = available() ? contents.get(resourceContentId(key)) : undefined;
      if (entry) {
        entry.accessedAt = accessedAt;
        if (origin) entry.origin = origin;
      }
    },
    async retainContent(key, accessedAt, { origin, cohort }) {
      const entry = available() ? contents.get(resourceContentId(key)) : undefined;
      if (!entry) return;
      entry.accessedAt = accessedAt;
      if (origin === 'opened') entry.origin = origin;
      if (cohort === 'gate') entry.cohort = cohort;
    },
    async deleteContent(key) {
      if (!available()) return;
      const id = resourceContentId(key);
      contents.delete(id);
      for (const [alias, target] of aliases) if (target === id) aliases.delete(alias);
    },
    async listContent() {
      if (!available()) return [];
      const byId = groupAliasesById(aliases);
      return [...contents.values()].map((entry) => {
        const names = byId.get(resourceContentId(entry));
        return { ...contentInfo(entry), ...(names?.length ? { aliases: names } : {}) };
      });
    },
    async byteTotals() {
      const sum = (values: Iterable<{ bytes: number }>) =>
        available() ? [...values].reduce((total, entry) => total + entry.bytes, 0) : 0;
      return { queries: sum(entries.values()), content: sum(contents.values()) };
    },
    async deleteAll() {
      if (deleted) return;
      deleted = true;
      entries.clear();
      rows.clear();
      contents.clear();
      aliases.clear();
      metadata = undefined;
      for (const listener of deletionListeners) listener();
    },
    async close() {
      closed = true;
      deletionListeners.clear();
    },
  };
}
