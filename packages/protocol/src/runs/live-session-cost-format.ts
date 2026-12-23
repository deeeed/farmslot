import type { LiveSessionUsage } from '../contracts/runs/session-usage.js';
import type { NativeSessionAnalytics } from '../native-session-models/session-analytics-derive.js';
import {
  estimateNativeSessionCostUsd,
  formatAnalyticsUsd,
} from '../native-session-models/session-analytics-pricing.js';

export interface InlineLiveSessionCost {
  /** Compact inline cost label, e.g. `$0.42`, `$0.0042`, or `~$0.42`. */
  label: string;
  /** Positive finite USD amount. */
  costUsd: number;
  /** `'reported'` when provider-reported exact USD; `'estimated'` when reference-rate estimated. */
  costSource: 'reported' | 'estimated';
  /** True when estimated from reference token pricing rather than reported by the runner. */
  estimated: boolean;
  /** Human-readable tooltip and accessibility summary. */
  description: string;
}

export interface InlineLiveSessionCostInput {
  analytics?: Pick<NativeSessionAnalytics, 'costUsd' | 'costSource'> | null;
  liveUsage?: Pick<
    LiveSessionUsage,
    | 'available'
    | 'costUsd'
    | 'costSource'
    | 'model'
    | 'inputTokens'
    | 'outputTokens'
    | 'cacheReadTokens'
    | 'cacheWriteTokens'
    | 'observedAt'
  > | null;
  model?: string | null;
}

function finitePositive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function buildInlineCost(
  costUsd: number,
  costSource: 'reported' | 'estimated',
): InlineLiveSessionCost {
  const rounded = Number(costUsd.toFixed(10));
  const estimated = costSource === 'estimated';
  const usd = formatLiveSessionCostUsd(rounded);
  const label = estimated ? `~${usd}` : usd;
  return {
    label,
    costUsd: rounded,
    costSource,
    estimated,
    description: estimated ? `Estimated session cost ${label}` : `Session cost ${label} (reported)`,
  };
}

/** Format a live session USD amount compactly (`$0.0042` below `$0.01`, `$0.42` otherwise). */
export function formatLiveSessionCostUsd(costUsd: number): string {
  return formatAnalyticsUsd(costUsd);
}

/**
 * Resolve the runner-agnostic inline live session cost badge shared across Companion,
 * Command Center, and CLI chat surfaces.
 *
 * - Exact provider-reported cost renders as `$0.42` (`costSource: 'reported'`).
 * - Reference-rate token estimates render as `~$0.42` (`costSource: 'estimated'`).
 * - Local-free (`local-free`), zero, unpriced, or unavailable sessions return `null`
 *   so surfaces omit the badge rather than fabricating `$0.00`.
 */
export function formatInlineLiveSessionCost(
  input: InlineLiveSessionCostInput,
): InlineLiveSessionCost | null {
  const { analytics, liveUsage } = input;
  if (analytics && analytics.costSource !== 'unavailable') {
    if (analytics.costSource === 'local-free') return null;
    const usd = finitePositive(analytics.costUsd);
    if (usd === undefined) return null;
    return buildInlineCost(usd, analytics.costSource);
  }

  if (!liveUsage || !liveUsage.available || liveUsage.costSource === 'local-free') {
    return null;
  }

  if (liveUsage.costSource === 'reported' || liveUsage.costSource === 'estimated') {
    const usd = finitePositive(liveUsage.costUsd);
    if (usd !== undefined) return buildInlineCost(usd, liveUsage.costSource);
  }

  const estimated = estimateNativeSessionCostUsd(
    liveUsage.model ?? input.model ?? undefined,
    {
      inputTokens: liveUsage.inputTokens ?? 0,
      outputTokens: liveUsage.outputTokens ?? 0,
      cacheReadTokens: liveUsage.cacheReadTokens ?? 0,
      cacheWriteTokens: liveUsage.cacheWriteTokens ?? 0,
    },
    liveUsage.observedAt,
  );
  const positiveEstimate = finitePositive(estimated);
  return positiveEstimate !== undefined ? buildInlineCost(positiveEstimate, 'estimated') : null;
}

/** The details dialog uses one source for all counters, never adding overlapping snapshots. */
export function sessionUsageDetails(input: {
  analytics?: NativeSessionAnalytics | null;
  liveUsage?: LiveSessionUsage;
  model?: string;
}) {
  const { analytics, liveUsage, model } = input;
  const live = liveUsage?.available ? liveUsage : undefined;
  const usage = analytics?.totalTokens ? analytics : live;
  const turns = analytics?.totalTurns || live?.turns || analytics?.turnsWithUsage;
  const rows = [
    ['Input', usage?.inputTokens],
    ['Cache Read', usage?.cacheReadTokens],
    ['Cache Write', usage?.cacheWriteTokens],
    ['Output', usage?.outputTokens],
    ['Reasoning', usage?.reasoningTokens],
    ['Turns', turns],
  ] as const;
  const cost = formatInlineLiveSessionCost(input);
  const local = analytics?.costSource === 'local-free' || live?.costSource === 'local-free';
  // A routing alias is not a billable model. Quote Neon only as an explicit comparison.
  const neon = [model, live?.model].includes('gemini-pro-orchestrator-neon');
  const reference =
    !cost && !local && neon && usage
      ? estimateNativeSessionCostUsd(
          'gemini-4-neon',
          {
            inputTokens: usage.inputTokens ?? 0,
            outputTokens: usage.outputTokens ?? 0,
            cacheReadTokens: usage.cacheReadTokens ?? 0,
            cacheWriteTokens: usage.cacheWriteTokens ?? 0,
          },
          live?.observedAt,
        )
      : undefined;
  const costText = cost
    ? `${cost.label}${cost.estimated ? ' est.' : ''}`
    : local
      ? '$0.00 local'
      : reference !== undefined
        ? `~${formatAnalyticsUsd(reference)} (Neon reference, not billed cost)`
        : neon
          ? 'not reported by orchestrator'
          : 'unavailable';
  return {
    rows,
    costText,
    costSource:
      cost?.costSource ??
      (local ? 'local-free' : reference !== undefined ? 'estimated' : 'unavailable'),
  };
}
