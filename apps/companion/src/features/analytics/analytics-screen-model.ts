import {
  ANALYTICS_RANGE_LABELS,
  ANALYTICS_RANGES,
  type AnalyticsCostResult,
  type AnalyticsQueryResult,
  type AnalyticsRange,
  type AnalyticsTimeline,
  type AnalyticsTimelineBar,
  analyticsTotalsRows,
  type AnalyticsUsageTotals,
  type AnalyticsViewSelection,
  formatPricedUsd,
  formatUsagePct,
  formatUsageTokens,
  formatUsageUsd,
  formatUsageValue,
  USAGE_BILLING_LABELS,
  USAGE_BILLING_MODES,
  usageBilledText,
  type UsageBillingMode,
  usageCacheHitRate,
} from '@farmslot/protocol';

// Phone layout rules on top of the shared analytics view model: what the screen shows for a
// selection, and the one-line rows that replace Command Center's wide tables.

export type AnalyticsBody =
  | { kind: 'loading' }
  | { kind: 'message'; tone: 'error' | 'empty'; title: string; detail?: string; retry?: boolean }
  | { kind: 'cost'; cost: AnalyticsCostResult }
  | { kind: 'ops'; result: AnalyticsQueryResult };

export interface AnalyticsBodyInput {
  selection: AnalyticsViewSelection;
  hasFilters: boolean;
  /** The selection cannot be queried at all. */
  invalid: string | null;
  connected: boolean;
  read: { data?: AnalyticsQueryResult; error?: { message: string } };
}

export function analyticsBody(input: AnalyticsBodyInput): AnalyticsBody {
  const { selection, invalid, connected, read } = input;
  if (invalid)
    return { kind: 'message', tone: 'error', title: 'Cannot show this view', detail: invalid };
  const result = read.data;
  if (!result) {
    if (!connected)
      return {
        kind: 'message',
        tone: 'empty',
        title: 'Offline',
        detail: 'This view is not saved on this device. It loads when the gateway is back.',
      };
    if (read.error)
      return {
        kind: 'message',
        tone: 'error',
        title: 'Could not read analytics',
        detail: read.error.message,
        retry: true,
      };
    return { kind: 'loading' };
  }
  const empty = (title: string): AnalyticsBody => ({
    kind: 'message',
    tone: 'empty',
    title,
    detail: input.hasFilters
      ? 'Clear the filters or pick a longer range.'
      : 'Finished runs and closed sessions show up here. Try a longer range.',
  });
  if (selection.view === 'ops')
    return result.matchedRuns ? { kind: 'ops', result } : empty('No runs match');
  const { cost } = result;
  if (!cost)
    return {
      kind: 'message',
      tone: 'empty',
      title: 'No cost data from this gateway',
      detail: 'Update the gateway to see cost. The Ops tab still works.',
    };
  return cost.runs + cost.sessions ? { kind: 'cost', cost } : empty('No usage in this range');
}

/** Phone ranges. Custom dates come from a shared link, so the option shows only while active. */
export function analyticsRangeOptions(selected: AnalyticsRange) {
  return ANALYTICS_RANGES.filter((range) => range !== 'custom' || selected === 'custom').map(
    (value) => ({
      value,
      label: ANALYTICS_RANGE_LABELS[value],
      testID: `analytics-range-${value}`,
    }),
  );
}

export function customRangeLabel({ range, from, to }: AnalyticsViewSelection): string | null {
  if (range !== 'custom') return null;
  if (!from && !to) return 'All time';
  return `${from || 'Start'} to ${to || 'now'} (UTC)`;
}

/** Merge neighbouring bars until at most `limit` are left, so every bar stays visible. */
export function fitTimeline(timeline: AnalyticsTimeline, limit: number): AnalyticsTimeline {
  const size = Math.ceil(timeline.bars.length / limit);
  if (size <= 1) return timeline;
  const bars: AnalyticsTimelineBar[] = [];
  for (let i = 0; i < timeline.bars.length; i += size) {
    const group = timeline.bars.slice(i, i + size);
    const first = group[0];
    const last = group.at(-1);
    if (!first || !last) continue;
    bars.push({
      t: first.t,
      label: first === last ? first.label : `${first.label} – ${last.label}`,
      total: group.reduce((sum, bar) => sum + bar.total, 0),
      segments: USAGE_BILLING_MODES.map((mode) => ({
        mode,
        value: group.reduce(
          (sum, bar) => sum + (bar.segments.find((s) => s.mode === mode)?.value ?? 0),
          0,
        ),
      })).filter((segment) => segment.value > 0),
    });
  }
  return { bars, max: bars.reduce((max, bar) => Math.max(max, bar.total), 0) || 1 };
}

export interface AnalyticsUsageRow {
  key: string;
  title: string;
  detail: string;
  value: string;
  billed?: string;
  /** 0-1 of the most valuable row in the list. */
  share: number;
  billing?: UsageBillingMode;
}

function usageRows<T extends AnalyticsUsageTotals>(
  rows: readonly T[],
  describe: (row: T) => Omit<AnalyticsUsageRow, 'value' | 'share'>,
): AnalyticsUsageRow[] {
  const max = rows.reduce((top, row) => Math.max(top, row.valueUsd), 0);
  return rows.map((row) => ({
    ...describe(row),
    value: formatUsageValue(row),
    share: max > 0 ? row.valueUsd / max : 0,
  }));
}

const tokens = (t: AnalyticsUsageTotals) => `${formatUsageTokens(t.totalTokens)} tok`;
const cache = (t: AnalyticsUsageTotals) => `cache ${formatUsagePct(usageCacheHitRate(t))}`;
const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

export function projectRows(cost: AnalyticsCostResult): AnalyticsUsageRow[] {
  return usageRows(cost.byProject, (row) => ({
    key: row.project,
    title: row.project,
    detail: [
      count(row.runs, 'run'),
      ...(row.sessions ? [count(row.sessions, 'session')] : []),
      tokens(row),
      cache(row),
    ].join(' · '),
    billed: `billed ${formatUsageUsd(row.billedUsd)}`,
  }));
}

export function modelRows(cost: AnalyticsCostResult): AnalyticsUsageRow[] {
  return usageRows(cost.byModel, (row) => ({
    key: `${row.provider ?? ''}:${row.model}:${row.billing}`,
    title: row.model,
    detail: [
      USAGE_BILLING_LABELS[row.billing],
      tokens(row),
      cache(row),
      ...(row.unpricedReceipts ? [`${row.unpricedReceipts} unpriced`] : []),
    ].join(' · '),
    // Unknown billing has no confirmed billed amount, so none is claimed.
    ...(row.billing === 'unknown'
      ? {}
      : {
          billed: `billed ${formatPricedUsd(
            row.billedUsd,
            row.billing === 'metered' ? row.unpricedReceipts : 0,
          )}`,
        }),
    billing: row.billing,
  }));
}

export function seatRows(cost: AnalyticsCostResult): AnalyticsUsageRow[] {
  return usageRows(cost.bySeat, (row) => ({
    key: `${row.seat}:${row.billing}`,
    title: row.seat,
    detail: `${usageBilledText(row.billing, row)} · ${tokens(row)}`,
    billing: row.billing,
  }));
}

export function totalsRows(
  entries: Readonly<Record<string, AnalyticsUsageTotals>>,
): AnalyticsUsageRow[] {
  const rows = analyticsTotalsRows(entries).map(({ key, totals }) => ({ ...totals, key }));
  return usageRows(rows, (row) => ({ key: row.key, title: row.key, detail: tokens(row) }));
}

export interface AnalyticsTopRunRow extends AnalyticsUsageRow {
  /** Run to open; native sessions have no run screen. */
  runId?: string;
}

export function topRunRows(cost: AnalyticsCostResult): AnalyticsTopRunRow[] {
  const runs = new Set(cost.topRuns.filter((run) => run.kind === 'run').map((run) => run.runId));
  return usageRows(cost.topRuns, (run) => ({
    key: run.runId,
    title: run.title ?? run.runId,
    detail: `${run.project} · ${run.status} · ${tokens(run)}`,
  })).map((row) => (runs.has(row.key) ? { ...row, runId: row.key } : row));
}
