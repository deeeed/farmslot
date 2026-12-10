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
