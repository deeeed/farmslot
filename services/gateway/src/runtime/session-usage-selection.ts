import {
  type GateCostSummary,
  primaryRoleForFlow,
  type Run,
  type RunnerSessionUsage,
  sessionUsageIncludesPriorRun,
} from '@farmslot/protocol';
import { pipelineReviewReceipts } from '@farmslot/review-dispatch';

import {
  mergeRunSessionReceipts,
  registerContextSessionUsage,
  sessionUsageKey,
  upsertSessionUsage,
} from './agent-session-rows.js';

export const isReviewSession = (row: RunnerSessionUsage): boolean => row.role === 'review';
export const isHelperSession = (row: RunnerSessionUsage): boolean =>
  row.kind === 'helper' ||
  row.identityKind === 'request' ||
  row.runner?.startsWith('api:') === true;

/** Canonical receipts first; old result/metric-only records remain readable. */
export function allRunSessionUsageReceipts(run: Run): RunnerSessionUsage[] {
  return sessionUsageInventory(run, []);
}

/** Family observability includes historical pipeline-only attempts. Gate reads use the ledger. */
export function familyRunSessionUsageReceipts(run: Run): RunnerSessionUsage[] {
  return sessionUsageInventory(run, pipelineReviewReceipts(run));
}

function sessionUsageInventory(
  run: Run,
  pipeline: readonly RunnerSessionUsage[],
): RunnerSessionUsage[] {
  let rows = registerContextSessionUsage(run, run.updatedAt) ?? [];
  for (const review of run.engineState?.publishGate?.reviews ?? []) {
    if (!review.usage) continue;
    const usage = review.usage;
    const receipt: RunnerSessionUsage = {
      ...usage,
      costUsd: usage.costUsd ?? null,
      costStatus: usage.costStatus,
      costReason: usage.costReason,
      runner: usage.runner ?? review.runner,
      runnerSessionId: usage.runnerSessionId ?? review.reviewerSessionId,
      model: review.model ?? usage.model ?? null,
      role: 'review',
      runId: run.id,
      flowType: run.flowType,
    };
    rows = sessionUsageKey(receipt) ? upsertSessionUsage(rows, receipt) : [...rows, receipt];
  }

  if (pipeline.length) rows = mergeRunSessionReceipts(rows, pipeline);

  if (
    !rows.some(
      (row) =>
        (!isReviewSession(row) ||
          (row.role === primaryRoleForFlow(run.flowType) &&
            row.runnerSessionId === run.metrics.runnerSessionId)) &&
        !isHelperSession(row) &&
        row.source !== 'unavailable' &&
        row.totalTokens != null,
    )
  ) {
    const m = run.metrics;
    const split = [
      m.sessionInputTokens,
      m.sessionOutputTokens,
      m.sessionCacheRead,
      m.sessionCacheCreation,
    ];
    const legacyTotal =
      m.sessionTotalTokens != null && m.sessionTotalTokens > 0
        ? m.sessionTotalTokens
        : split.reduce<number>(
            (sum, value) => sum + (typeof value === 'number' && Number.isFinite(value) ? value : 0),
            0,
          );
    if (
      m.sessionTotalTokens != null ||
      m.sessionTurns != null ||
      split.some((value) => value != null)
    ) {
      const legacy: RunnerSessionUsage = {
        runner: m.runner,
        model: m.model,
        actualModel: m.actualModel,
        runnerSessionId:
          m.sessionUsageScope === 'review-generation-delta' ? null : m.runnerSessionId,
        runnerSessionPath: m.runnerSessionPath,
        role: primaryRoleForFlow(run.flowType),
        runId: run.id,
        flowType: run.flowType,
        source: 'runner-transcript',
        measuredAt: run.updatedAt,
        turns: m.sessionTurns,
        inputTokens: m.sessionInputTokens,
        outputTokens: m.sessionOutputTokens,
        cacheRead: m.sessionCacheRead,
        cacheCreation: m.sessionCacheCreation,
        totalTokens: legacyTotal,
        costUsd: m.costEstimate,
        costStatus: m.costEstimate == null ? 'unpriced' : 'estimated',
        ...(m.costEstimate == null ? { costReason: 'Legacy worker cost is unavailable' } : {}),
      };
      rows = sessionUsageKey(legacy) ? upsertSessionUsage(rows, legacy) : [...rows, legacy];
    }
  }
  return rows.map<RunnerSessionUsage>((row) => {
    const priced =
      row.source !== 'unavailable' &&
      !row.error &&
      row.costStatus !== 'unpriced' &&
      typeof row.costUsd === 'number' &&
      Number.isFinite(row.costUsd) &&
      row.costUsd >= 0;
    return {
      ...row,
      costUsd: priced ? row.costUsd : null,
      costStatus: priced ? 'estimated' : 'unpriced',
      costReason: priced
        ? undefined
        : (row.costReason ?? row.error ?? 'No verified price for this historical session'),
    };
  });
}

/** Accounting accepts verified tokens or USD independently; inventories retain all rows. */
export function runSessionUsageReceipts(run: Run): RunnerSessionUsage[] {
  return capturedSessionUsage(allRunSessionUsageReceipts(run));
}

export function capturedSessionUsage(rows: readonly RunnerSessionUsage[]): RunnerSessionUsage[] {
  return rows.filter(
    (row) =>
      row.source !== 'unavailable' &&
      !row.error &&
      (row.totalTokens != null || row.costUsd != null),
  );
}

/** Family totals use attributable receipts while keeping inherited captures in their inventory. */
export function familySessionUsageContributions(
  runs: readonly Run[],
  inventory: (run: Run) => readonly RunnerSessionUsage[],
) {
  return sessionUsageContributions(runs, inventory, { omitInheritedLifetime: true });
}

/** Cumulative receipt counters a later observation of the same conversation can only grow. */
const CONTRIBUTION_COUNTERS = [
  'inputTokens',
  'outputTokens',
  'cacheRead',
  'cacheCreation',
  'reasoningOutputTokens',
  'totalTokens',
  'turns',
  'costUsd',
] as const;
type Counter = (typeof CONTRIBUTION_COUNTERS)[number];

/** Attribute only a conversation's growth to a later run; never sum warm snapshots. */
export function sessionUsageContributions(
  runs: readonly Run[],
  inventory: (run: Run) => readonly RunnerSessionUsage[] = allRunSessionUsageReceipts,
  options: { omitInheritedLifetime?: boolean } = {},
): Map<string, RunnerSessionUsage[]> {
  const result = new Map<string, RunnerSessionUsage[]>();
  const counters = CONTRIBUTION_COUNTERS;
  const seen = new Map<string, Partial<Record<Counter, number>>>();
  const unknownInheritedCost = new Set<string>();
  for (const run of [...runs].sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
  )) {
    const contributions: RunnerSessionUsage[] = [];
    for (const row of capturedSessionUsage(inventory(run))) {
      if (row.scope === 'run-delta') {
        const key = sessionUsageKey(row);
        if (key) {
          const baseline = { ...seen.get(key) };
          for (const field of counters) {
            const value = row[field];
            if (typeof value === 'number' && Number.isFinite(value))
              baseline[field] = (baseline[field] ?? 0) + value;
          }
          seen.set(key, baseline);
        }
        contributions.push(row);
        continue;
      }
      const key = sessionUsageKey(row);
      const inherited = options.omitInheritedLifetime && sessionUsageIncludesPriorRun(row);
      if (key && inherited && row.costUsd == null) unknownInheritedCost.add(key);
      const previous = key ? seen.get(key) : undefined;
      const highWater = { ...previous };
      const contribution = { ...row };
      let contributes = !previous;
      // Partial readings may observe USD and tokens separately. Neither dimension
      // can erase the other's verified baseline or be counted a second time.
      for (const field of counters) {
        const value = row[field];
        if (typeof value !== 'number' || !Number.isFinite(value)) continue;
        const before = previous?.[field];
        if (field === 'costUsd' && key && unknownInheritedCost.delete(key)) {
          // The first lifetime USD read after an unpriced inherited snapshot sets the baseline.
          highWater[field] = before === undefined ? value : Math.max(before, value);
          contribution.costUsd = null;
          continue;
        }
        contribution[field] = before === undefined ? value : Math.max(0, value - before);
        if (before === undefined || value > before) contributes = true;
        highWater[field] = before === undefined ? value : Math.max(before, value);
      }
      if (key) seen.set(key, highWater);
      // An inherited observation is still a high-water mark for the next receipt.
      if (contributes && !inherited) contributions.push(contribution);
    }
    result.set(run.id, contributions);
  }
  return result;
}

export function sessionUsageNumber(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

export function sessionCosts(
  rows: readonly GateCostSummary[],
  inventory: readonly GateCostSummary[] = rows,
): GateCostSummary {
  const complete =
    inventory.length > 0 &&
    inventory.every(
      (row) => typeof row.costUsd === 'number' && Number.isFinite(row.costUsd) && row.costUsd >= 0,
    );
  return complete
    ? { costUsd: rows.reduce((sum, row) => sum + sessionUsageNumber(row.costUsd), 0) }
    : {
        costUsd: null,
        costReason:
          inventory.length && inventory.every((row) => row.costReason === 'local, unpriced')
            ? 'local, unpriced'
            : 'Includes unpriced or uncaptured sessions',
      };
}
