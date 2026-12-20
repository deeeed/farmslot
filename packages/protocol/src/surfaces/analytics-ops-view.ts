import type {
  AnalyticsDimensions,
  AnalyticsQueryResult,
  DurationStats,
} from '../contracts/analytics.js';

import { formatOpsDuration, formatUsagePct, formatUsageTokens } from './analytics-format.js';

// Pipeline-ops tab view model shared by Command Center and Companion: step bottlenecks, failures,
// CI, review loops, nudges and per-run tokens, as an ordered list of cards.

/** Ops-only dimension filters, in display order. `key` is both the query param and URL key. */
export const ANALYTICS_OPS_DIMENSIONS = [
  { key: 'host', label: 'Host', dim: 'hosts' },
  { key: 'flowType', label: 'Flow', dim: 'flowTypes' },
  { key: 'runner', label: 'Runner', dim: 'runners' },
  { key: 'model', label: 'Model', dim: 'models' },
] as const satisfies ReadonlyArray<{
  key: string;
  label: string;
  dim: keyof AnalyticsDimensions;
}>;

export type AnalyticsOpsDimensionKey = (typeof ANALYTICS_OPS_DIMENSIONS)[number]['key'];
export type AnalyticsOpsFilters = Partial<Record<AnalyticsOpsDimensionKey, string>>;

/** Distinct sorted filter values; a selection outside the records read stays visible. */
export function analyticsFilterOptions(
  values: readonly string[],
  selected: readonly string[],
): string[] {
  return [...new Set([...values, ...selected])].sort();
}

export interface AnalyticsOpsFilterRow {
  key: AnalyticsOpsDimensionKey;
  label: string;
  active: string;
  options: string[];
}

export function analyticsOpsFilterRows(
  dimensions: AnalyticsDimensions,
  filters: AnalyticsOpsFilters,
): AnalyticsOpsFilterRow[] {
  return ANALYTICS_OPS_DIMENSIONS.map(({ key, label, dim }) => {
    const active = filters[key] ?? '';
    return {
      key,
      label,
      active,
      options: analyticsFilterOptions(dimensions[dim], active ? [active] : []),
    };
  }).filter((row) => row.options.length > 0);
}

export interface AnalyticsOpsBar {
  label: string;
  /** 0-1 of the card's longest p90. */
  p50: number;
  p90: number;
  text: string;
}

export type AnalyticsOpsCard =
  | { kind: 'bars'; title: string; bars: AnalyticsOpsBar[] }
  | {
      kind: 'counts';
      title: string;
      /** Headline figures above the counts; a part without a value is the whole text. */
      summary?: Array<{ label: string; value?: string }>;
      subtitle?: string;
      counts: Array<{ label: string; value: string }>;
      tone?: 'fail';
      /** Shown when there is nothing to count. */
      empty?: string;
    };

function bars(title: string, rows: Array<[string, DurationStats]>): AnalyticsOpsCard {
  const max = rows.reduce((m, [, s]) => Math.max(m, s.p90 ?? s.p50 ?? 0), 1);
  return {
    kind: 'bars',
    title,
    bars: rows.map(([label, s]) => ({
      label,
      p50: (s.p50 ?? 0) / max,
      p90: (s.p90 ?? s.p50 ?? 0) / max,
      text: `${[s.p50, s.p90, s.max].map(formatOpsDuration).join(' / ')} · n=${s.n}`,
    })),
  };
}

function sortedCounts(counts: Record<string, number>, format: (value: number) => string = String) {
  return Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .map(([label, value]) => ({ label, value: format(value) }));
}

function counts(title: string, values: Record<string, number>, tone?: 'fail'): AnalyticsOpsCard {
  return { kind: 'counts', title, counts: sortedCounts(values), empty: 'none', tone };
}

/** Per-run token distribution and totals by model. Dollar views live on the Cost tab. */
function tokensCard({ tokens, tokensByModel }: AnalyticsQueryResult): AnalyticsOpsCard {
  const title = 'Tokens (per-run total)';
  if (tokens.n === 0) return { kind: 'counts', title, counts: [], empty: 'no usage captured' };
  return {
    kind: 'counts',
    title,
    summary: [
      { label: 'p50', value: formatUsageTokens(tokens.p50 ?? 0) },
      { label: 'p90', value: formatUsageTokens(tokens.p90 ?? 0) },
      { label: 'max', value: formatUsageTokens(tokens.max ?? 0) },
      { label: `n=${tokens.n}` },
    ],
    subtitle: 'Total tokens by model',
    counts: sortedCounts(tokensByModel, formatUsageTokens),
  };
}

/** Every ops card, in display order. */
export function analyticsOpsCards(r: AnalyticsQueryResult): AnalyticsOpsCard[] {
  return [
    bars(
      'Step bottlenecks (p50 / p90 / max)',
      r.bottleneck.map((b) => [b.step, b.stats]),
    ),
    bars('Wall vs idle (waiting)', [
      ['wall', r.wall],
      ['idle', r.idle],
    ]),
    counts('Failures by step', r.failureByStep, 'fail'),
    counts('Failures by reason', r.failureByReason, 'fail'),
    counts('CI results', r.ci.resultBreakdown),
    counts('Review loops', r.reviewLoops.distribution),
    counts('Runs by model', r.byModel),
    tokensCard(r),
    counts('Runs by runner', r.byRunner),
    counts('Runs by template', r.byTemplate),
    {
      kind: 'counts',
      title: 'Nudges (human babysitting)',
      summary: [
        { label: 'avg', value: String(r.nudges.avg) },
        { label: 'zero-nudge', value: formatUsagePct(r.nudges.zeroRate) },
      ],
      counts: sortedCounts(r.nudges.byModel),
    },
  ];
}
