import {
  addUsageTotals,
  type AnalyticsAccountCost,
  type AnalyticsBucket,
  type AnalyticsCostCoverage,
  type AnalyticsCostResult,
  type AnalyticsCostSeriesBucket,
  type AnalyticsModelCost,
  type AnalyticsProjectCost,
  type AnalyticsQueryParams,
  type AnalyticsRecord,
  type AnalyticsSeatCost,
  type AnalyticsSeriesPoint,
  type AnalyticsTopRun,
  type AnalyticsUsageSlice,
  type AnalyticsUsageTotals,
  emptyUsageTotals,
  pickUsageTotals,
  USAGE_BILLING_MODES,
  type UsageBillingMode,
} from '@farmslot/protocol';

import {
  type AnalyticsRange,
  analyticsRecordKey,
  inRange,
  isRunRecord,
  matchesDimensions,
} from './analytics-aggregate.js';

// Pure cost rollup over sink records for `analytics.query` with `include: ['cost']`.

const HOUR = 3_600_000;
const DAY = 86_400_000;
/** Hourly series longer than this fall back to daily buckets; daily series are never cut. */
const MAX_HOURLY_BUCKETS = 24 * 62;
const TOP_RUNS = 20;

type CoverageKind = keyof AnalyticsCostCoverage;

interface RecordUsageView {
  slices: AnalyticsUsageSlice[];
  coverage: CoverageKind;
}

/**
 * Usage slices for one record. Records written before usage capture keep their token counts as
 * unpriced `unknown`-billing slices, so tokens stay visible and are never shown as $0.
 */
export function recordUsageView(r: AnalyticsRecord): RecordUsageView {
  if (r.usage) {
    const kind = r.usage.coverage;
    return {
      slices: r.usage.slices,
      coverage: kind === 'tokens-only' ? 'tokensOnly' : kind,
    };
  }
  if (!isRunRecord(r)) return { slices: [], coverage: 'legacyNoUsage' };
  const entries = Object.entries(r.tokensByModel ?? {}).filter(([, t]) => t > 0);
  if (!entries.length) return { slices: [], coverage: 'legacyNoUsage' };
  return {
    coverage: 'tokensOnly',
    slices: entries.map(([model, totalTokens]) => ({
      ...emptyUsageTotals(),
      totalTokens,
      receipts: 1,
      unpricedReceipts: 1,
      model,
      provider: null,
      billing: 'unknown',
      seat: null,
      role: 'worker',
    })),
  };
}

export function chooseBucket(
  params: AnalyticsQueryParams,
  range: AnalyticsRange,
  seriesMs: number,
): AnalyticsBucket {
  // An hourly series must cover the whole range or the timeline would drop spend the totals keep.
  if (seriesMs / HOUR > MAX_HOURLY_BUCKETS) return 'day';
  if (params.bucket) return params.bucket;
  return range.spanMs != null && range.spanMs <= 48 * HOUR ? 'hour' : 'day';
}

function bucketStart(ts: string, bucket: AnalyticsBucket): number {
  const ms = Date.parse(ts);
  const size = bucket === 'hour' ? HOUR : DAY;
  return Math.floor(ms / size) * size;
}

function emptyPoint(): AnalyticsSeriesPoint {
  return { valueUsd: 0, billedUsd: 0, totalTokens: 0, cacheReadTokens: 0 };
}

function emptySeriesBucket(t: number): AnalyticsCostSeriesBucket {
  const byBilling = Object.fromEntries(USAGE_BILLING_MODES.map((m) => [m, emptyPoint()]));
  return {
    t: new Date(t).toISOString(),
    byBilling: {
      subscription: byBilling.subscription ?? emptyPoint(),
      metered: byBilling.metered ?? emptyPoint(),
      local: byBilling.local ?? emptyPoint(),
      unknown: byBilling.unknown ?? emptyPoint(),
    },
  };
}

/** A requested range longer than this many buckets is framed by its records instead. */
const MAX_FRAME_BUCKETS = 3_660;

/**
 * Contiguous buckets from the range start (or first record) to its end, gaps as zeros. The
 * frame never runs past the present or the last record, and an absurdly long requested range
 * is framed from its first to its last record, so every matched record still has a bucket and
 * the series reconciles with the totals without allocating years of empty buckets.
 */
function seriesFrame(
  range: AnalyticsRange,
  span: { first: string; last: string } | null,
  now: string,
  bucket: AnalyticsBucket,
): Map<number, AnalyticsCostSeriesBucket> {
  const frame = new Map<number, AnalyticsCostSeriesBucket>();
  const size = bucket === 'hour' ? HOUR : DAY;
  const latest = Math.max(Date.parse(now), span ? Date.parse(span.last) + 1 : 0);
  const end = Math.min(Date.parse(range.until ?? now), latest);
  let start = range.since ?? span?.first;
  if (!start) return frame;
  if ((end - Date.parse(start)) / size > MAX_FRAME_BUCKETS) {
    if (!span) return frame;
    start = span.first;
  }
  for (let t = bucketStart(start, bucket); t < end; t += size) frame.set(t, emptySeriesBucket(t));
  return frame;
}

function keyed<T extends AnalyticsUsageTotals>(
  map: Map<string, T>,
  key: string,
  create: () => T,
  slice: AnalyticsUsageTotals,
): T {
  const entry = map.get(key) ?? create();
  addUsageTotals(entry, slice);
  map.set(key, entry);
  return entry;
}

const byValue = (a: AnalyticsUsageTotals, b: AnalyticsUsageTotals) =>
  b.valueUsd - a.valueUsd || b.totalTokens - a.totalTokens;

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length / 2) - 1] ?? null;
}

const isFailed = (r: AnalyticsRecord) =>
  isRunRecord(r) && (r.status === 'failed' || r.status === 'cancelled');

function filteredSlices(r: AnalyticsRecord, billing: ReadonlySet<UsageBillingMode> | null) {
  const view = recordUsageView(r);
  return {
    ...view,
    slices: billing ? view.slices.filter((s) => billing.has(s.billing)) : view.slices,
  };
}

interface WindowSum {
  totals: AnalyticsUsageTotals;
  runs: number;
  failedValueUsd: number;
  failedUnpricedReceipts: number;
  meteredUnpricedReceipts: number;
}

function sumWindow(
  records: readonly AnalyticsRecord[],
  billing: ReadonlySet<UsageBillingMode> | null,
): WindowSum {
  const sum: WindowSum = {
    totals: emptyUsageTotals(),
    runs: 0,
    failedValueUsd: 0,
    failedUnpricedReceipts: 0,
    meteredUnpricedReceipts: 0,
  };
  for (const r of records) {
    const { slices } = filteredSlices(r, billing);
    if (billing && !slices.length) continue;
    if (isRunRecord(r)) sum.runs++;
    for (const slice of slices) {
      addUsageTotals(sum.totals, slice);
      if (slice.billing === 'metered') sum.meteredUnpricedReceipts += slice.unpricedReceipts;
      if (!isFailed(r)) continue;
      sum.failedValueUsd += slice.valueUsd;
      sum.failedUnpricedReceipts += slice.unpricedReceipts;
    }
  }
  return sum;
}

function topRun(r: AnalyticsRecord, slices: AnalyticsUsageSlice[]): AnalyticsTopRun {
  const totals = slices.reduce((t, s) => addUsageTotals(t, s), emptyUsageTotals());
  return {
    ...totals,
    runId: analyticsRecordKey(r),
    kind: isRunRecord(r) ? 'run' : 'session',
    project: r.project,
    title: r.title ?? null,
    status: isRunRecord(r) ? r.status : 'closed',
    ts: r.ts,
    slices,
  };
}

class CostAccumulator {
  readonly coverage: AnalyticsCostCoverage = {
    full: 0,
    partial: 0,
    tokensOnly: 0,
    legacyNoUsage: 0,
  };
  readonly projects = new Map<string, AnalyticsProjectCost>();
  readonly models = new Map<string, AnalyticsModelCost>();
  readonly seats = new Map<string, AnalyticsSeatCost>();
  readonly accounts = new Map<string, AnalyticsAccountCost>();
  readonly roles = new Map<string, AnalyticsUsageTotals>();
  readonly flows = new Map<string, AnalyticsUsageTotals>();
  readonly tops: AnalyticsTopRun[] = [];
  readonly runValues: number[] = [];
  sessions = 0;

  constructor(
    private readonly frame: Map<number, AnalyticsCostSeriesBucket>,
    private readonly bucket: AnalyticsBucket,
  ) {}

  add(r: AnalyticsRecord, view: RecordUsageView): void {
    this.coverage[view.coverage]++;
    const run = isRunRecord(r);
    const project = this.projects.get(r.project) ?? {
      project: r.project,
      runs: 0,
      sessions: 0,
      ...emptyUsageTotals(),
    };
    if (run) project.runs++;
    else {
      project.sessions++;
      this.sessions++;
    }
    this.projects.set(r.project, project);
    const top = topRun(r, view.slices);
    if (run && top.valueUsd > 0) this.runValues.push(top.valueUsd);
    if (top.receipts) this.tops.push(top);
    const point = this.frame.get(bucketStart(r.ts, this.bucket));
    const flow = run ? r.flowType : r.source;
    for (const s of view.slices) {
      addUsageTotals(project, s);
      this.addSlice(s, flow);
      const p = point?.byBilling[s.billing];
      if (!p) continue;
      p.valueUsd += s.valueUsd;
      p.billedUsd += s.billedUsd;
      p.totalTokens += s.totalTokens;
      p.cacheReadTokens += s.cacheReadTokens;
    }
  }

  private addSlice(s: AnalyticsUsageSlice, flow: string): void {
    const model = () => ({
      model: s.model,
      provider: s.provider,
      billing: s.billing,
      ...emptyUsageTotals(),
    });
    keyed(this.models, `${s.model}\u0000${s.billing}`, model, s);
    if (s.seat) {
      const seat = s.seat;
      keyed(
        this.seats,
        `${seat}\u0000${s.billing}`,
        () => ({ seat, billing: s.billing, ...emptyUsageTotals() }),
        s,
      );
    }
    // Older records do not say how they were paid; they may be subscription work.
    if (s.billing === 'subscription' || s.billing === 'unknown') {
      const accountRef = s.accountRef ?? null;
      const priced = s.unpricedShare ? { ...s, unpricedReceipts: 1 } : s;
      keyed(this.accounts, accountRef ?? '', () => ({ accountRef, ...emptyUsageTotals() }), priced);
    }
    keyed(this.roles, s.role, emptyUsageTotals, s);
    keyed(this.flows, flow, emptyUsageTotals, s);
  }
}

function previousWindow(
  base: readonly AnalyticsRecord[],
  range: AnalyticsRange,
  billing: ReadonlySet<UsageBillingMode> | null,
): WindowSum | null {
  if (!range.since || range.spanMs == null) return null;
  const since = range.since;
  const start = new Date(Date.parse(since) - range.spanMs).toISOString();
  return sumWindow(
    base.filter((r) => inRange(r, start, since)),
    billing,
  );
}

const totalsRecord = (map: Map<string, AnalyticsUsageTotals>) =>
  Object.fromEntries([...map].map(([k, v]) => [k, pickUsageTotals(v)]));

/** Cost rollup for the matched window plus the same-length window before it. Pure. */
export function aggregateCost(
  records: readonly AnalyticsRecord[],
  params: AnalyticsQueryParams,
  range: AnalyticsRange,
  now: string,
): AnalyticsCostResult {
  const billing = params.billing?.length ? new Set(params.billing) : null;
  const base = records.filter((r) => matchesDimensions(r, params));
  const current = base.filter((r) => inRange(r, range.since, range.until));
  const span = current.reduce<{ first: string; last: string } | null>(
    (acc, r) =>
      acc
        ? { first: r.ts < acc.first ? r.ts : acc.first, last: r.ts > acc.last ? r.ts : acc.last }
        : { first: r.ts, last: r.ts },
    null,
  );
  const firstTs = span?.first ?? null;
  const seriesStart = range.since ?? firstTs;
  const seriesMs = seriesStart ? Date.parse(range.until ?? now) - Date.parse(seriesStart) : 0;
  const bucket = chooseBucket(params, range, seriesMs);
  const frame = seriesFrame(range, span, now, bucket);
  const acc = new CostAccumulator(frame, bucket);
  for (const r of current) {
    const view = filteredSlices(r, billing);
    if (!billing || view.slices.length) acc.add(r, view);
  }
  const window = sumWindow(current, billing);
  const previous = previousWindow(base, range, billing);
  return {
    since: range.since,
    until: range.until ?? now,
    bucket,
    totals: window.totals,
    previous: previous?.totals ?? null,
    runs: window.runs,
    sessions: acc.sessions,
    previousRuns: previous?.runs ?? null,
    p50RunValueUsd: median(acc.runValues),
    series: [...frame.values()],
    byProject: [...acc.projects.values()].sort(byValue),
    byModel: [...acc.models.values()].sort(byValue),
    bySeat: [...acc.seats.values()].sort(byValue),
    byAccount: [...acc.accounts.values()].sort(byValue),
    byRole: totalsRecord(acc.roles),
    byFlow: totalsRecord(acc.flows),
    topRuns: acc.tops.sort(byValue).slice(0, TOP_RUNS),
    failedValueUsd: window.failedValueUsd,
    failedUnpricedReceipts: window.failedUnpricedReceipts,
    previousFailedUnpricedReceipts: previous?.failedUnpricedReceipts ?? null,
    meteredUnpricedReceipts: window.meteredUnpricedReceipts,
    previousMeteredUnpricedReceipts: previous?.meteredUnpricedReceipts ?? null,
    previousFailedValueUsd: previous?.failedValueUsd ?? null,
    coverage: acc.coverage,
  };
}
