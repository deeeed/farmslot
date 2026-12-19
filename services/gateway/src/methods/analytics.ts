import {
  ANALYTICS_RECORD_SCHEMA_VERSION,
  type AnalyticsBackfillParams,
  type AnalyticsBackfillResult,
  type AnalyticsQueryParams,
  type AnalyticsQueryResult,
  isTerminalRunStatus,
  type RunAnalyticsRecord,
} from '@farmslot/protocol';

import {
  aggregateAnalytics,
  appendAnalyticsRecord,
  buildAnalyticsRecord,
  readAllAnalyticsRecords,
  readAnalyticsRecords,
} from '../runs/analytics.js';
import { isRunRecord, resolveAnalyticsRange } from '../runs/analytics-aggregate.js';
import { getAllRuns, updateRun } from '../runs/store.js';

/**
 * Earliest record a query can need: the range start, or the start of the previous window when
 * the cost view compares against it. Older month files are skipped entirely.
 */
function readLowerBound(params: AnalyticsQueryParams, now: string): string | null {
  const range = resolveAnalyticsRange(params, now);
  if (!range.since) return null;
  if (!params.include?.includes('cost') || range.spanMs == null) return range.since;
  return new Date(Date.parse(range.since) - range.spanMs).toISOString();
}

/** Read-only aggregate over the analytics sink. */
export async function analyticsQuery(
  params: AnalyticsQueryParams = {},
): Promise<AnalyticsQueryResult> {
  const now = new Date().toISOString();
  const { records, parseFailures } = await readAnalyticsRecords({
    since: readLowerBound(params, now),
  });
  return aggregateAnalytics(records, params, now, parseFailures);
}

/**
 * Seed the sink: write a record for every terminal run in the store that the sink doesn't have.
 * Idempotent — dedups against existing sink records. With `enrich`, runs whose latest record
 * predates the current schema get a fresh record appended (last record wins at query time), so
 * history still in the store picks up usage and cost. Pruned runs keep their older record.
 */
export async function analyticsBackfill(
  params: AnalyticsBackfillParams = {},
): Promise<AnalyticsBackfillResult> {
  const { records } = await readAllAnalyticsRecords();
  const latest = new Map<string, RunAnalyticsRecord>();
  for (const record of records) if (isRunRecord(record)) latest.set(record.runId, record);
  let scanned = 0;
  let written = 0;
  let skipped = 0;
  let enriched = 0;
  for (const run of getAllRuns()) {
    if (!isTerminalRunStatus(run.status)) continue;
    scanned++;
    // Dedup on actual sink presence, not the analyticsEmittedAt flag: a run whose live emit set
    // the flag but failed to write (disk error) is absent from `latest`, so backfill recovers it.
    const existing = latest.get(run.id);
    if (existing) {
      if (params.enrich && existing.schemaVersion < ANALYTICS_RECORD_SCHEMA_VERSION) {
        await appendAnalyticsRecord(buildAnalyticsRecord(run, { backfilled: true }));
        enriched++;
      } else skipped++;
      continue;
    }
    await appendAnalyticsRecord(buildAnalyticsRecord(run, { backfilled: true }));
    // Persist the idempotency flag so a later updateRun on this run won't append a duplicate
    // sink line. updateRun's emit hook is a no-op here (analyticsEmittedAt is now set). This is
    // one updateRun per seeded run — acceptable for an operator command; query-time
    // dedup-by-runId is the safety net if a duplicate is ever written anyway.
    updateRun(run.id, { analyticsEmittedAt: run.completedAt ?? run.updatedAt });
    written++;
  }
  return { scanned, written, skipped, ...(params.enrich ? { enriched } : {}) };
}
