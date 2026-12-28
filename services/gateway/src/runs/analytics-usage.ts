import {
  type AccountUsageSegment,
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
  splitUsageByAccount,
  type UsageBillingMode,
} from '@farmslot/protocol';
import { runCostReceipts } from '@farmslot/review-dispatch';

import { modelRouteProvider } from '../runners/usage-billing.js';
import { sessionUsageKey } from '../runtime/agent-session-rows.js';
import {
  capturedSessionUsage,
  familyRunSessionUsageReceipts,
  isHelperSession,
  sessionUsageContributions,
} from '../runtime/session-usage-selection.js';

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
  /** Which account paid for which part, when recorded. */
  accounts?: readonly AccountUsageSegment[];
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

const sharedReceipt = (costUsd: number | null) => ({
  receipts: 0,
  unpricedReceipts: 0,
  ...(costUsd === null ? { unpricedShare: true as const } : {}),
});

/**
 * The slice, or one slice per account when several paid for the session. Only subscription usage
 * belongs to an account. The first slice carries the receipt, so it still counts once.
 */
export function accountSlices(input: UsageSliceInput): AnalyticsUsageSlice[] {
  if (input.billing !== 'subscription' || !input.accounts?.length) return [usageSlice(input)];
  const parts = splitUsageByAccount(
    { ...input.tokens, costUsd: input.recordedCostUsd },
    input.accounts,
  );
  return parts.map(({ accountRef, usage: { costUsd, ...tokens } }, index) => ({
    ...usageSlice({ ...input, tokens, recordedCostUsd: costUsd }),
    ...(accountRef ? { accountRef } : {}),
    ...(index > 0 ? sharedReceipt(costUsd) : {}),
  }));
}

/** Segments usable for a receipt that is only part of its session: those of a single account. */
function soleAccount(
  segments: readonly AccountUsageSegment[] | undefined,
): readonly AccountUsageSegment[] | undefined {
  return new Set(segments?.map(({ accountRef }) => accountRef)).size === 1 ? segments : undefined;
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

/** Role priority for a conversation that served several roles (warm handoff, nudge reuse). */
const ROLE_PRIORITY: ReadonlyArray<[readonly string[], AnalyticsUsageRole]> = [
  [['primary', 'dev', 'fix-bug'], 'worker'],
  [['review'], 'review'],
  [['review-fix', 'ci-fix'], 'fix'],
];

function receiptRole(receipt: RunnerSessionUsage): AnalyticsUsageRole {
  if (isHelperSession(receipt)) return 'helper';
  const roles = [receipt.role, ...(receipt.roles ?? [])];
  return ROLE_PRIORITY.find(([names]) => roles.some((r) => r && names.includes(r)))?.[1] ?? 'other';
}

/** Coverage for a set of slices; `sharedSessions` counts conversations carried from earlier runs. */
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
    totals.receipts === 0 || (priced > 0 && !totals.unpricedReceipts)
      ? 'full'
      : priced === 0
        ? 'tokens-only'
        : 'partial';
  return { totals, slices, coverage, sharedSessions };
}

/**
 * One slice per model when the receipt carries a complete per-model breakdown (every entry
 * priced, or none, and tokens adding up); otherwise one slice for the whole receipt.
 */
function receiptModels(
  receipt: RunnerSessionUsage,
  model: string,
): Array<{ model: string; tokens: SliceTokens; cost: number | null }> {
  const whole = [{ model, tokens: receiptTokens(receipt), cost: recordedSessionCost(receipt) }];
  const entries = Object.entries(receipt.modelUsage ?? {});
  if (entries.length < 2) return whole;
  const priced = entries.filter(([, u]) => typeof u.costUsd === 'number');
  const tokens = entries.reduce((sum, [, u]) => sum + u.totalTokens, 0);
  const receiptCost = recordedSessionCost(receipt);
  const modelCost = priced.reduce((sum, [, u]) => sum + (u.costUsd ?? 0), 0);
  // Split only a breakdown that reproduces the receipt: same tokens, and the same subtotal.
  // An unpriced receipt stays whole: its receipt counts once and its models share one warning.
  const consistent =
    tokens === count(receipt.totalTokens) &&
    receiptCost !== null &&
    priced.length === entries.length &&
    Math.abs(modelCost - receiptCost) <= 0.000_001;
  if (!consistent) return whole;
  return entries.map(([name, u]) => ({
    model: name,
    tokens: {
      inputTokens: count(u.inputTokens),
      outputTokens: count(u.outputTokens),
      cacheReadTokens: count(u.cacheRead),
      cacheWriteTokens: count(u.cacheCreation),
      reasoningTokens: count(u.reasoningOutputTokens),
      totalTokens: count(u.totalTokens),
    },
    cost: u.costUsd ?? null,
  }));
}

/**
 * Every captured receipt of a run: the gateway inventory (canonical receipts, agent contexts,
 * live gate reviews, pipeline outputs) plus the identified reviews and attempts run detail
 * recovers from the latest ready decision. `runCostReceipts` memoises by object identity, so
 * it reads a fresh copy; a rebuilt record never sees receipts the run has since replaced.
 */
export function analyticsReceiptInventory(run: Run): RunnerSessionUsage[] {
  const base = familyRunSessionUsageReceipts(run);
  // Only measured rows identify a session already covered; an unavailable placeholder must not
  // hide the measured observation run detail recovers for the same conversation.
  const measured = capturedSessionUsage(base);
  const keys = new Set(measured.map(sessionUsageKey).filter((key): key is string => !!key));
  const hasReviewer = measured.some((row) => row.role === 'review');
  const recovered = runCostReceipts({ ...run, costAccountingRevision: undefined }).filter((row) => {
    const key = sessionUsageKey(row);
    // A lifetime reading of a known session is safe to add: the ordered accounting keeps the most
    // complete one. A second run delta for a known session would be counted twice.
    if (key) return !keys.has(key) || row.scope !== 'run-delta';
    return row.role === 'review' && !hasReviewer;
  });
  return recovered.length ? [...base, ...recovered] : base;
}

/**
 * Usage for a terminal run from the canonical cross-run session accounting
 * (`sessionUsageContributions`): a conversation shared with earlier runs of the family (warm
 * handoff, retained reviewer) contributes only its growth here, so the family's records add up
 * to each conversation's final lifetime exactly once. Undefined when nothing was captured.
 */
export function buildRunUsage(
  run: Run,
  resolveBilling: UsageBillingResolver,
  familyRuns: readonly Run[] = [run],
): AnalyticsRecordUsage | undefined {
  // Persisted history can predate required fields; the inventory walks steps and decisions.
  const runs = [run, ...familyRuns.filter((r) => r.id !== run.id)].map((r) => ({
    ...r,
    steps: r.steps ?? [],
    decisions: r.decisions ?? [],
    metrics: r.metrics ?? { nudgeCount: 0, model: null, runner: null },
  }));
  const contributions = sessionUsageContributions(runs, analyticsReceiptInventory).get(run.id);
  if (!contributions?.length)
    // Receipts fully attributed to earlier family runs still mean "measured, nothing new here",
    // never "no usage captured" (which would fall back to lifetime metric tokens).
    return runs[0] && capturedSessionUsage(analyticsReceiptInventory(runs[0])).length
      ? usageFromSlices([], 0)
      : undefined;
  // Conversations an earlier family run already measured: this run carries only their growth.
  const earlier = new Set(
    runs
      .filter(
        (r) => r.createdAt < run.createdAt || (r.createdAt === run.createdAt && r.id < run.id),
      )
      .flatMap((r) => analyticsReceiptInventory(r).map(sessionUsageKey))
      .filter((key): key is string => !!key),
  );
  const routeModel = run.metrics?.model ?? null;
  const fallbackModel = run.metrics?.actualModel ?? routeModel;
  const slices: AnalyticsUsageSlice[] = [];
  let carried = 0;
  for (const receipt of contributions) {
    const key = sessionUsageKey(receipt);
    const isCarried = !!key && earlier.has(key);
    if (isCarried) carried++;
    const role = receiptRole(receipt);
    const runner = receipt.runner ?? run.metrics?.runner ?? null;
    // Billing follows the structured provider route, never the bare effective model.
    const billing = resolveBilling(runner, receipt.model ?? routeModel);
    const model = receipt.actualModel ?? receipt.model ?? fallbackModel ?? 'unknown';
    const split = isCarried
      ? [{ model, tokens: receiptTokens(receipt), cost: recordedSessionCost(receipt) }]
      : receiptModels(receipt, model);
    const segments = key ? run.accountUsage?.[key] : undefined;
    const accounts = isCarried || split.length > 1 ? soleAccount(segments) : segments;
    const parts = split.flatMap((part) =>
      accountSlices({
        tokens: part.tokens,
        model: part.model,
        billing,
        seat: role === 'worker' ? (run.metrics?.providerAccountLabel ?? null) : null,
        role,
        sessionId: receipt.runnerSessionId ?? null,
        recordedCostUsd: part.cost,
        at: receipt.completedAt ?? receipt.measuredAt,
        accounts,
      }),
    );
    for (const [index, slice] of parts.entries())
      slices.push({
        ...slice,
        provider: modelRouteProvider(receipt.model ?? routeModel),
        runner,
        // One receipt split across models still counts as one receipt.
        ...(index > 0 ? { receipts: 0, unpricedReceipts: 0 } : {}),
        ...(isCarried ? { carried: true as const } : {}),
      });
  }
  return usageFromSlices(slices, carried);
}

/** Usage for a closed native chat or Co-Pilot session from its final live usage reading. */
export function buildNativeSessionUsage(
  live: LiveSessionUsage,
  billing: UsageBillingMode,
  fallbackModel: string | null,
  accounts?: readonly AccountUsageSegment[],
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
    accountSlices({
      tokens,
      model,
      billing,
      seat: null,
      role: 'chat',
      sessionId: live.runnerSessionId ?? live.nativeSessionId ?? null,
      recordedCostUsd: recorded,
      at: live.observedAt,
      accounts,
    }),
    0,
  );
}
