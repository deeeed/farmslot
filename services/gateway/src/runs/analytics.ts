import os from 'node:os';

import {
  type HostLoadSnapshot,
  isHeldForResultDecision,
  isTerminalRunStatus,
  type Run,
  type RunAnalyticsRecord,
} from '@farmslot/protocol';

import { captureRunResources, publishRunResources } from '../resources/run-changes.js';

import { getAllRuns, getRun } from './store/state.js';
import { departedFamilyRuns, familyRecordIndex } from './analytics-baseline.js';
import { buildAnalyticsRecord, hostFromSlotId, round2 } from './analytics-record.js';
import { appendAnalyticsRecord, readAllAnalyticsRecords } from './analytics-sink.js';
import { costAccountingRevision } from './cost-accounting-revision.js';

// Run analytics emission. Record building, sink I/O and aggregation live in the sibling
// analytics-* modules. See docs/plans/pipeline-ops-analytics-goal.md.

export { aggregateAnalytics } from './analytics-aggregate.js';
export { buildAnalyticsRecord } from './analytics-record.js';
export {
  appendAnalyticsRecord,
  readAllAnalyticsRecords,
  readAnalyticsRecords,
} from './analytics-sink.js';

const analyticsAppendTails = new Map<string, Promise<void>>();
/** Accounting revision and usage behind each run's last emitted record, for late usage. */
const emittedAccounting = new Map<string, { revision: string; usage: string }>();

/** Runs sharing this run's family: the scope of cross-run conversation accounting. */
export function analyticsFamilyRuns(run: Run): Run[] {
  if (!run.familyId) return [run];
  return getAllRuns().filter((candidate) => candidate.familyId === run.familyId);
}

const usageDigest = (record: RunAnalyticsRecord) => JSON.stringify(record.usage ?? null);

/**
 * Accounting inputs behind a record: the cost revision plus the attribution it does not cover
 * (receipt models and the funding seat), so a same-cost model correction also re-emits.
 */
function analyticsInputKey(run: Run): string {
  return JSON.stringify([
    costAccountingRevision(run),
    run.metrics?.providerAccountLabel ?? null,
    // Receipts without their own model fall back to the run's route and effective model.
    run.metrics?.runner ?? null,
    run.metrics?.model ?? null,
    run.metrics?.actualModel ?? null,
    run.accountUsage ?? null,
    (run.sessionUsage ?? []).map((row) => [row.model ?? null, row.actualModel ?? null]),
  ]);
}

/**
 * Rebuild a record with family runs that left the live store but whose sink records remain, so
 * the ordered conversation accounting still sees what they counted. Skips the sink read for a
 * run without a family or usage.
 */
export async function withDepartedFamily(
  run: Run,
  record: RunAnalyticsRecord,
  familyRuns: readonly Run[],
  opts?: { backfilled?: boolean },
  familyRecords?: readonly RunAnalyticsRecord[],
): Promise<RunAnalyticsRecord> {
  if (!run.familyId || !record.usage) return record;
  const members =
    familyRecords ??
    familyRecordIndex((await readAllAnalyticsRecords()).records).get(run.familyId) ??
    [];
  const departed = departedFamilyRuns(members, run, new Set(familyRuns.map((member) => member.id)));
  return departed.length
    ? buildAnalyticsRecord(run, { ...opts, familyRuns: [...familyRuns, ...departed] })
    : record;
}

/**
 * Snapshot machine pressure at prepare start. `load1`/`freeMemPct` reflect the ORCHESTRATOR
 * (gateway) host — accurate for local slots; for remote slots this is the orchestrator's load,
 * not the remote node's (reading remote loadavg over ssh is deferred). `activeRunsOnHost` is
 * exact per slot-host, computed from the live run store.
 */
export function captureHostLoadSnapshot(slotId: string | null): HostLoadSnapshot {
  const host = hostFromSlotId(slotId);
  const total = os.totalmem();
  let activeRunsOnHost = 0;
  for (const r of getAllRuns()) {
    if (r.slotId && hostFromSlotId(r.slotId) === host && !isTerminalRunStatus(r.status)) {
      activeRunsOnHost++;
    }
  }
  return {
    load1: round2(os.loadavg()[0]),
    freeMemPct: total > 0 ? round2((os.freemem() / total) * 100) : 0,
    activeRunsOnHost,
  };
}

/**
 * A restart re-projects a failed run to `needs-decision` (ADR-065 Amendment 7).
 * Queries keep each run's latest record, so a newer one stops the old failure
 * from counting; the run's next terminal record replaces it.
 */
export async function recordHeldResultAnalytics(run: Run): Promise<void> {
  if (!isHeldForResultDecision(run)) return;
  const familyRuns = analyticsFamilyRuns(run);
  const record = buildAnalyticsRecord(run, { familyRuns });
  await appendAnalyticsRecord(await withDepartedFamily(run, record, familyRuns));
}

/**
 * Emit the analytics record for a run that has just reached a terminal state. Returns the append
 * promise (which rejects on a sink-write failure), or null when nothing was emitted (non-terminal,
 * already emitted, or a build failure).
 *
 * `run.analyticsEmittedAt` is set only after the append durably succeeds, so it means "written",
 * not "attempted". Callers choose how to treat the promise: updateRun fires-and-forgets (a dropped
 * append leaves the run un-flagged and recoverable via backfill); archiveRun/deleteRun await it and
 * skip eviction on rejection so a run is never pruned before its record lands. A second emit within
 * the append window can write a duplicate line — harmless, since the query layer dedups by runId.
 */
export function emitAnalyticsForTerminalRun(
  run: Run,
  opts?: { backfilled?: boolean },
): Promise<void> | null {
  if (!isTerminalRunStatus(run.status)) return null;
  const emitted = emittedAccounting.get(run.id);
  if (run.analyticsEmittedAt && !emitted) return null;
  let record: RunAnalyticsRecord;
  let revision: string;
  let familyRuns: Run[];
  // The tail rebuilds from the call-time run, not the object later writes replace fields on.
  let snapshot: Run;
  try {
    // Revision and record are built synchronously — keep them inside the try so a malformed run
    // can't throw out of updateRun/archiveRun/deleteRun. A build failure leaves the run
    // un-emitted (flag unset) and recoverable via analyticsBackfill.
    revision = analyticsInputKey(run);
    // Usage can land after the terminal record (worker discovery at slot release). Only a changed
    // accounting revision is rebuilt, and only changed usage is appended; the query keeps the
    // latest record per run. After a restart, `analytics.backfill --enrich` repairs instead.
    if (run.analyticsEmittedAt && emitted?.revision === revision) return null;
    familyRuns = analyticsFamilyRuns(run);
    snapshot = { ...run };
    record = buildAnalyticsRecord(snapshot, { ...opts, familyRuns });
  } catch (err) {
    console.warn(
      `[analytics] failed to build record for run ${run.id}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
  if (run.analyticsEmittedAt && emitted?.usage === usageDigest(record)) {
    emittedAccounting.set(run.id, { revision, usage: emitted.usage });
    return null;
  }
  // Snapshot the record at call time, then append behind any in-flight write for
  // this run. Concurrent appendFile calls are unordered; last-record-wins query
  // would otherwise keep a stale failure row after a force-complete override.
  const emittedAt = run.completedAt ?? run.updatedAt ?? run.createdAt;
  const previous = analyticsAppendTails.get(run.id) ?? Promise.resolve();
  // Store and return the same tail. A separate `finally` promise would reject
  // unobserved and could terminate the gateway; the map would also retain it
  // because cleanup compared against `next` instead of that wrapper.
  const tail = previous
    .catch(() => undefined)
    .then(() => withDepartedFamily(snapshot, record, familyRuns, opts))
    .then((settled) =>
      appendAnalyticsRecord(settled).then(() => {
        emittedAccounting.set(run.id, { revision, usage: usageDigest(record) });
        // A later hatch mutates this same object to a new completedAt. Stamping
        // the old failure timestamp would block a retry if the override append
        // then failed.
        if (run.completedAt && run.completedAt !== emittedAt) return;
        run.analyticsEmittedAt = emittedAt;
        // The flag is part of the served run: publish it like any other run write, so readers
        // (and the run list version) see the change. An archived or deleted run has already
        // published its removal and is no longer listed.
        if (getRun(run.id) === run) publishRunResources(captureRunResources(run));
      }),
    )
    .finally(() => {
      if (analyticsAppendTails.get(run.id) === tail) analyticsAppendTails.delete(run.id);
    });
  analyticsAppendTails.set(run.id, tail);
  return tail;
}
