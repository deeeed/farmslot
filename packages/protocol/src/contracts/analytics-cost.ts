// ─── Cost & usage analytics ───
//
// Usage captured on analytics sink records (schema v3) and the cost rollup returned by
// `analytics.query` when `include` asks for `cost`. Amounts are USD at reference rates.
// `valueUsd` is the API-equivalent value of priced receipts; `billedUsd` is the metered part
// that lands on an invoice. Subscription and local work is billed $0 and keeps its value as a
// labelled shadow amount. Receipts without a price are counted in `unpricedReceipts`, never as $0.

/** How the tokens behind a receipt are paid for. Resolved from declarative runner metadata. */
export type UsageBillingMode = 'metered' | 'subscription' | 'local' | 'unknown';

export const USAGE_BILLING_MODES: readonly UsageBillingMode[] = [
  'subscription',
  'metered',
  'local',
  'unknown',
];

export type AnalyticsUsageRole = 'worker' | 'review' | 'fix' | 'helper' | 'chat' | 'other';

export interface AnalyticsUsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  /** Priced subtotal at reference rates; excludes unpriced receipts. */
  valueUsd: number;
  /** Metered-only subtotal: what is actually invoiced. */
  billedUsd: number;
  /** Input-rate value of cache reads minus their cached cost, where reference rates exist. */
  cacheSavingsUsd: number;
  receipts: number;
  unpricedReceipts: number;
}

/** One deduplicated session receipt inside a record. */
export interface AnalyticsUsageSlice extends AnalyticsUsageTotals {
  model: string;
  provider: string | null;
  billing: UsageBillingMode;
  /** Operator-local seat/profile label; never an email or token. */
  seat: string | null;
  /**
   * Opaque gateway-keyed reference to the subscription account that paid, captured when the usage
   * arrived. Null or absent when it was not known then; never an email.
   */
  accountRef?: string | null;
  /**
   * An unpriced part of a receipt that another account's slice counts. Only the per-account rollup
   * reads it, so that account shows as unpriced and the receipt still counts once elsewhere.
   */
  unpricedShare?: true;
  role: AnalyticsUsageRole;
  /** Runner conversation id when known, so a top run can list its sessions. */
  sessionId?: string | null;
  /** Runner that reported the conversation; with `sessionId`, its identity across runs. */
  runner?: string | null;
  /**
   * The conversation started in an earlier run of the family (warm handoff, retained reviewer);
   * this slice is only its growth during this run.
   */
  carried?: true;
}

/**
 * `full`: every receipt priced. `partial`: some receipts unpriced or a shared session left
 * unallocated. `tokens-only`: tokens captured but nothing priced.
 */
export type AnalyticsUsageCoverage = 'full' | 'partial' | 'tokens-only';

export interface AnalyticsRecordUsage {
  totals: AnalyticsUsageTotals;
  slices: AnalyticsUsageSlice[];
  coverage: AnalyticsUsageCoverage;
  /** Conversations carried from an earlier run of the family; only their growth is counted here. */
  sharedSessions: number;
}

export type AnalyticsSessionSource = 'chat' | 'copilot';

/** One emitted record per native chat or Co-Pilot session that closed or rotated. */
export interface SessionAnalyticsRecord {
  schemaVersion: number;
  kind: 'session';
  /** Close/rotation timestamp. */
  ts: string;
  sessionId: string;
  source: AnalyticsSessionSource;
  /** Workspace project, or `unattributed` when the session ran outside a known project. */
  project: string;
  host: string;
  runner: string | null;
  model: string | null;
  title: string | null;
  usage: AnalyticsRecordUsage;
}

export type AnalyticsWindow = '24h' | '7d' | '30d' | '90d';
export const ANALYTICS_WINDOWS: readonly AnalyticsWindow[] = ['24h', '7d', '30d', '90d'];
export const ANALYTICS_WINDOW_MS: Readonly<Record<AnalyticsWindow, number>> = {
  '24h': 86_400_000,
  '7d': 7 * 86_400_000,
  '30d': 30 * 86_400_000,
  '90d': 90 * 86_400_000,
};

export type AnalyticsBucket = 'hour' | 'day';
export const ANALYTICS_BUCKETS: readonly AnalyticsBucket[] = ['hour', 'day'];
export type AnalyticsInclude = 'ops' | 'cost';
export const ANALYTICS_INCLUDES: readonly AnalyticsInclude[] = ['ops', 'cost'];

export type AnalyticsSeriesPoint = Pick<
  AnalyticsUsageTotals,
  'valueUsd' | 'billedUsd' | 'totalTokens' | 'cacheReadTokens'
>;

export interface AnalyticsCostSeriesBucket {
  /** Bucket start (ISO). */
  t: string;
  byBilling: Record<UsageBillingMode, AnalyticsSeriesPoint>;
}

export type AnalyticsProjectCost = {
  project: string;
  runs: number;
  sessions: number;
} & AnalyticsUsageTotals;
export type AnalyticsModelCost = {
  model: string;
  provider: string | null;
  billing: UsageBillingMode;
} & AnalyticsUsageTotals;
export type AnalyticsSeatCost = { seat: string; billing: UsageBillingMode } & AnalyticsUsageTotals;

/** Farmslot work paid by one subscription account; a null `accountRef` is unattributed usage. */
export type AnalyticsAccountCost = { accountRef: string | null } & AnalyticsUsageTotals;

export type AnalyticsTopRun = {
  /** Run id, or `session:<id>` for a native session record. */
  runId: string;
  kind: 'run' | 'session';
  project: string;
  title: string | null;
  status: string;
  ts: string;
  slices: AnalyticsUsageSlice[];
} & AnalyticsUsageTotals;

export interface AnalyticsCostCoverage {
  full: number;
  partial: number;
  tokensOnly: number;
  /** Records written before usage capture with no token counts either. */
  legacyNoUsage: number;
}

export interface AnalyticsCostResult {
  since: string | null;
  until: string;
  bucket: AnalyticsBucket;
  totals: AnalyticsUsageTotals;
  /** Same-length window immediately before `since`; null for an unbounded range. */
  previous: AnalyticsUsageTotals | null;
  /** Runs and sessions counted in the window. */
  runs: number;
  sessions: number;
  previousRuns: number | null;
  /** Median API-equivalent value per priced run. */
  p50RunValueUsd: number | null;
  series: AnalyticsCostSeriesBucket[];
  byProject: AnalyticsProjectCost[];
  byModel: AnalyticsModelCost[];
  bySeat: AnalyticsSeatCost[];
  /**
   * Subscription usage per account; its null row is what no account could be named for.
   * Absent in results of gateways, or stored results, from before accounts were recorded.
   */
  byAccount?: AnalyticsAccountCost[];
  byRole: Record<string, AnalyticsUsageTotals>;
  byFlow: Record<string, AnalyticsUsageTotals>;
  /** Most valuable runs and sessions, limit 20. */
  topRuns: AnalyticsTopRun[];
  /** API-equivalent value spent on failed or cancelled terminal runs. */
  failedValueUsd: number;
  /** Unpriced receipts inside that failed spend; with a zero value it is unpriced, not $0. */
  failedUnpricedReceipts: number;
  previousFailedUnpricedReceipts: number | null;
  /** Unpriced metered receipts: billed spend is a lower bound while any exist. */
  meteredUnpricedReceipts: number;
  previousMeteredUnpricedReceipts: number | null;
  previousFailedValueUsd: number | null;
  coverage: AnalyticsCostCoverage;
}

export function emptyUsageTotals(): AnalyticsUsageTotals {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    valueUsd: 0,
    billedUsd: 0,
    cacheSavingsUsd: 0,
    receipts: 0,
    unpricedReceipts: 0,
  };
}

const TOTAL_FIELDS = [
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'reasoningTokens',
  'totalTokens',
  'valueUsd',
  'billedUsd',
  'cacheSavingsUsd',
  'receipts',
  'unpricedReceipts',
] as const satisfies ReadonlyArray<keyof AnalyticsUsageTotals>;

/** Add `next` into `target` in place and return it. */
export function addUsageTotals(
  target: AnalyticsUsageTotals,
  next: AnalyticsUsageTotals,
): AnalyticsUsageTotals {
  for (const field of TOTAL_FIELDS) target[field] += next[field];
  return target;
}

/** Copy only the totals fields out of a slice or keyed row. */
export function pickUsageTotals(row: AnalyticsUsageTotals): AnalyticsUsageTotals {
  return addUsageTotals(emptyUsageTotals(), row);
}

/** Cache reads as a share of all prompt tokens (input + cache read + cache write), 0-1. */
export function usageCacheHitRate(totals: AnalyticsUsageTotals): number | null {
  const prompt = totals.inputTokens + totals.cacheReadTokens + totals.cacheWriteTokens;
  return prompt > 0 ? totals.cacheReadTokens / prompt : null;
}
