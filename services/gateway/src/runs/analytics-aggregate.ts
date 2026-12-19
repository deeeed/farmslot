import {
  ANALYTICS_WINDOW_MS,
  type AnalyticsInclude,
  type AnalyticsQueryParams,
  type AnalyticsQueryResult,
  type AnalyticsRecord,
  type DurationStats,
  type LoopStats,
  PipelineSteps,
  type RunAnalyticsRecord,
} from '@farmslot/protocol';

import { aggregateCost } from './analytics-cost.js';
import { round2 } from './analytics-record.js';

// Pure aggregation of sink records into the `analytics.query` result.

function percentile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  // Standard nearest-rank: ceil(p/100 * n) as a 1-based rank, clamped to [1, n].
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil((p / 100) * sorted.length)));
  return sorted[rank - 1];
}

export function durationStats(values: number[]): DurationStats {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  return {
    n: sorted.length,
    p50: percentile(sorted, 50),
    p90: percentile(sorted, 90),
    max: sorted.length ? sorted[sorted.length - 1] : null,
  };
}

function loopStats(values: number[]): LoopStats {
  const distribution: Record<string, number> = {};
  for (const v of values) distribution[v] = (distribution[v] ?? 0) + 1;
  const sorted = [...values].sort((a, b) => a - b);
  return {
    distribution,
    p50: percentile(sorted, 50),
    p90: percentile(sorted, 90),
    max: sorted.length ? sorted[sorted.length - 1] : null,
  };
}

export function isRunRecord(r: AnalyticsRecord): r is RunAnalyticsRecord {
  return r.kind !== 'session';
}

/** Sink identity: one run, or one native session. */
export function analyticsRecordKey(r: AnalyticsRecord): string {
  return isRunRecord(r) ? r.runId : `session:${r.sessionId}`;
}

/**
 * Keep the last record per run/session. Files are read oldest→newest and appends are
 * chronological, so last wins: a crash-window double-emit, a replayed run or an enrich rewrite
 * each count exactly once.
 */
export function latestAnalyticsRecords(all: readonly AnalyticsRecord[]): AnalyticsRecord[] {
  const latest = new Map<string, AnalyticsRecord>();
  for (const r of all) latest.set(analyticsRecordKey(r), r);
  return [...latest.values()];
}

export interface AnalyticsRange {
  since: string | null;
  until: string | null;
  /** Range length, when both ends are known; drives the previous window and bucketing. */
  spanMs: number | null;
}

/** Resolve `window` at query time; it overrides explicit bounds so the range never goes stale. */
export function resolveAnalyticsRange(params: AnalyticsQueryParams, now: string): AnalyticsRange {
  if (params.window) {
    const spanMs = ANALYTICS_WINDOW_MS[params.window];
    return { since: new Date(Date.parse(now) - spanMs).toISOString(), until: null, spanMs };
  }
  const since = params.since ?? null;
  const until = params.until ?? null;
  const end = until ?? now;
  return { since, until, spanMs: since ? Math.max(0, Date.parse(end) - Date.parse(since)) : null };
}

function projectSet(p: AnalyticsQueryParams): ReadonlySet<string> | null {
  const all = [...(p.projects ?? []), ...(p.project ? [p.project] : [])];
  return all.length ? new Set(all) : null;
}

/** Dimension filter only; time bounds are applied separately so the previous window can reuse it. */
export function matchesDimensions(r: AnalyticsRecord, p: AnalyticsQueryParams): boolean {
  const projects = projectSet(p);
  if (projects && !projects.has(r.project)) return false;
  if (p.host && r.host !== p.host) return false;
  if (p.runner && r.runner !== p.runner) return false;
  if (p.model && r.model !== p.model) return false;
  if (!isRunRecord(r)) return !p.flowType && !p.lane;
  if (p.flowType && r.flowType !== p.flowType) return false;
  if (p.lane && r.lane !== p.lane) return false;
  return true;
}

export function inRange(r: AnalyticsRecord, since: string | null, until: string | null): boolean {
  return (!since || r.ts >= since) && (!until || r.ts < until);
}

const STEP_ORDER: string[] = Object.values(PipelineSteps);

const bump = (counts: Record<string, number>, key: string) => {
  counts[key] = (counts[key] ?? 0) + 1;
};

type OpsResult = Omit<
  AnalyticsQueryResult,
  | 'generatedAt'
  | 'matchedRuns'
  | 'scannedRuns'
  | 'parseFailures'
  | 'dimensions'
  | 'included'
  | 'cost'
>;

function collectSteps(r: RunAnalyticsRecord, stepDurations: Map<string, number[]>) {
  for (const s of r.steps) {
    if (typeof s.durationMs === 'number' && s.durationMs > 0) {
      const arr = stepDurations.get(s.name) ?? [];
      arr.push(s.durationMs);
      stepDurations.set(s.name, arr);
    }
  }
}

/** Pipeline-ops rollup over matched run records. */
export function aggregateOps(matched: readonly RunAnalyticsRecord[]): OpsResult {
  const byStatus: Record<string, number> = {};
  const byModel: Record<string, number> = {};
  const byRunner: Record<string, number> = {};
  const byTemplate: Record<string, number> = {};
  const failureByStep: Record<string, number> = {};
  const failureByReason: Record<string, number> = {};
  const ciResultBreakdown: Record<string, number> = {};
  const stepDurations = new Map<string, number[]>();
  const values = {
    wall: [] as number[],
    idle: [] as number[],
    review: [] as number[],
    poll: [] as number[],
    inlineFix: [] as number[],
    tokens: [] as number[],
  };
  const nudgeByModel = new Map<string, { sum: number; n: number }>();
  const tokensByModel: Record<string, number> = {};
  let nudgeSum = 0;
  let zeroNudge = 0;

  for (const r of matched) {
    const model = r.model ?? 'unknown';
    bump(byStatus, r.status);
    bump(byModel, model);
    bump(byRunner, r.runner ?? 'unknown');
    bump(byTemplate, r.templateKey ?? 'none');
    if (r.failedStep) bump(failureByStep, r.failedStep);
    if (r.failureReason) bump(failureByReason, r.failureReason);
    if (r.ciResult) bump(ciResultBreakdown, r.ciResult);
    collectSteps(r, stepDurations);
    if (r.wallMs != null) values.wall.push(r.wallMs);
    if (r.idleMs != null) values.idle.push(r.idleMs);
    if (r.reviewLoops != null) values.review.push(r.reviewLoops);
    if (r.ciPollCount != null) values.poll.push(r.ciPollCount);
    if (r.ciInlineFixAttempts != null) values.inlineFix.push(r.ciInlineFixAttempts);
    if (r.totalTokens != null) values.tokens.push(r.totalTokens);
    for (const [m, t] of Object.entries(r.tokensByModel ?? {}))
      tokensByModel[m] = (tokensByModel[m] ?? 0) + t;
    nudgeSum += r.nudgeCount;
    if (r.nudgeCount === 0) zeroNudge++;
    const entry = nudgeByModel.get(model) ?? { sum: 0, n: 0 };
    entry.sum += r.nudgeCount;
    entry.n += 1;
    nudgeByModel.set(model, entry);
  }

  const order = (step: string) => {
    const i = STEP_ORDER.indexOf(step);
    return i === -1 ? 99 : i;
  };
  const bottleneck = [...stepDurations.entries()]
    .map(([step, list]) => ({ step, stats: durationStats(list) }))
    .sort((a, b) => order(a.step) - order(b.step));
  const nudgesByModel: Record<string, number> = {};
  for (const [model, { sum, n }] of nudgeByModel) nudgesByModel[model] = n ? round2(sum / n) : 0;

  return {
    byStatus,
    byModel,
    tokensByModel,
    tokens: durationStats(values.tokens),
    byRunner,
    byTemplate,
    bottleneck,
    wall: durationStats(values.wall),
    idle: durationStats(values.idle),
    failureByStep,
    failureByReason,
    reviewLoops: loopStats(values.review),
    ci: {
      resultBreakdown: ciResultBreakdown,
      pollCount: durationStats(values.poll),
      inlineFixAttempts: durationStats(values.inlineFix),
    },
    nudges: {
      avg: matched.length ? round2(nudgeSum / matched.length) : 0,
      zeroRate: matched.length ? round2(zeroNudge / matched.length) : 0,
      byModel: nudgesByModel,
    },
  };
}

/** Aggregate a full record set into the dashboard query result. Pure — no I/O. */
export function aggregateAnalytics(
  all: readonly AnalyticsRecord[],
  params: AnalyticsQueryParams,
  generatedAt: string,
  parseFailures = 0,
): AnalyticsQueryResult {
  const records = latestAnalyticsRecords(all);
  const runs = records.filter(isRunRecord);
  const range = resolveAnalyticsRange(params, generatedAt);
  const include: AnalyticsInclude[] = params.include?.length ? [...params.include] : ['ops'];
  const matched = runs.filter(
    (r) => matchesDimensions(r, params) && inRange(r, range.since, range.until),
  );
  // Dimensions and scannedRuns cover the records read for this query: month files from the
  // range start on (all of them for an unbounded range), not only the filtered matches.
  const distinct = (pick: (r: AnalyticsRecord) => string | null) =>
    [...new Set(records.map(pick).filter((v): v is string => !!v))].sort();

  return {
    generatedAt,
    matchedRuns: matched.length,
    scannedRuns: runs.length,
    parseFailures,
    ...aggregateOps(include.includes('ops') ? matched : []),
    dimensions: {
      projects: distinct((r) => r.project),
      hosts: distinct((r) => r.host),
      flowTypes: distinct((r) => (isRunRecord(r) ? r.flowType : null)),
      runners: distinct((r) => r.runner),
      models: distinct((r) => r.model),
    },
    included: include,
    ...(include.includes('cost')
      ? { cost: aggregateCost(records, params, range, generatedAt) }
      : {}),
  };
}
