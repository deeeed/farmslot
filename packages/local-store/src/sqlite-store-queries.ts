import type {
  ContentKey,
  ResourceContentCohort,
  ResourceContentOrigin,
  ResourceStoreQueryStats,
  ResourceStoreQueryStatsOptions,
  StoredResourceContent,
  StoredResourceContentInfo,
  StoredResourceQueryInfo,
} from '@farmslot/protocol/client-cache';

import type { ResourceSqliteDatabase, SqliteValue } from './sqlite-store.js';

interface QueryInfoRow extends Omit<StoredResourceQueryInfo, 'origin' | 'cohort'> {
  origin: ResourceContentOrigin | null;
  cohort: ResourceContentCohort | null;
}

interface ContentAliasInfo extends ContentKey {
  alias: string;
}

interface QueryStatsRow {
  count: number;
  bytes: number;
}

function queryInfoFromRow({ origin, cohort, ...info }: QueryInfoRow): StoredResourceQueryInfo {
  return { ...info, ...(origin ? { origin } : {}), ...(cohort ? { cohort } : {}) };
}

function prefixRangeSql(prefix: string, params: SqliteValue[]): string {
  if (!prefix.length) return '1 = 1';
  const last = prefix.charCodeAt(prefix.length - 1);
  if (last === 0xffff) {
    params.push(prefix);
    return 'id >= ?';
  }
  const upper = `${prefix.slice(0, -1)}${String.fromCharCode(last + 1)}`;
  params.push(prefix, upper);
  return '(id >= ? AND id < ?)';
}

function buildQueryCohortStatsSql(
  storeId: number,
  statsOptions: ResourceStoreQueryStatsOptions,
): [string, SqliteValue[]] {
  const params: SqliteValue[] = [storeId];
  const prefixClauses = statsOptions.prefixes.map((prefix) => prefixRangeSql(prefix, params));
  let sql = `SELECT COUNT(*) AS count, COALESCE(SUM(bytes), 0) AS bytes
    FROM resource_queries WHERE store_id = ? AND (${prefixClauses.join(' OR ')})`;
  if (statsOptions.excludeIds?.length) {
    sql += ` AND id NOT IN (${statsOptions.excludeIds.map(() => '?').join(',')})`;
    params.push(...statsOptions.excludeIds);
  }
  if (statsOptions.excludePrefixSuffix) {
    const { prefix, suffix } = statsOptions.excludePrefixSuffix;
    const range = prefixRangeSql(prefix, params);
    sql += ` AND NOT (${range} AND length(id) >= ? AND substr(id, length(id) - ? + 1) = ?)`;
    params.push(suffix.length, suffix.length, suffix);
  }
  return [sql, params];
}

function groupContentAliases(names: readonly ContentAliasInfo[]): Map<string, string[]> {
  const byId = new Map<string, string[]>();
  for (const { kind, id, alias } of names) {
    const key = `${kind}:${id}`;
    const list = byId.get(key);
    if (list) list.push(alias);
    else byId.set(key, [alias]);
  }
  return byId;
}

export async function selectSqliteQueryInfo(
  db: ResourceSqliteDatabase,
  storeId: number,
  id: string,
): Promise<StoredResourceQueryInfo | undefined> {
  const saved = (
    await db.all<QueryInfoRow>(
      `SELECT id, observed_at AS observedAt, accessed_at AS accessedAt, bytes, origin,
      cohort FROM resource_queries WHERE store_id = ? AND id = ?`,
      [storeId, id],
    )
  )[0];
  return saved ? queryInfoFromRow(saved) : undefined;
}

export async function querySqliteCohortStats(
  db: ResourceSqliteDatabase,
  storeId: number,
  statsOptions: ResourceStoreQueryStatsOptions,
): Promise<ResourceStoreQueryStats> {
  const [sql, params] = buildQueryCohortStatsSql(storeId, statsOptions);
  const result = (await db.all<QueryStatsRow>(sql, params))[0];
  return { count: result?.count ?? 0, bytes: result?.bytes ?? 0 };
}

export async function listSqliteContent(
  db: ResourceSqliteDatabase,
  storeId: number,
): Promise<StoredResourceContentInfo[]> {
  const content = await db.all<StoredResourceContentInfo>(
    `SELECT kind, id, bytes, origin, cohort, accessed_at AS accessedAt
      FROM resource_content WHERE store_id = ?`,
    [storeId],
  );
  const names = await db.all<ContentAliasInfo>(
    'SELECT kind, id, alias FROM resource_content_aliases WHERE store_id = ?',
    [storeId],
  );
  const byId = groupContentAliases(names);
  return content.map((info) => {
    const aliases = byId.get(`${info.kind}:${info.id}`);
    return { ...info, ...(aliases?.length ? { aliases } : {}) };
  });
}

/**
 * SQLite keeps a row's size and recency behind its body, so listing the whole table reads every
 * stored byte. Going through the aliases reads only the artifacts that can be resident.
 */
export async function readSqliteAliasedArtifacts(
  db: ResourceSqliteDatabase,
  storeId: number,
  maxBytes: number,
): Promise<StoredResourceContent[]> {
  const names = await db.all<ContentAliasInfo>(
    `SELECT kind, id, alias FROM resource_content_aliases
      WHERE store_id = ? AND kind = 'artifact'`,
    [storeId],
  );
  // length() of a BLOB comes from the row header; the body is not loaded.
  const content = await db.all<StoredResourceContentInfo & { size: number }>(
    `SELECT kind, id, bytes, origin, cohort, accessed_at AS accessedAt,
        COALESCE(length(data), 0) AS size FROM resource_content
      WHERE store_id = ? AND kind = 'artifact' AND id IN
        (SELECT id FROM resource_content_aliases WHERE store_id = ? AND kind = 'artifact')
      ORDER BY accessed_at DESC, id`,
    [storeId, storeId],
  );
  const byId = groupContentAliases(names);
  const selected: StoredResourceContentInfo[] = [];
  let remaining = maxBytes;
  for (const { size, ...info } of content) {
    const aliases = byId.get(`${info.kind}:${info.id}`) ?? [];
    // The recorded size is not trusted: a row that is larger than it says must not pass.
    if (Math.max(info.bytes, size) * aliases.length > remaining) continue;
    remaining -= size * aliases.length;
    selected.push({ ...info, aliases });
  }
  const bodies = new Map<string, Uint8Array>();
  for (let offset = 0; offset < selected.length; offset += 400) {
    const ids = selected.slice(offset, offset + 400).map((entry) => entry.id);
    // A native driver may bind an empty array as NULL.
    const batch = await db.all<{ id: string; data: Uint8Array | null }>(
      `SELECT id, data FROM resource_content
        WHERE store_id = ? AND kind = 'artifact' AND id IN (${ids.map(() => '?').join(',')})`,
      [storeId, ...ids],
    );
    for (const { id, data } of batch) bodies.set(id, new Uint8Array(data ?? []));
  }
  return selected.flatMap((info) => {
    const data = bodies.get(info.id);
    return data ? [{ ...info, data }] : [];
  });
}
