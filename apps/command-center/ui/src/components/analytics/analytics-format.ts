import type { AnalyticsMetric } from '@farmslot/protocol';

import { formatTokenCount } from '../../utils/review-gate-display.js';

/** Compact USD: `$0.0042`, `$12.40`, `$1.6k`. */
export function formatUsd(value: number): string {
  if (!Number.isFinite(value) || value === 0) return '$0';
  const abs = Math.abs(value);
  if (abs >= 10_000) return `$${(value / 1000).toFixed(0)}k`;
  if (abs >= 1_000) return `$${(value / 1000).toFixed(1)}k`;
  if (abs >= 1) return `$${value.toFixed(2)}`;
  return `$${value.toFixed(abs >= 0.01 ? 2 : 4)}`;
}

export function formatTokens(value: number): string {
  return value >= 1_000_000_000
    ? `${(value / 1_000_000_000).toFixed(2)}B`
    : formatTokenCount(value);
}

export function formatPct(ratio: number | null): string {
  return ratio == null ? '—' : `${Math.round(ratio * 100)}%`;
}

export function formatMetric(value: number, metric: AnalyticsMetric): string {
  return metric === 'tokens' ? formatTokens(value) : formatUsd(value);
}

/** Change against the previous window, or null when there is nothing to compare. */
export function deltaLabel(current: number, previous: number | null | undefined): string | null {
  if (previous == null) return null;
  if (previous === 0) return current === 0 ? 'flat vs prev' : 'new vs prev';
  const pct = Math.round(((current - previous) / previous) * 100);
  return `${pct > 0 ? '+' : ''}${pct}% vs prev`;
}

/** API-equivalent value that never shows unpriced usage as $0. */
export function formatValue(t: { valueUsd: number; unpricedReceipts: number }): string {
  if (t.valueUsd === 0 && t.unpricedReceipts > 0) return 'unpriced';
  return t.unpricedReceipts ? `${formatUsd(t.valueUsd)}+` : formatUsd(t.valueUsd);
}

/** Change of a 0-1 ratio against the previous window, in percentage points. */
export function pointsDelta(current: number | null, previous: number | null): string | null {
  if (current == null || previous == null) return null;
  const points = Math.round((current - previous) * 100);
  return `${points > 0 ? '+' : ''}${points} pts vs prev`;
}

/** Billed spend: metered receipts without a price make it unknown, never a confirmed $0. */
export function formatBilled(billedUsd: number, unpricedMetered: number): string {
  if (billedUsd === 0 && unpricedMetered > 0) return 'unpriced';
  return unpricedMetered ? `${formatUsd(billedUsd)}+` : formatUsd(billedUsd);
}

/**
 * A comparison that knows about pricing gaps: none when the current amount is wholly unpriced,
 * and marked "priced only" when either window has unpriced usage.
 */
export function pricedDelta(
  current: number,
  previous: number | null | undefined,
  coverage: { unpricedNow: number; unpricedBefore: number | null | undefined },
): string | null {
  if (current === 0 && coverage.unpricedNow > 0) return null;
  const delta = deltaLabel(current, previous);
  if (!delta) return null;
  return coverage.unpricedNow || coverage.unpricedBefore ? `${delta} (priced only)` : delta;
}
