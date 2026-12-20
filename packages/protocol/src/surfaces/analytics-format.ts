import type { AnalyticsMetric } from './analytics-view-state.js';

// Number, delta and duration labels shared by the Command Center and Companion analytics views.
// Unpriced usage is never shown as $0.

/** Compact USD: `$0.0042`, `$12.40`, `$1.6k`. */
export function formatUsageUsd(value: number): string {
  if (!Number.isFinite(value) || value === 0) return '$0';
  const abs = Math.abs(value);
  if (abs >= 10_000) return `$${(value / 1000).toFixed(0)}k`;
  if (abs >= 1_000) return `$${(value / 1000).toFixed(1)}k`;
  return `$${value.toFixed(abs >= 0.01 ? 2 : 4)}`;
}

/** Compact token count: `812`, `1.5k`, `2.40M`, `1.20B`. */
export function formatUsageTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  return value >= 1_000 ? `${(value / 1_000).toFixed(1)}k` : `${value}`;
}

export function formatUsagePct(ratio: number | null): string {
  return ratio == null ? '—' : `${Math.round(ratio * 100)}%`;
}

export function formatUsageMetric(value: number, metric: AnalyticsMetric): string {
  return metric === 'tokens' ? formatUsageTokens(value) : formatUsageUsd(value);
}

/** A priced amount with its gaps: `unpriced` when nothing is priced, `+` when some is not. */
export function formatPricedUsd(usd: number, unpricedReceipts: number): string {
  if (!unpricedReceipts) return formatUsageUsd(usd);
  return usd === 0 ? 'unpriced' : `${formatUsageUsd(usd)}+`;
}

/** API-equivalent value of a totals row. */
export function formatUsageValue(t: { valueUsd: number; unpricedReceipts: number }): string {
  return formatPricedUsd(t.valueUsd, t.unpricedReceipts);
}

/** Change against the previous window, or null when there is nothing to compare. */
export function usageDelta(current: number, previous: number | null | undefined): string | null {
  if (previous == null) return null;
  if (previous === 0) return current === 0 ? 'flat vs prev' : 'new vs prev';
  const pct = Math.round(((current - previous) / previous) * 100);
  return `${pct > 0 ? '+' : ''}${pct}% vs prev`;
}

/** Change of a 0-1 ratio against the previous window, in percentage points. */
export function usagePointsDelta(current: number | null, previous: number | null): string | null {
  if (current == null || previous == null) return null;
  const points = Math.round((current - previous) * 100);
  return `${points > 0 ? '+' : ''}${points} pts vs prev`;
}

/**
 * A comparison that knows about pricing gaps: none when the current amount is wholly unpriced,
 * and marked "priced only" when either window has unpriced usage.
 */
export function pricedUsageDelta(
  current: number,
  previous: number | null | undefined,
  unpricedNow: number,
  unpricedBefore: number | null | undefined,
): string | null {
  if (current === 0 && unpricedNow > 0) return null;
  const delta = usageDelta(current, previous);
  return delta && (unpricedNow || unpricedBefore) ? `${delta} (priced only)` : delta;
}

/** Pipeline step duration: `420ms`, `2.4s`, `1.5m`, `3.0h`; a dash when nothing was measured. */
export function formatOpsDuration(ms: number | null): string {
  if (ms == null) return '—';
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 3_600_000) return `${(ms / 60_000).toFixed(1)}m`;
  return `${(ms / 3_600_000).toFixed(1)}h`;
}
