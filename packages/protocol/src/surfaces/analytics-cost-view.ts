import {
  addUsageTotals,
  type AnalyticsCostResult,
  type AnalyticsUsageTotals,
  emptyUsageTotals,
  USAGE_BILLING_MODES,
  type UsageBillingMode,
  usageCacheHitRate,
} from '../contracts/analytics-cost.js';

import {
  formatPricedUsd,
  formatUsagePct,
  formatUsageTokens,
  formatUsageUsd,
  formatUsageValue,
  pricedUsageDelta,
  usageDelta,
  usagePointsDelta,
} from './analytics-format.js';
import type { AnalyticsMetric } from './analytics-view-state.js';

// Cost tab view model shared by Command Center and Companion: billed spend kept apart from
// API-equivalent value. Layout and colors stay with each app.

export const USAGE_BILLING_LABELS: Readonly<Record<UsageBillingMode, string>> = {
  subscription: 'Flat subscription',
  metered: 'Metered API',
  local: 'Local inference',
  unknown: 'Unknown billing',
};

export const ANALYTICS_METRIC_LABELS: Readonly<Record<AnalyticsMetric, string>> = {
  value: 'API-equiv $',
  billed: 'Billed $',
  tokens: 'Tokens',
};

export interface AnalyticsKpi {
  id: 'billed' | 'value' | 'tokens' | 'cache' | 'runs' | 'failed';
  label: string;
  value: string;
  delta: string | null;
  note: string;
}

function failedNote(cost: AnalyticsCostResult): string {
  const unpriced = cost.failedUnpricedReceipts;
  if (cost.failedValueUsd === 0 && unpriced) return 'failed + cancelled runs, unpriced';
  if (cost.totals.valueUsd <= 0) return 'failed + cancelled runs';
  const share = formatUsagePct(cost.failedValueUsd / cost.totals.valueUsd);
  return `${share} of value${unpriced ? ' (priced only)' : ''}`;
}

/** Headline figures, each compared against the previous window of the same length. */
export function analyticsCostKpis(cost: AnalyticsCostResult): AnalyticsKpi[] {
  const t = cost.totals;
  const p = cost.previous;
  const hit = usageCacheHitRate(t);
  const p50 = cost.p50RunValueUsd;
  return [
    {
      id: 'billed',
      label: 'Billed spend',
      value: formatPricedUsd(t.billedUsd, cost.meteredUnpricedReceipts),
      delta: pricedUsageDelta(
        t.billedUsd,
        p?.billedUsd,
        cost.meteredUnpricedReceipts,
        cost.previousMeteredUnpricedReceipts,
      ),
      note: 'Metered API only: what lands on an invoice',
    },
    {
      id: 'value',
      label: 'API-equivalent value',
      value: formatUsageValue(t),
      delta: pricedUsageDelta(t.valueUsd, p?.valueUsd, t.unpricedReceipts, p?.unpricedReceipts),
      note: 'Shadow value at reference rates, incl. subscription and local',
    },
    {
      id: 'tokens',
      label: 'Tokens',
      value: formatUsageTokens(t.totalTokens),
      delta: usageDelta(t.totalTokens, p?.totalTokens),
      note: `${formatUsageTokens(t.outputTokens)} output · ${formatUsageTokens(t.cacheReadTokens)} cache read`,
    },
    {
      id: 'cache',
      label: 'Cache hit rate',
      value: formatUsagePct(hit),
      delta: usagePointsDelta(hit, p && usageCacheHitRate(p)),
      note: `saved ${formatUsageUsd(t.cacheSavingsUsd)} vs uncached input`,
    },
    {
      id: 'runs',
      label: 'Runs',
      value: String(cost.runs),
      delta: usageDelta(cost.runs, cost.previousRuns),
      note: `${cost.sessions} chat/Co-Pilot sessions${
        p50 != null ? ` · p50 ${formatUsageUsd(p50)}/run` : ''
      }`,
    },
    {
      id: 'failed',
      label: 'Spent on failed runs',
      value: formatPricedUsd(cost.failedValueUsd, cost.failedUnpricedReceipts),
      delta: pricedUsageDelta(
        cost.failedValueUsd,
        cost.previousFailedValueUsd,
        cost.failedUnpricedReceipts,
        cost.previousFailedUnpricedReceipts,
      ),
      note: failedNote(cost),
    },
  ];
}

/** Billed amount, with the shadow value labelled for modes billed $0. */
export function usageBilledText(mode: UsageBillingMode, t: AnalyticsUsageTotals): string {
  if (mode === 'metered') return `billed ${formatPricedUsd(t.billedUsd, t.unpricedReceipts)}`;
  if (mode === 'unknown') return `value ${formatUsageValue(t)}`;
  return `billed $0 · shadow ${formatUsageValue(t)}`;
}

/**
 * Billed spend of one project. The rollup counts unpriced metered receipts only for the whole
 * range, so a project with unpriced usage is marked as a lower bound while any of them exist.
 */
export function projectBilledText(
  cost: AnalyticsCostResult,
  project: AnalyticsUsageTotals,
): string {
  const atLeast = cost.meteredUnpricedReceipts && project.unpricedReceipts;
  return `${formatUsageUsd(project.billedUsd)}${atLeast ? '+' : ''}`;
}

export interface AnalyticsBillingRow {
  mode: UsageBillingMode;
  totals: AnalyticsUsageTotals;
  /** 0-1 share of the split: value when anything in it is priced, else tokens. */
  share: number;
}

/** Usage per billing mode, in display order; modes without usage are left out. */
export function analyticsBillingSplit(cost: AnalyticsCostResult): AnalyticsBillingRow[] {
  const by = new Map<UsageBillingMode, AnalyticsUsageTotals>();
  for (const m of cost.byModel)
    by.set(m.billing, addUsageTotals(by.get(m.billing) ?? emptyUsageTotals(), m));
  const rows = USAGE_BILLING_MODES.flatMap((mode) => {
    const totals = by.get(mode);
    return totals ? [{ mode, totals }] : [];
  });
  const unit = rows.some((r) => r.totals.valueUsd > 0) ? 'valueUsd' : 'totalTokens';
  const sum = rows.reduce((s, r) => s + r.totals[unit], 0);
  return rows.map((r) => ({ ...r, share: sum > 0 ? r.totals[unit] / sum : 0 }));
}

const METRIC_FIELDS = {
  value: 'valueUsd',
  billed: 'billedUsd',
  tokens: 'totalTokens',
} as const satisfies Record<AnalyticsMetric, keyof AnalyticsUsageTotals>;

export interface AnalyticsTimelineBar {
  t: string;
  label: string;
  total: number;
  segments: Array<{ mode: UsageBillingMode; value: number }>;
}

export interface AnalyticsTimeline {
  bars: AnalyticsTimelineBar[];
  /** Largest bar total; 1 when every bar is empty, so it can always divide. */
  max: number;
}

/** Stacked bars over the cost series, one segment per billing mode with usage. */
export function analyticsTimeline(
  { series, bucket }: Pick<AnalyticsCostResult, 'series' | 'bucket'>,
  metric: AnalyticsMetric,
): AnalyticsTimeline {
  const field = METRIC_FIELDS[metric];
  const bars = series.map(({ t, byBilling }) => {
    const d = new Date(t);
    const segments = USAGE_BILLING_MODES.map((mode) => ({
      mode,
      value: byBilling[mode][field],
    })).filter(({ value }) => value > 0);
    return {
      t,
      label:
        bucket === 'hour'
          ? `${String(d.getUTCHours()).padStart(2, '0')}:00`
          : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' }),
      total: segments.reduce((s, { value }) => s + value, 0),
      segments,
    };
  });
  return { bars, max: bars.reduce((m, b) => Math.max(m, b.total), 0) || 1 };
}

export interface AnalyticsTotalsRow {
  key: string;
  totals: AnalyticsUsageTotals;
}

/** Keyed totals (by role, by flow), most valuable first. */
export function analyticsTotalsRows(
  entries: Readonly<Record<string, AnalyticsUsageTotals>>,
): AnalyticsTotalsRow[] {
  return Object.entries(entries)
    .map(([key, totals]) => ({ key, totals }))
    .sort((a, b) => b.totals.valueUsd - a.totals.valueUsd);
}

export function analyticsScopeLabel(projects: readonly string[]): string {
  if (projects.length > 1) return `${projects.length} projects`;
  return projects[0] ?? 'all projects';
}

/** What the figures leave out: unpriced receipts and records without full usage. */
export function analyticsCoverageNotes({ totals, coverage }: AnalyticsCostResult): string[] {
  return [
    totals.unpricedReceipts
      ? `${totals.unpricedReceipts} unpriced receipt(s) excluded from $ ("+" marks a value with unpriced usage)`
      : '',
    coverage.tokensOnly ? `${coverage.tokensOnly} tokens-only record(s)` : '',
    coverage.legacyNoUsage ? `${coverage.legacyNoUsage} legacy record(s) without usage` : '',
  ].filter(Boolean);
}
