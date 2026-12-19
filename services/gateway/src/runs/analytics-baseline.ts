import type {
  AnalyticsRecord,
  AnalyticsUsageSlice,
  AnalyticsUsageTotals,
  RunAnalyticsRecord,
} from '@farmslot/protocol';

import { isRunRecord, latestAnalyticsRecords } from './analytics-aggregate.js';
import { usageFromSlices } from './analytics-usage.js';

// A family run can leave the live store (archive, retention) while its sink record stays. Its
// share of a shared conversation is then invisible to the store-based accounting, so a later
// run of the family would count the conversation's whole lifetime again. These pure helpers
// subtract what those departed runs already recorded, per conversation.

const AMOUNTS = [
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'reasoningTokens',
  'totalTokens',
  'valueUsd',
  'cacheSavingsUsd',
] as const satisfies ReadonlyArray<keyof AnalyticsUsageTotals>;

type Amounts = Record<(typeof AMOUNTS)[number], number>;

/** Conversation amounts recorded by this family's runs that are no longer in the live store. */
export function departedFamilyBaseline(
  sink: readonly AnalyticsRecord[],
  record: RunAnalyticsRecord,
  liveFamilyRunIds: ReadonlySet<string>,
): Map<string, Amounts> {
  const baseline = new Map<string, Amounts>();
  if (!record.familyId) return baseline;
  for (const other of latestAnalyticsRecords(sink)) {
    if (
      !isRunRecord(other) ||
      other.familyId !== record.familyId ||
      other.runId === record.runId ||
      liveFamilyRunIds.has(other.runId) ||
      other.ts > record.ts
    )
      continue;
    for (const slice of other.usage?.slices ?? []) {
      if (!slice.sessionId) continue;
      const sum = baseline.get(slice.sessionId) ?? {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        valueUsd: 0,
        cacheSavingsUsd: 0,
      };
      for (const field of AMOUNTS) sum[field] += slice[field];
      baseline.set(slice.sessionId, sum);
    }
  }
  return baseline;
}

/** Remove already-recorded amounts from this record's slices of the same conversations. */
export function applyDepartedBaseline(
  record: RunAnalyticsRecord,
  baseline: ReadonlyMap<string, Amounts>,
): RunAnalyticsRecord {
  const usage = record.usage;
  if (!usage || !baseline.size) return record;
  const remaining = new Map([...baseline].map(([id, amounts]) => [id, { ...amounts }]));
  let changed = false;
  const slices = usage.slices.map((slice): AnalyticsUsageSlice => {
    const left = slice.sessionId ? remaining.get(slice.sessionId) : undefined;
    if (!left) return slice;
    const next = { ...slice };
    for (const field of AMOUNTS) {
      const taken = Math.min(next[field], left[field]);
      next[field] -= taken;
      left[field] -= taken;
    }
    next.billedUsd = next.billing === 'metered' ? next.valueUsd : 0;
    changed = true;
    return { ...next, carried: true };
  });
  if (!changed) return record;
  return {
    ...record,
    usage: usageFromSlices(slices, slices.filter((slice) => slice.carried).length),
  };
}
