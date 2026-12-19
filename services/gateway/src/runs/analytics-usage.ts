import {
  addUsageTotals,
  type AnalyticsRecordUsage,
  type AnalyticsUsageRole,
  type AnalyticsUsageSlice,
  type AnalyticsUsageTotals,
  emptyUsageTotals,
  estimateNativeSessionCostUsd,
  type LiveSessionUsage,
  recordedSessionCost,
  resolveNativeSessionModelRates,
  type Run,
  type RunnerSessionUsage,
  type UsageBillingMode,
} from '@farmslot/protocol';
import { type CostPhaseName, runCostSessions } from '@farmslot/review-dispatch';

import { modelRouteProvider } from '../runners/usage-billing.js';

// Usage block for analytics sink records (schema v3). Pure: billing comes from an injected
// resolver over declarative runner metadata; dedup comes from the run-detail cost session set.

export type UsageBillingResolver = (
  runner: string | null,
  model: string | null,
) => UsageBillingMode;

interface SliceTokens {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
}

export interface UsageSliceInput {
  tokens: SliceTokens;
  model: string;
  billing: UsageBillingMode;
  seat: string | null;
  role: AnalyticsUsageRole;
  sessionId: string | null;
  /** Recorded USD for the receipt, or null when unpriced or missing. */
  recordedCostUsd: number | null;
  /** When the usage happened, for dated reference rates. */
  at: string;
}

const count = (value: number | null | undefined): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;

/**
 * Local inference reports $0. Its value is a shadow amount at the model's reference rate, or
 * unpriced when no reference rate exists — never a fabricated $0.
 */
function sliceValueUsd(input: UsageSliceInput): number | null {
  if (input.billing !== 'local') return input.recordedCostUsd;
  if (input.recordedCostUsd !== null && input.recordedCostUsd > 0) return input.recordedCostUsd;
  return estimateNativeSessionCostUsd(input.model, input.tokens, input.at) ?? null;
}

export function usageSlice(input: UsageSliceInput): AnalyticsUsageSlice {
  const value = sliceValueUsd(input);
  const rates = resolveNativeSessionModelRates(input.model, input.at);
  const savings = rates
    ? (input.tokens.cacheReadTokens * Math.max(0, rates.input - rates.cacheRead)) / 1_000_000
    : 0;
  return {
    ...input.tokens,
    valueUsd: value ?? 0,
    billedUsd: input.billing === 'metered' ? (value ?? 0) : 0,
    cacheSavingsUsd: savings,
    receipts: 1,
    unpricedReceipts: value === null ? 1 : 0,
    model: input.model,
    provider: modelRouteProvider(input.model),
    billing: input.billing,
    seat: input.seat,
    role: input.role,
    sessionId: input.sessionId,
  };
}

function receiptTokens(receipt: RunnerSessionUsage): SliceTokens {
  const tokens = {
    inputTokens: count(receipt.inputTokens),
    outputTokens: count(receipt.outputTokens),
    cacheReadTokens: count(receipt.cacheRead),
    cacheWriteTokens: count(receipt.cacheCreation),
    reasoningTokens: count(receipt.reasoningOutputTokens),
  };
  const summed =
    tokens.inputTokens + tokens.outputTokens + tokens.cacheReadTokens + tokens.cacheWriteTokens;
  return { ...tokens, totalTokens: count(receipt.totalTokens) || summed };
}

/** Phase priority for a conversation that served several phases (warm handoff, nudge reuse). */
const ROLE_BY_PHASE: ReadonlyArray<[CostPhaseName, AnalyticsUsageRole]> = [
  ['Implementation', 'worker'],
  ['Review', 'review'],
  ['Review fix', 'fix'],
  ['CI fix', 'fix'],
];

function roleForPhases(
  phases: readonly CostPhaseName[],
  receipt: RunnerSessionUsage,
): AnalyticsUsageRole {
  if (receipt.kind === 'helper') return 'helper';
  return ROLE_BY_PHASE.find(([phase]) => phases.includes(phase))?.[1] ?? 'other';
}

/** Coverage for a set of slices plus any sessions left to the run that owns them. */
export function usageFromSlices(
  slices: AnalyticsUsageSlice[],
  sharedSessions: number,
): AnalyticsRecordUsage {
  const totals = slices.reduce<AnalyticsUsageTotals>(
    (sum, slice) => addUsageTotals(sum, slice),
    emptyUsageTotals(),
  );
  const priced = totals.receipts - totals.unpricedReceipts;
  const coverage =
    priced === 0 ? 'tokens-only' : totals.unpricedReceipts || sharedSessions ? 'partial' : 'full';
  return { totals, slices, coverage, sharedSessions };
}

/**
 * Usage for a terminal run from the canonical run-cost session set. A conversation owned by an
 * earlier run (warm handoff, retained reviewer) is skipped here and counted where it started,
 * so summing records across runs never double-counts it. Undefined when nothing was captured.
 */
export function buildRunUsage(
  run: Run,
  resolveBilling: UsageBillingResolver,
): AnalyticsRecordUsage | undefined {
  const runModel = run.metrics?.actualModel ?? run.metrics?.model ?? null;
  const runRunner = run.metrics?.runner ?? null;
  const slices: AnalyticsUsageSlice[] = [];
  let shared = 0;
  for (const session of runCostSessions(run)) {
    if (session.shared) {
      shared++;
      continue;
    }
    const { receipt } = session;
    const model = receipt.actualModel ?? receipt.model ?? runModel ?? 'unknown';
    const role = roleForPhases(session.phases, receipt);
    slices.push(
      usageSlice({
        tokens: receiptTokens(receipt),
        model,
        billing: resolveBilling(receipt.runner ?? runRunner, model),
        seat: role === 'worker' ? (run.metrics?.providerAccountLabel ?? null) : null,
        role,
        sessionId: receipt.runnerSessionId ?? null,
        recordedCostUsd: recordedSessionCost(receipt),
        at: receipt.completedAt ?? receipt.measuredAt,
      }),
    );
  }
  if (!slices.length && !shared) return undefined;
  return usageFromSlices(slices, shared);
}

/** Usage for a closed native chat or Co-Pilot session from its final live usage reading. */
export function buildNativeSessionUsage(
  live: LiveSessionUsage,
  billing: UsageBillingMode,
  fallbackModel: string | null,
): AnalyticsRecordUsage | undefined {
  if (!live.available && live.totalTokens == null) return undefined;
  const model = live.model ?? fallbackModel ?? 'unknown';
  const tokens: SliceTokens = {
    inputTokens: count(live.inputTokens),
    outputTokens: count(live.outputTokens),
    cacheReadTokens: count(live.cacheReadTokens),
    cacheWriteTokens: count(live.cacheWriteTokens),
    reasoningTokens: count(live.reasoningTokens),
    totalTokens: count(live.totalTokens),
  };
  const recorded =
    live.costSource === 'local-free'
      ? 0
      : live.available && typeof live.costUsd === 'number' && Number.isFinite(live.costUsd)
        ? live.costUsd
        : null;
  return usageFromSlices(
    [
      usageSlice({
        tokens,
        model,
        billing,
        seat: null,
        role: 'chat',
        sessionId: live.runnerSessionId ?? live.nativeSessionId ?? null,
        recordedCostUsd: recorded,
        at: live.observedAt,
      }),
    ],
    0,
  );
}
