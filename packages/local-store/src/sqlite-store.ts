import {
  aliasedArtifactBatch,
  type ResourceContentCohort,
  type ResourceContentOrigin,
  type ResourceStore,
  type ResourceStoreMetadata,
  type ResourceStoreQueryStatsOptions,
  type ResourceStoreScope,
  resourceStoreScopeId,
  storedQueryBatch,
  type StoredResourceContent,
  type StoredResourceContentInfo,
  type StoredResourceQuery,
  type StoredResourceQueryInfo,
  type StoredResourceRow,
} from '@farmslot/protocol/client-cache';

import {
  listSqliteContent,
  querySqliteCohortStats,
  selectSqliteQueryInfo,
} from './sqlite-store-queries.js';
import { sqliteTransaction } from './sqlite-transaction.js';

export type SqliteValue = string | number | null | Uint8Array;
export interface ResourceSqliteDatabase {
  run(sql: string, params?: readonly SqliteValue[]): Promise<void>;
  all<T>(sql: string, params?: readonly SqliteValue[]): Promise<T[]>;
}

export interface SqliteResourceStoreOptions {
  database: ResourceSqliteDatabase;
  scope: ResourceStoreScope;
  schemaVersion?: number;
  /**
   * True when this process owns the sole SQLite connection to the database file (for example,
   * the mobile native store). Incarnation validity is then tracked in memory and invalidated
   * whenever this owner seals a handle or changes schema version.
   */
  exclusive?: boolean;
  /** Platform owner broadcasts deletion to other tabs before accepting another read. */
  onDeleted?: (scopeId: string) => void;
  /**
   * Files a client keeps beside a scope's store go with it, before its row does. A failure
   * rejects the deletion, so the owner deletes the scope again before it is read again.
   */
  deleteFiles?: (scopeId: string) => Promise<void>;
}

export const RESOURCE_STORE_SCHEMA_VERSION = 5;
export const RESOURCE_STORE_LIMIT = 5;
export const RESOURCE_STORE_LAST_USED_THROTTLE_MS = 60_000;

export interface ResourceSqliteDiagnostics {
  integrity: string;
  schemaVersion: number;
  storeCount: number;
}

interface StoreRow {
  id: number;
  scope_id: string;
}
interface MetadataRow {
  metadata: string | null;
}
interface QueryInfoRow extends Omit<StoredResourceQueryInfo, 'origin' | 'cohort'> {
  origin: ResourceContentOrigin | null;
  cohort: ResourceContentCohort | null;
}
interface QueryRow extends QueryInfoRow {
  data: string;
}
/** A NULL origin was opened. */
function queryInfo({ origin, cohort, ...info }: QueryInfoRow): StoredResourceQueryInfo {
  return { ...info, ...(origin ? { origin } : {}), ...(cohort ? { cohort } : {}) };
}

function storedQuery<T>({ data, ...info }: QueryRow): StoredResourceQuery<T> {
  return {
    ...queryInfo(info),
    data: JSON.parse(data) as T,
    accessedAt: info.accessedAt || info.observedAt,
  };
}
interface ContentRow extends StoredResourceContentInfo {
  // A native driver may bind an empty array as NULL.
  data: Uint8Array | null;
}
const contentColumns =
  'c.kind, c.id, c.data, c.bytes, c.origin, c.cohort, c.accessed_at AS accessedAt';
interface RowRecord extends Omit<StoredResourceRow, 'projection' | 'body'> {
  projection: string;
  body: string | null;
}
interface TotalsRow {
  bytes: number;
  content: number;
}
interface VersionRow {
  user_version: number;
}
interface StoreHandle {
  seal(): void;
}

class DatabaseOwner {
  private tail: Promise<void> = Promise.resolve();
  private readonly handles = new Map<number, Set<StoreHandle>>();
  private readonly pendingLastUsed = new Map<number, number>();
  private readonly lastUsedPersistedAt = new Map<number, number>();
  private accessSeq = 0;
  private pragmasApplied = false;
  private schemaVersion?: number;

  constructor(readonly database: ResourceSqliteDatabase) {}

  get currentSchemaVersion(): number | undefined {
    return this.schemaVersion;
  }

  serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation);
    // The returned result reports the failure. Later calls still need a usable serial executor.
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  attach(id: number, handle: StoreHandle): void {
    const handles = this.handles.get(id) ?? new Set<StoreHandle>();
    handles.add(handle);
    this.handles.set(id, handles);
  }

  detach(id: number, handle: StoreHandle): void {
    const handles = this.handles.get(id);
    handles?.delete(handle);
    if (!handles?.size) this.handles.delete(id);
  }

  seal(id: number): void {
    const handles = this.handles.get(id);
    this.handles.delete(id);
    this.pendingLastUsed.delete(id);
    this.lastUsedPersistedAt.delete(id);
    for (const handle of handles ?? []) handle.seal();
  }

  noteAccess(id: number): void {
    this.pendingLastUsed.set(id, ++this.accessSeq);
  }

  shouldPersistLastUsed(id: number, now: number): boolean {
    const lastPersisted = this.lastUsedPersistedAt.get(id);
    return (
      lastPersisted === undefined || now - lastPersisted >= RESOURCE_STORE_LAST_USED_THROTTLE_MS
    );
  }

  markLastUsedPersisted(id: number, now: number): void {
    this.lastUsedPersistedAt.set(id, now);
    this.pendingLastUsed.delete(id);
  }

  async flushPendingLastUsed(): Promise<void> {
    if (!this.pendingLastUsed.size) return;
    const ordered = [...this.pendingLastUsed.entries()].sort((a, b) => a[1] - b[1]);
    this.pendingLastUsed.clear();
    const now = Date.now();
    for (const [id] of ordered) {
      await this.database.run(
        `UPDATE resource_stores SET last_used =
        (SELECT COALESCE(MAX(last_used), 0) + 1 FROM resource_stores) WHERE id = ?`,
        [id],
      );
      this.lastUsedPersistedAt.set(id, now);
    }
  }

  async initialize(version: number): Promise<void> {
    if (!Number.isSafeInteger(version) || version < 1)
      throw new Error('Invalid resource store schema version');
    const db = this.database;
    if (!this.pragmasApplied) {
      await db.run('PRAGMA journal_mode = WAL');
      await db.run('PRAGMA synchronous = NORMAL');
      await db.run('PRAGMA temp_store = MEMORY');
      this.pragmasApplied = true;
    }
    await db.run('PRAGMA foreign_keys = ON');
    const current = (await db.all<VersionRow>('PRAGMA user_version'))[0]?.user_version ?? 0;
    // Another worker may have rebuilt this file since this owner initialized it.
    if (this.schemaVersion === version && current === version) return;
    await sqliteTransaction(db, async () => {
      if (current !== version) {
        for (const id of this.handles.keys()) this.seal(id);
        this.pendingLastUsed.clear();
        this.lastUsedPersistedAt.clear();
        await db.run('DROP TABLE IF EXISTS resource_rows');
        await db.run('DROP TABLE IF EXISTS resource_content_aliases');
        await db.run('DROP TABLE IF EXISTS resource_content');
        await db.run('DROP TABLE IF EXISTS resource_queries');
        await db.run('DROP TABLE IF EXISTS resource_stores');
      }
      await db.run(`CREATE TABLE IF NOT EXISTS resource_stores (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope_id TEXT NOT NULL UNIQUE,
        metadata TEXT,
        last_used INTEGER NOT NULL
      )`);
      await db.run(`CREATE TABLE IF NOT EXISTS resource_queries (
        store_id INTEGER NOT NULL REFERENCES resource_stores(id) ON DELETE CASCADE,
        id TEXT NOT NULL,
        data TEXT NOT NULL,
        observed_at INTEGER NOT NULL,
        bytes INTEGER NOT NULL,
        accessed_at INTEGER NOT NULL DEFAULT 0,
        origin TEXT,
        cohort TEXT,
        PRIMARY KEY (store_id, id)
      )`);
      // One row per run of a row-backed entry; putQuery's upsert keeps them, deleting the entry cascades.
      await db.run(`CREATE TABLE IF NOT EXISTS resource_rows (
        store_id INTEGER NOT NULL,
        query_id TEXT NOT NULL,
        id TEXT NOT NULL,
        version TEXT NOT NULL,
        projection TEXT NOT NULL,
        body TEXT,
        bytes INTEGER NOT NULL,
        PRIMARY KEY (store_id, query_id, id),
        FOREIGN KEY (store_id, query_id)
          REFERENCES resource_queries(store_id, id) ON DELETE CASCADE
      )`);
      await db.run(`CREATE TABLE IF NOT EXISTS resource_content (
        store_id INTEGER NOT NULL REFERENCES resource_stores(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        id TEXT NOT NULL,
        data BLOB,
        bytes INTEGER NOT NULL,
        origin TEXT NOT NULL,
        cohort TEXT NOT NULL,
        accessed_at INTEGER NOT NULL,
        PRIMARY KEY (store_id, kind, id)
      )`);
      await db.run(`CREATE TABLE IF NOT EXISTS resource_content_aliases (
        store_id INTEGER NOT NULL,
        alias TEXT NOT NULL,
        kind TEXT NOT NULL,
        id TEXT NOT NULL,
        PRIMARY KEY (store_id, alias),
        FOREIGN KEY (store_id, kind, id)
          REFERENCES resource_content(store_id, kind, id) ON DELETE CASCADE
      )`);
      // Sizes and recency sit behind the bodies, so listing or summing them from the tables walks
      // every stored page. Additive: a client without these keeps them current and never reads them.
      await db.run(`CREATE INDEX IF NOT EXISTS resource_queries_info ON resource_queries
        (store_id, id, bytes, observed_at, accessed_at, origin, cohort)`);
      await db.run(`CREATE INDEX IF NOT EXISTS resource_content_info ON resource_content
        (store_id, kind, id, bytes, origin, cohort, accessed_at)`);
      await db.run(`PRAGMA user_version = ${version}`);
    });
    this.schemaVersion = version;
  }
}

const owners = new WeakMap<ResourceSqliteDatabase, DatabaseOwner>();

export async function readSqliteStoreDiagnostics(
  database: ResourceSqliteDatabase,
): Promise<ResourceSqliteDiagnostics> {
  const owner = owners.get(database) ?? new DatabaseOwner(database);
  owners.set(database, owner);
  return owner.serial(async () => {
    const tables = await database.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'resource_stores'",
    );
    return {
      integrity:
        (await database.all<{ integrity_check: string }>('PRAGMA integrity_check'))[0]
          ?.integrity_check ?? 'unavailable',
      schemaVersion: (await database.all<VersionRow>('PRAGMA user_version'))[0]?.user_version ?? 0,
      storeCount: tables.length
        ? ((
            await database.all<{ count: number }>('SELECT COUNT(*) AS count FROM resource_stores')
          )[0]?.count ?? 0)
        : 0,
    };
  });
}

/** Read metadata behind the same queue as writes, without opening another SQL connection. */
export async function readSqliteResourceQueryInfo(
  database: ResourceSqliteDatabase,
  scopeId: string,
  queryId: string,
): Promise<StoredResourceQueryInfo | undefined> {
  const owner = owners.get(database) ?? new DatabaseOwner(database);
  owners.set(database, owner);
  return owner.serial(
    async () =>
      (
        await database.all<StoredResourceQueryInfo>(
          'SELECT q.id, q.observed_at AS observedAt, q.bytes FROM resource_queries q JOIN resource_stores s ON s.id = q.store_id WHERE s.scope_id = ? AND q.id = ?',
          [scopeId, queryId],
        )
      )[0],
  );
}

/** A memory-only tab can revoke a scope held by the database owner. */
export async function deleteSqliteResourceStoreScope(
  database: ResourceSqliteDatabase,
  scopeId: string,
): Promise<void> {
  const owner = owners.get(database) ?? new DatabaseOwner(database);
  owners.set(database, owner);
  await owner.serial(async () => {
    const present = await database.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'resource_stores'",
    );
    if (!present.length) return;
    // Cascade to content blobs even when this connection never opened a store.
    await database.run('PRAGMA foreign_keys = ON');
    const rows = await database.all<StoreRow>(
      'SELECT id, scope_id FROM resource_stores WHERE scope_id = ?',
      [scopeId],
    );
    for (const row of rows) {
      owner.seal(row.id);
      await database.run('DELETE FROM resource_stores WHERE id = ?', [row.id]);
    }
  });
}

/** One database contains at most five scoped stores. Each reopened store gets a new row incarnation. */
export async function createSqliteResourceStore(
  options: SqliteResourceStoreOptions,
): Promise<ResourceStore> {
  const owner = owners.get(options.database) ?? new DatabaseOwner(options.database);
  owners.set(options.database, owner);
  const db = owner.database;
  const scopeId = resourceStoreScopeId(options.scope);
  const schemaVersion = options.schemaVersion ?? RESOURCE_STORE_SCHEMA_VERSION;
  const row = await owner.serial(async () => {
    await owner.initialize(schemaVersion);
    await owner.flushPendingLastUsed();
    await db.run(
      `INSERT INTO resource_stores (scope_id, last_used)
      VALUES (?, (SELECT COALESCE(MAX(last_used), 0) + 1 FROM resource_stores))
      ON CONFLICT (scope_id) DO UPDATE SET last_used = excluded.last_used`,
      [scopeId],
    );
    const current = (
      await db.all<StoreRow>('SELECT id, scope_id FROM resource_stores WHERE scope_id = ?', [
        scopeId,
      ])
    )[0];
    if (!current) throw new Error('Resource store creation returned no incarnation');
    owner.markLastUsedPersisted(current.id, Date.now());
    const evicted = await db.all<StoreRow>(
      `SELECT id, scope_id FROM resource_stores
      ORDER BY last_used DESC, id DESC LIMIT -1 OFFSET ?`,
      [RESOURCE_STORE_LIMIT],
    );
    for (const old of evicted) {
      owner.seal(old.id);
      await options.deleteFiles?.(old.scope_id);
      await db.run('DELETE FROM resource_stores WHERE id = ?', [old.id]);
      options.onDeleted?.(old.scope_id);
    }
    return current;
  });
  let deleted = false;
  let closed = false;
  const listeners = new Set<() => void>();
  const handle: StoreHandle = {
    seal() {
      if (deleted) return;
      deleted = true;
      for (const listener of listeners) listener();
    },
  };
  owner.attach(row.id, handle);
  const available = () => !closed && !deleted;

  async function verifyDbIncarnation(): Promise<boolean> {
    const version = (await db.all<VersionRow>('PRAGMA user_version'))[0]?.user_version;
    const present =
      version === schemaVersion
        ? await db.all<StoreRow>(
            'SELECT id, scope_id FROM resource_stores WHERE id = ? AND scope_id = ?',
            [row.id, scopeId],
          )
        : [];
    if (present.length) return true;
    owner.seal(row.id);
    return false;
  }

  async function sameIncarnation(): Promise<boolean> {
    if (options.exclusive) {
      if (owner.currentSchemaVersion === schemaVersion && !deleted) return true;
      owner.seal(row.id);
      return false;
    }
    return verifyDbIncarnation();
  }

  async function read<T>(operation: () => Promise<T>, absent: T): Promise<T> {
    return owner.serial(async () => {
      if (!available()) return absent;
      if (!(await sameIncarnation())) return absent;
      owner.noteAccess(row.id);
      const result = await operation();
      return available() ? result : absent;
    });
  }

  async function selectQuery<T>(id: string): Promise<StoredResourceQuery<T> | undefined> {
    const saved = (
      await db.all<QueryRow>(
        `SELECT id, data, observed_at AS observedAt, accessed_at AS accessedAt, bytes, origin,
        cohort FROM resource_queries WHERE store_id = ? AND id = ?`,
        [row.id, id],
      )
    )[0];
    if (!saved) return undefined;
    return storedQuery<T>(saved);
  }

  /** An upsert, never a replace: replacing the entry would cascade to its rows. */
  function upsertQuery(entry: StoredResourceQuery): [string, SqliteValue[]] {
    return [
      `INSERT INTO resource_queries
        (store_id, id, data, observed_at, bytes, accessed_at, origin, cohort)
      SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM resource_stores WHERE id = ?)
      ON CONFLICT (store_id, id) DO UPDATE SET data = excluded.data,
        observed_at = excluded.observed_at, bytes = excluded.bytes, accessed_at = excluded.accessed_at,
        origin = excluded.origin, cohort = excluded.cohort`,
      [
        row.id,
        entry.id,
        entry.serializedData ?? JSON.stringify(entry.data),
        entry.observedAt,
        entry.bytes,
        entry.accessedAt ?? entry.observedAt,
        entry.origin ?? null,
        entry.cohort ?? null,
        row.id,
      ],
    ];
  }

  function readContent(sql: string, values: readonly SqliteValue[]) {
    return read(async () => {
      const saved = (await db.all<ContentRow>(sql, values))[0];
      return saved ? { ...saved, data: new Uint8Array(saved.data ?? []) } : undefined;
    }, undefined);
  }

  function write(sql: string, values: readonly SqliteValue[]): Promise<void> {
    return owner.serial(async () => {
      if (available() && (await sameIncarnation())) {
        await db.run(sql, values);
        owner.noteAccess(row.id);
        const now = Date.now();
        if (owner.shouldPersistLastUsed(row.id, now)) {
          await db.run(
            `UPDATE resource_stores SET last_used =
            (SELECT COALESCE(MAX(last_used), 0) + 1 FROM resource_stores) WHERE id = ?`,
            [row.id],
          );
          owner.markLastUsedPersisted(row.id, now);
        }
      }
    });
  }

  return {
    persistent: true,
    get deleted() {
      return deleted;
    },
    onDeleted(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getMetadata() {
      return read(async () => {
        const saved = (
          await db.all<MetadataRow>('SELECT metadata FROM resource_stores WHERE id = ?', [row.id])
        )[0];
        return saved?.metadata ? (JSON.parse(saved.metadata) as ResourceStoreMetadata) : undefined;
      }, undefined);
    },
    setMetadata(metadata) {
      return write('UPDATE resource_stores SET metadata = ? WHERE id = ?', [
        JSON.stringify(metadata),
        row.id,
      ]);
    },
    getQuery<T>(id: string) {
      return read(() => selectQuery<T>(id), undefined);
    },
    getQueryInfo(id: string) {
      return read(() => selectSqliteQueryInfo(db, row.id, id), undefined);
    },
    getQueries(maxBytes) {
      return read(async () => {
        const info = await db.all<QueryInfoRow>(
          `SELECT id, observed_at AS observedAt, accessed_at AS accessedAt, bytes, origin, cohort
          FROM resource_queries WHERE store_id = ?`,
          [row.id],
        );
        const selected = storedQueryBatch(info.map(queryInfo), maxBytes);
        const result: StoredResourceQuery[] = [];
        // One serial store operation and one worker reply, with bounded SQLite bind lists.
        for (let offset = 0; offset < selected.length; offset += 400) {
          const ids = selected.slice(offset, offset + 400).map((entry) => entry.id);
          const batch = await db.all<QueryRow>(
            `SELECT id, data, observed_at AS observedAt, accessed_at AS accessedAt, bytes, origin,
            cohort FROM resource_queries WHERE store_id = ? AND id IN (${ids.map(() => '?').join(',')})`,
            [row.id, ...ids],
          );
          result.push(...batch.map((entry) => storedQuery(entry)));
        }
        const order = new Map(selected.map((entry, index) => [entry.id, index]));
        return result.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
      }, []);
    },
    putQuery<T>(entry: StoredResourceQuery<T>) {
      return write(...upsertQuery(entry));
    },
    getRows(queryId) {
      // One serial job, so a merge cannot land between the entry and its rows.
      return read(
        async () => {
          const entry = await selectQuery(queryId);
          const rows = await db.all<RowRecord>(
            `SELECT id, version, projection, body, bytes FROM resource_rows
            WHERE store_id = ? AND query_id = ?`,
            [row.id, queryId],
          );
          return {
            ...(entry ? { entry } : {}),
            rows: rows.map(({ projection, body, ...stored }) => ({
              ...stored,
              projection: JSON.parse(projection) as unknown,
              ...(body === null ? {} : { body: JSON.parse(body) as unknown }),
            })),
          };
        },
        { rows: [] },
      );
    },
    mergeRows(queryId, merge) {
      if (merge.entry.id !== queryId)
        return Promise.reject(new Error('A row merge writes its own entry'));
      return owner.serial(async () => {
        if (!available() || !(await sameIncarnation())) return;
        const now = Date.now();
        const persistLastUsed = owner.shouldPersistLastUsed(row.id, now);
        await sqliteTransaction(db, async () => {
          await db.run(...upsertQuery(merge.entry));
          for (const id of merge.deletes)
            await db.run(
              'DELETE FROM resource_rows WHERE store_id = ? AND query_id = ? AND id = ?',
              [row.id, queryId, id],
            );
          for (const upsert of merge.upserts)
            await db.run(
              `INSERT INTO resource_rows (store_id, query_id, id, version, projection, body, bytes)
              VALUES (?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT (store_id, query_id, id) DO UPDATE SET version = excluded.version,
                projection = excluded.projection, body = excluded.body, bytes = excluded.bytes`,
              [
                row.id,
                queryId,
                upsert.id,
                upsert.version,
                JSON.stringify(upsert.projection),
                upsert.body === undefined ? null : JSON.stringify(upsert.body),
                upsert.bytes,
              ],
            );
          if (persistLastUsed) {
            await db.run(
              `UPDATE resource_stores SET last_used =
              (SELECT COALESCE(MAX(last_used), 0) + 1 FROM resource_stores) WHERE id = ?`,
              [row.id],
            );
          }
        });
        owner.noteAccess(row.id);
        if (persistLastUsed) owner.markLastUsedPersisted(row.id, now);
      });
    },
    touchQuery(id, accessedAt, origin) {
      return write(
        `UPDATE resource_queries SET accessed_at = ?, origin = COALESCE(?, origin)
        WHERE store_id = ? AND id = ?`,
        [accessedAt, origin ?? null, row.id, id],
      );
    },
    deleteQuery(id) {
      return write('DELETE FROM resource_queries WHERE store_id = ? AND id = ?', [row.id, id]);
    },
    listQueries() {
      return read(
        async () =>
          (
            await db.all<QueryInfoRow>(
              `SELECT id, observed_at AS observedAt, accessed_at AS accessedAt, bytes, origin, cohort
          FROM resource_queries WHERE store_id = ?`,
              [row.id],
            )
          ).map(queryInfo),
        [],
      );
    },
    queryCohortStats(statsOptions: ResourceStoreQueryStatsOptions) {
      if (!statsOptions.prefixes.length) return Promise.resolve({ count: 0, bytes: 0 });
      return read(() => querySqliteCohortStats(db, row.id, statsOptions), { count: 0, bytes: 0 });
    },
    hasContent(key) {
      return read(
        async () =>
          (
            await db.all(
              'SELECT 1 AS present FROM resource_content WHERE store_id = ? AND kind = ? AND id = ?',
              [row.id, key.kind, key.id],
            )
          ).length > 0,
        false,
      );
    },
    getContent(key) {
      return readContent(
        `SELECT ${contentColumns} FROM resource_content c
        WHERE c.store_id = ? AND c.kind = ? AND c.id = ?`,
        [row.id, key.kind, key.id],
      );
    },
    putContentAlias(alias, key) {
      return write(
        `INSERT INTO resource_content_aliases (store_id, alias, kind, id)
        SELECT ?, ?, ?, ? WHERE EXISTS
          (SELECT 1 FROM resource_content WHERE store_id = ? AND kind = ? AND id = ?)
        ON CONFLICT (store_id, alias) DO UPDATE SET kind = excluded.kind, id = excluded.id`,
        [row.id, alias, key.kind, key.id, row.id, key.kind, key.id],
      );
    },
    getContentByAlias(alias) {
      return readContent(
        `SELECT ${contentColumns} FROM resource_content_aliases a
        JOIN resource_content c ON c.store_id = a.store_id AND c.kind = a.kind AND c.id = a.id
        WHERE a.store_id = ? AND a.alias = ?`,
        [row.id, alias],
      );
    },
    putContent(entry) {
      return write(
        `INSERT INTO resource_content (store_id, kind, id, data, bytes, origin, cohort, accessed_at)
        SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM resource_stores WHERE id = ?)
        ON CONFLICT (store_id, kind, id) DO UPDATE SET data = excluded.data, bytes = excluded.bytes,
          origin = excluded.origin, cohort = excluded.cohort, accessed_at = excluded.accessed_at`,
        [
          row.id,
          entry.kind,
          entry.id,
          entry.data,
          entry.bytes,
          entry.origin,
          entry.cohort,
          entry.accessedAt,
          row.id,
        ],
      );
    },
    touchContent(key, accessedAt, origin) {
      return write(
        `UPDATE resource_content SET accessed_at = ?, origin = COALESCE(?, origin)
        WHERE store_id = ? AND kind = ? AND id = ?`,
        [accessedAt, origin ?? null, row.id, key.kind, key.id],
      );
    },
    retainContent(key, accessedAt, { origin, cohort }) {
      return write(
        `UPDATE resource_content SET accessed_at = ?,
          origin = CASE WHEN ? = 'opened' THEN 'opened' ELSE origin END,
          cohort = CASE WHEN ? = 'gate' THEN 'gate' ELSE cohort END
        WHERE store_id = ? AND kind = ? AND id = ?`,
        [accessedAt, origin ?? null, cohort ?? null, row.id, key.kind, key.id],
      );
    },
    deleteContent(key) {
      return write('DELETE FROM resource_content WHERE store_id = ? AND kind = ? AND id = ?', [
        row.id,
        key.kind,
        key.id,
      ]);
    },
    listContent() {
      return read(() => listSqliteContent(db, row.id), []);
    },
    getAliasedArtifacts(maxBytes) {
      return read(async () => {
        const selected = aliasedArtifactBatch(
          await listSqliteContent(db, row.id, 'artifact'),
          maxBytes,
        );
        const bodies = new Map<string, Uint8Array>();
        for (let offset = 0; offset < selected.length; offset += 400) {
          const ids = selected.slice(offset, offset + 400).map((entry) => entry.id);
          const batch = await db.all<Pick<ContentRow, 'id' | 'data'>>(
            `SELECT id, data FROM resource_content
            WHERE store_id = ? AND kind = 'artifact' AND id IN (${ids.map(() => '?').join(',')})`,
            [row.id, ...ids],
          );
          for (const { id, data } of batch) bodies.set(id, new Uint8Array(data ?? []));
        }
        return selected.flatMap((info): StoredResourceContent[] => {
          const data = bodies.get(info.id);
          return data ? [{ ...info, data }] : [];
        });
      }, []);
    },
    byteTotals() {
      return read(
        async () => {
          const totals = (
            await db.all<TotalsRow>(
              `SELECT
              (SELECT COALESCE(SUM(bytes), 0) FROM resource_queries WHERE store_id = ?) AS bytes,
              (SELECT COALESCE(SUM(bytes), 0) FROM resource_content WHERE store_id = ?) AS content`,
              [row.id, row.id],
            )
          )[0];
          return { queries: totals?.bytes ?? 0, content: totals?.content ?? 0 };
        },
        { queries: 0, content: 0 },
      );
    },
    deleteAll() {
      if (deleted) return Promise.resolve();
      handle.seal();
      owner.seal(row.id);
      return owner.serial(async () => {
        if (!(await verifyDbIncarnation())) return;
        options.onDeleted?.(scopeId);
        await options.deleteFiles?.(scopeId);
        await db.run('DELETE FROM resource_stores WHERE id = ?', [row.id]);
      });
    },
    async close() {
      closed = true;
      listeners.clear();
      owner.detach(row.id, handle);
    },
  };
}
