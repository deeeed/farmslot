import {
  preferRunUsageReceipt,
  recordedSessionCost,
  type ReviewChainEntry,
  reviewChainForRun,
  type Run,
  type RunnerSessionUsage,
} from '@farmslot/protocol';

import { resolveReviewMode } from './catalog.js';

export interface WarmReviewCostContext {
  deltaCostUsd: number | null;
  chainTotalCostUsd: number | null;
}

export interface ResolvedWarmReviewReceipts {
  rows: readonly RunnerSessionUsage[];
  warmReview: WarmReviewCostContext | null;
}

function finiteNonNegative(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function roundUsd(value: number): number {
  return Number(value.toFixed(10));
}

function reviewSessionIdentity(row: RunnerSessionUsage): string | null {
  return row.runner && row.runnerSessionId
    ? JSON.stringify([row.runner, row.runnerSessionId])
    : null;
}

function collectSharedReviewSessions(
  rows: readonly RunnerSessionUsage[],
  priorSessions: ReadonlySet<string>,
): Map<string, RunnerSessionUsage> {
  const shared = new Map<string, RunnerSessionUsage>();
  for (const row of rows) {
    if (
      row.role !== 'review' ||
      row.scope === 'run-delta' ||
      !row.runnerSessionId ||
      !priorSessions.has(row.runnerSessionId)
    )
      continue;
    const key = reviewSessionIdentity(row);
    if (!key) continue;
    const prev = shared.get(key);
    shared.set(key, prev ? preferRunUsageReceipt(prev, row) : row);
  }
  return shared;
}

function resolveWarmChainTotal(run: Run, fallbackSharedCost: number | null): number | null {
  const fromCurrent = finiteNonNegative(run.repeatReviewContext?.currentMetrics?.chainTotalCostUsd);
  if (fromCurrent !== null) return fromCurrent;
  const chain = reviewChainForRun(run);
  if (chain.length > 0 && chain.every((entry) => finiteNonNegative(entry.costUsd) !== null)) {
    return roundUsd(chain.reduce((sum, entry) => sum + (entry.costUsd ?? 0), 0));
  }
  return (
    finiteNonNegative(run.metrics.reviewChainUsageTotal?.costUsd) ??
    finiteNonNegative(fallbackSharedCost)
  );
}

/**
 * Allocate a warm review generation's verified incremental delta onto its resumed cumulative
 * transcript receipt so the run cost summary reports both `+$delta` and the cumulative chain total
 * instead of leaving the generation stuck as `1 lifetime cost unallocated`.
 */
export function resolveWarmReviewCostReceipts(
  run: Run,
  rows: readonly RunnerSessionUsage[],
  priorSessions: ReadonlySet<string>,
): ResolvedWarmReviewReceipts {
  if (run.flowType !== 'review-pr') return { rows, warmReview: null };
  const reviewMode = run.reviewResult?.session?.mode ?? resolveReviewMode({ run });
  if (reviewMode !== 'warm') return { rows, warmReview: null };

  const deltaCostUsd =
    finiteNonNegative(run.repeatReviewContext?.currentMetrics?.costUsd) ??
    (run.metrics.sessionUsageScope === 'review-generation-delta'
      ? finiteNonNegative(run.metrics.costEstimate)
      : null);
  const sharedReviewByKey = collectSharedReviewSessions(rows, priorSessions);
  const singleShared = sharedReviewByKey.size === 1 ? [...sharedReviewByKey.entries()][0] : null;
  const singleSharedCost = singleShared ? recordedSessionCost(singleShared[1]) : null;
  const chainTotalCostUsd = resolveWarmChainTotal(run, singleSharedCost);

  if (singleShared && singleSharedCost !== null && deltaCostUsd !== null) {
    const [targetKey] = singleShared;
    const allocatedRows = rows.map((row) =>
      row.role === 'review' && row.scope !== 'run-delta' && reviewSessionIdentity(row) === targetKey
        ? {
            ...row,
            scope: 'run-delta' as const,
            costUsd: deltaCostUsd,
            costStatus: 'estimated' as const,
            costReason: undefined,
          }
        : row,
    );
    return { rows: allocatedRows, warmReview: { deltaCostUsd, chainTotalCostUsd } };
  }

  const hasNativeDelta =
    sharedReviewByKey.size === 0 &&
    rows.some(
      (row) =>
        row.role === 'review' && row.scope === 'run-delta' && recordedSessionCost(row) !== null,
    );
  return hasNativeDelta && (deltaCostUsd !== null || chainTotalCostUsd !== null)
    ? { rows, warmReview: { deltaCostUsd, chainTotalCostUsd } }
    : { rows, warmReview: null };
}

export interface ReviewChainCostView {
  totalCostUsd: number | null;
  totalLabel: string | null;
  formatEntryCost: (entry: Pick<ReviewChainEntry, 'mode' | 'costUsd' | 'costReason'>) => string;
  formatEntryChainTotal: (
    entry: Pick<ReviewChainEntry, 'generation' | 'chainTotalCostUsd'>,
  ) => string | null;
}

/** Shared Review Chain cost presentation: per-generation `+delta` for warm + cumulative total. */
export function reviewChainCostView(
  chain: readonly Pick<
    ReviewChainEntry,
    'generation' | 'mode' | 'costUsd' | 'costReason' | 'chainTotalCostUsd'
  >[],
  formatCost: (value: number | null | undefined, reason?: string) => string,
): ReviewChainCostView {
  const lastChainTotal =
    chain.length > 0 ? finiteNonNegative(chain[chain.length - 1]?.chainTotalCostUsd) : null;
  const allPriced =
    chain.length > 0 && chain.every((entry) => finiteNonNegative(entry.costUsd) !== null);
  const totalCostUsd =
    lastChainTotal ??
    (allPriced ? roundUsd(chain.reduce((sum, entry) => sum + (entry.costUsd ?? 0), 0)) : null);
  return {
    totalCostUsd,
    totalLabel: totalCostUsd != null ? `Total ${formatCost(totalCostUsd)}` : null,
    formatEntryCost: (entry) => {
      const amount = finiteNonNegative(entry.costUsd);
      if (amount === null) return entry.costReason ?? 'Cost unavailable';
      const formatted = formatCost(amount);
      return entry.mode === 'warm' ? `+${formatted}` : formatted;
    },
    formatEntryChainTotal: (entry) => {
      const cumulative = finiteNonNegative(entry.chainTotalCostUsd);
      return cumulative !== null && entry.generation > 1 ? `${formatCost(cumulative)} total` : null;
    },
  };
}
