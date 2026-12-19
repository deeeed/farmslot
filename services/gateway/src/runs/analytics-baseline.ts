import type {
  AnalyticsRecord,
  AnalyticsUsageSlice,
  Run,
  RunAnalyticsRecord,
  RunnerSessionUsage,
} from '@farmslot/protocol';

import { isRunRecord, latestAnalyticsRecords } from './analytics-aggregate.js';

// A family run can leave the live store (archive, retention) while its sink record stays. The
// cross-run accounting needs its observations in order, or a later run of the family would count
// a shared conversation's earlier lifetime again. Its record holds exactly what it counted, so
// it re-enters the ordered accounting as a run whose receipts are those counted amounts
// (`scope: 'run-delta'`): later lifetime readings subtract them once, and genuine run deltas
// of later runs stay untouched.

/** Latest run records per family, indexed once for a whole backfill. */
export function familyRecordIndex(
  sink: readonly AnalyticsRecord[],
): Map<string, RunAnalyticsRecord[]> {
  const index = new Map<string, RunAnalyticsRecord[]>();
  for (const record of latestAnalyticsRecords(sink)) {
    if (!isRunRecord(record) || !record.familyId) continue;
    const members = index.get(record.familyId);
    if (members) members.push(record);
    else index.set(record.familyId, [record]);
  }
  return index;
}

/** The receipt role each analytics role is read back from (`receiptRole` in analytics-usage). */
const ROLE_RECEIPT: Readonly<Record<AnalyticsUsageSlice['role'], string>> = {
  worker: 'primary',
  review: 'review',
  fix: 'review-fix',
  helper: 'helper',
  chat: 'chat',
  other: 'other',
};

function countedReceipt(
  record: RunAnalyticsRecord,
  slice: AnalyticsUsageSlice,
  sessionId: string,
): RunnerSessionUsage {
  const priced = slice.unpricedReceipts === 0;
  return {
    runner: slice.runner ?? record.runner,
    runnerSessionId: sessionId,
    scope: 'run-delta',
    role: ROLE_RECEIPT[slice.role],
    ...(slice.role === 'helper' ? { kind: 'helper' as const } : {}),
    inputTokens: slice.inputTokens,
    outputTokens: slice.outputTokens,
    cacheRead: slice.cacheReadTokens,
    cacheCreation: slice.cacheWriteTokens,
    reasoningOutputTokens: slice.reasoningTokens,
    totalTokens: slice.totalTokens,
    costUsd: priced ? slice.valueUsd : null,
    costStatus: priced ? 'estimated' : 'unpriced',
    source: 'runner-transcript',
    measuredAt: record.ts,
  };
}

/**
 * Family runs that are in the sink but no longer in the live store, as stand-in runs whose
 * receipts are what each one counted. They order by their original start time.
 */
export function departedFamilyRuns(
  familyRecords: readonly RunAnalyticsRecord[],
  run: Run,
  liveFamilyRunIds: ReadonlySet<string>,
): Run[] {
  const departed: Run[] = [];
  for (const record of familyRecords) {
    if (record.runId === run.id || liveFamilyRunIds.has(record.runId)) continue;
    const sessionUsage = (record.usage?.slices ?? []).flatMap((slice) =>
      slice.sessionId ? [countedReceipt(record, slice, slice.sessionId)] : [],
    );
    if (!sessionUsage.length) continue;
    const createdAt = new Date(Date.parse(record.ts) - (record.wallMs ?? 0)).toISOString();
    departed.push({
      ...run,
      id: `departed:${record.runId}`,
      createdAt,
      updatedAt: record.ts,
      completedAt: record.ts,
      sessionUsage,
      steps: [],
      decisions: [],
      agentContexts: undefined,
      engineState: undefined,
      repeatReviewContext: undefined,
      reviewResult: undefined,
      liveSessionUsage: undefined,
      metrics: { nudgeCount: 0, model: record.model, runner: record.runner },
    });
  }
  return departed;
}
