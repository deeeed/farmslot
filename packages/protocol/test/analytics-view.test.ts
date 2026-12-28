// Zero-mock tests for the analytics view model Command Center and Companion share.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ANALYTICS_RANGES,
  ANALYTICS_VIEW_TABS,
  ANALYTICS_WINDOW_MAX_AGE_MS,
  analyticsBillingSplit,
  analyticsCostKpis,
  type AnalyticsCostResult,
  type AnalyticsCostSeriesBucket,
  analyticsCoverageNotes,
  analyticsFilterOptions,
  analyticsOpsCards,
  analyticsOpsFilterRows,
  analyticsOpsFilters,
  analyticsOptionLabel,
  type AnalyticsQueryResult,
  analyticsScopeLabel,
  analyticsTimeline,
  analyticsTotalsRows,
  type AnalyticsUsageTotals,
  analyticsWindowExpired,
  clearAnalyticsFilters,
  createViewStateContext,
  emptyUsageTotals,
  formatOpsDuration,
  formatPricedUsd,
  formatUsageMetric,
  formatUsagePct,
  formatUsageTokens,
  formatUsageUsd,
  pricedUsageDelta,
  projectBilledText,
  readAnalyticsSelection,
  selectAnalyticsRange,
  toggleAnalyticsOpsFilter,
  toggleAnalyticsProject,
  usageBilledText,
  type UsageBillingMode,
  usageDelta,
  usagePointsDelta,
} from '../src/index.js';

const usage = (fields: Partial<AnalyticsUsageTotals>): AnalyticsUsageTotals => ({
  ...emptyUsageTotals(),
  ...fields,
});

function costResult(fields: Partial<AnalyticsCostResult> = {}): AnalyticsCostResult {
  return {
    since: '2026-12-12T00:00:00.000Z',
    until: '2026-12-19T00:00:00.000Z',
    bucket: 'day',
    totals: usage({}),
    previous: null,
    runs: 0,
    sessions: 0,
    previousRuns: null,
    p50RunValueUsd: null,
    series: [],
    byProject: [],
    byModel: [],
    bySeat: [],
    byRole: {},
    byFlow: {},
    topRuns: [],
    failedValueUsd: 0,
    failedUnpricedReceipts: 0,
    previousFailedUnpricedReceipts: null,
    meteredUnpricedReceipts: 0,
    previousMeteredUnpricedReceipts: null,
    previousFailedValueUsd: null,
    coverage: { full: 0, partial: 0, tokensOnly: 0, legacyNoUsage: 0 },
    ...fields,
  };
}

const model = (billing: UsageBillingMode, fields: Partial<AnalyticsUsageTotals>) => ({
  model: `${billing}-model`,
  provider: null,
  billing,
  ...usage(fields),
});

const stats = (n: number, p50: number | null, p90: number | null, max: number | null) => ({
  n,
  p50,
  p90,
  max,
});

function opsResult(fields: Partial<AnalyticsQueryResult> = {}): AnalyticsQueryResult {
  const none = stats(0, null, null, null);
  return {
    generatedAt: '2026-12-19T00:00:00.000Z',
    matchedRuns: 0,
    scannedRuns: 0,
    parseFailures: 0,
    byStatus: {},
    byModel: {},
    tokensByModel: {},
    tokens: none,
    byRunner: {},
    byTemplate: {},
    bottleneck: [],
    wall: none,
    idle: none,
    failureByStep: {},
    failureByReason: {},
    reviewLoops: { distribution: {}, p50: null, p90: null, max: null },
    ci: { resultBreakdown: {}, pollCount: none, inlineFixAttempts: none },
    nudges: { avg: 0, zeroRate: 0, byModel: {} },
    dimensions: { projects: [], hosts: [], flowTypes: [], runners: [], models: [] },
    ...fields,
  };
}

function viewState(query = '') {
  let params = new URLSearchParams(query);
  return createViewStateContext({
    read: () => params,
    write: (next) => {
      params = next;
    },
    subscribe: () => () => {},
  });
}

test('amounts are compact and a pricing gap is never shown as $0', () => {
  assert.deepEqual([0, 0.0042, 0.42, 12.4, 1600, 15_400].map(formatUsageUsd), [
    '$0',
    '$0.0042',
    '$0.42',
    '$12.40',
    '$1.6k',
    '$15k',
  ]);
  assert.deepEqual([0, 812, 1500, 2_400_000, 1_200_000_000].map(formatUsageTokens), [
    '0',
    '812',
    '1.5k',
    '2.40M',
    '1.20B',
  ]);
  assert.equal(formatUsageMetric(1500, 'tokens'), '1.5k');
  assert.equal(formatUsageMetric(1500, 'billed'), '$1.5k');
  assert.equal(formatUsagePct(null), '—');
  assert.equal(formatPricedUsd(0, 2), 'unpriced');
  assert.equal(formatPricedUsd(3, 2), '$3.00+');
  assert.equal(formatPricedUsd(0, 0), '$0');
  assert.deepEqual([null, 420, 2400, 90_000, 10_800_000].map(formatOpsDuration), [
    '—',
    '420ms',
    '2.4s',
    '1.5m',
    '3.0h',
  ]);
});

test('comparisons name a missing, new or partly priced previous window', () => {
  assert.equal(usageDelta(5, null), null);
  assert.equal(usageDelta(0, 0), 'flat vs prev');
  assert.equal(usageDelta(5, 0), 'new vs prev');
  assert.equal(usageDelta(5, 10), '-50% vs prev');
  assert.equal(usagePointsDelta(0.8, 0.75), '+5 pts vs prev');
  assert.equal(usagePointsDelta(null, 0.75), null);
  assert.equal(pricedUsageDelta(0, 10, 3, 0), null);
  assert.equal(pricedUsageDelta(15, 10, 0, 1), '+50% vs prev (priced only)');
  assert.equal(pricedUsageDelta(15, 10, 0, 0), '+50% vs prev');
});

test('KPIs keep billed spend, API-equivalent value and failed spend apart', () => {
  const cost = costResult({
    totals: usage({
      valueUsd: 40,
      billedUsd: 4,
      totalTokens: 2_000_000,
      outputTokens: 1500,
      inputTokens: 100,
      cacheReadTokens: 300,
      cacheSavingsUsd: 2,
      unpricedReceipts: 1,
    }),
    previous: usage({ valueUsd: 20, billedUsd: 8, totalTokens: 1_000_000 }),
    runs: 6,
    previousRuns: 3,
    sessions: 2,
    p50RunValueUsd: 1.5,
    failedValueUsd: 10,
    previousFailedValueUsd: 10,
  });
  const kpis = Object.fromEntries(analyticsCostKpis(cost).map((k) => [k.id, k]));
  assert.deepEqual(Object.keys(kpis), ['billed', 'value', 'tokens', 'cache', 'runs', 'failed']);
  assert.equal(kpis.billed?.value, '$4.00');
  assert.equal(kpis.billed?.delta, '-50% vs prev');
  assert.equal(kpis.value?.value, '$40.00+');
  assert.equal(kpis.value?.delta, '+100% vs prev (priced only)');
  assert.equal(kpis.tokens?.note, '1.5k output · 300 cache read');
  assert.equal(kpis.cache?.value, '75%');
  assert.equal(kpis.cache?.delta, null);
  assert.equal(kpis.runs?.note, '2 chat/Co-Pilot sessions · p50 $1.50/run');
  assert.equal(kpis.failed?.delta, '0% vs prev');
  assert.equal(kpis.failed?.note, '25% of value');

  const failed = (fields: Partial<AnalyticsCostResult>) =>
    analyticsCostKpis(costResult(fields)).find((k) => k.id === 'failed');
  assert.equal(failed({})?.note, 'failed + cancelled runs');
  assert.equal(failed({ failedUnpricedReceipts: 2 })?.value, 'unpriced');
  assert.equal(failed({ failedUnpricedReceipts: 2 })?.note, 'failed + cancelled runs, unpriced');
});

test('the billing split merges models per mode and shares one unit', () => {
  const byModel = [
    model('metered', { valueUsd: 5, billedUsd: 5, totalTokens: 10 }),
    model('local', { valueUsd: 5, totalTokens: 900 }),
    model('metered', { valueUsd: 10, billedUsd: 10, totalTokens: 10 }),
  ];
  const split = analyticsBillingSplit(costResult({ byModel }));
  assert.deepEqual(
    split.map((r) => [r.mode, r.share, usageBilledText(r.mode, r.totals)]),
    [
      ['metered', 0.75, 'billed $15.00'],
      ['local', 0.25, 'billed $0 · shadow $5.00'],
    ],
  );
  assert.equal(byModel[0]?.valueUsd, 5, 'the gateway result is not mutated');
  const unpriced = analyticsBillingSplit(
    costResult({
      byModel: [
        model('unknown', { totalTokens: 300, unpricedReceipts: 1 }),
        model('metered', { totalTokens: 100, unpricedReceipts: 1 }),
      ],
    }),
  );
  assert.deepEqual(
    unpriced.map((r) => [r.share, usageBilledText(r.mode, r.totals)]),
    [
      [0.25, 'billed unpriced'],
      [0.75, 'value unpriced'],
    ],
  );
  assert.deepEqual(analyticsBillingSplit(costResult()), []);
  assert.equal(analyticsBillingSplit(costResult({ byModel: [model('local', {})] }))[0]?.share, 0);
});

test('project billed spend is a lower bound while metered receipts are unpriced', () => {
  const gap = costResult({ meteredUnpricedReceipts: 1 });
  assert.equal(projectBilledText(gap, usage({ unpricedReceipts: 1 })), '$0+');
  assert.equal(projectBilledText(gap, usage({ billedUsd: 2, unpricedReceipts: 1 })), '$2.00+');
  assert.equal(projectBilledText(gap, usage({ billedUsd: 2 })), '$2.00');
  assert.equal(projectBilledText(costResult(), usage({ unpricedReceipts: 1 })), '$0');
});

test('timeline bars stack billing modes for the chosen metric', () => {
  const point = { valueUsd: 0, billedUsd: 0, totalTokens: 0, cacheReadTokens: 0 };
  const bucket = (t: string, metered: number, local: number): AnalyticsCostSeriesBucket => ({
    t,
    byBilling: {
      subscription: point,
      metered: { ...point, valueUsd: metered, billedUsd: metered, totalTokens: 7 },
      local: { ...point, valueUsd: local, totalTokens: 9 },
      unknown: point,
    },
  });
  const series = [
    bucket('2026-12-18T09:00:00.000Z', 1, 2),
    bucket('2026-12-18T10:00:00.000Z', 4, 0),
  ];
  const value = analyticsTimeline({ series, bucket: 'hour' }, 'value');
  assert.equal(value.max, 4);
  assert.deepEqual(value.bars[0], {
    t: '2026-12-18T09:00:00.000Z',
    label: '09:00',
    total: 3,
    segments: [
      { mode: 'metered', value: 1 },
      { mode: 'local', value: 2 },
    ],
  });
  assert.deepEqual(
    analyticsTimeline({ series, bucket: 'hour' }, 'billed').bars.map((b) => b.total),
    [1, 4],
  );
  assert.equal(analyticsTimeline({ series, bucket: 'hour' }, 'tokens').max, 16);
  assert.match(analyticsTimeline({ series, bucket: 'day' }, 'value').bars[0]?.label ?? '', /18/);
  assert.deepEqual(analyticsTimeline({ series: [], bucket: 'day' }, 'value'), { bars: [], max: 1 });
});

test('tab and range ids label themselves', () => {
  assert.deepEqual([...ANALYTICS_VIEW_TABS, ...ANALYTICS_RANGES].map(analyticsOptionLabel), [
    'Cost',
    'Ops',
    '24h',
    '7d',
    '30d',
    '90d',
    'All',
    'Custom',
  ]);
});

test('scope, coverage and keyed totals describe what is shown', () => {
  assert.equal(analyticsScopeLabel([]), 'all projects');
  assert.equal(analyticsScopeLabel(['alpha']), 'alpha');
  assert.equal(analyticsScopeLabel(['alpha', 'beta']), '2 projects');
  assert.deepEqual(analyticsCoverageNotes(costResult()), []);
  assert.deepEqual(
    analyticsCoverageNotes(
      costResult({ coverage: { full: 1, partial: 0, tokensOnly: 2, legacyNoUsage: 3 } }),
    ),
    ['2 tokens-only record(s)', '3 legacy record(s) without usage'],
  );
  assert.deepEqual(
    analyticsTotalsRows({ fix: usage({ valueUsd: 1 }), worker: usage({ valueUsd: 9 }) }).map(
      (r) => r.key,
    ),
    ['worker', 'fix'],
  );
});

test('ops cards scale bars to the longest p90 and sort counts', () => {
  const cards = analyticsOpsCards(
    opsResult({
      bottleneck: [
        { step: 'worker', stats: stats(4, 60_000, 120_000, 180_000) },
        { step: 'ci', stats: stats(1, 30_000, null, 30_000) },
      ],
      failureByStep: { prepare: 1, ci: 3 },
      tokens: stats(2, 1500, 2500, 3000),
      tokensByModel: { small: 10, big: 2_000_000_000 },
      nudges: { avg: 0.5, zeroRate: 0.75, byModel: {} },
    }),
  );
  const byTitle = new Map(cards.map((card) => [card.title, card]));
  const steps = byTitle.get('Step bottlenecks (p50 / p90 / max)');
  assert.ok(steps?.kind === 'bars');
  assert.deepEqual(steps.bars, [
    { label: 'worker', p50: 0.5, p90: 1, text: '1.0m / 2.0m / 3.0m · n=4' },
    { label: 'ci', p50: 0.25, p90: 0.25, text: '30.0s / — / 30.0s · n=1' },
  ]);
  const failures = byTitle.get('Failures by step');
  assert.ok(failures?.kind === 'counts');
  assert.equal(failures.tone, 'fail');
  assert.deepEqual(failures.counts, [
    { label: 'ci', value: '3' },
    { label: 'prepare', value: '1' },
  ]);
  const tokens = byTitle.get('Tokens (per-run total)');
  assert.ok(tokens?.kind === 'counts');
  assert.deepEqual(tokens.counts[0], { label: 'big', value: '2.00B' });
  assert.deepEqual(tokens.summary?.at(-1), { label: 'n=2' });
  const nudges = byTitle.get('Nudges (human babysitting)');
  assert.ok(nudges?.kind === 'counts');
  assert.deepEqual(nudges.summary?.at(-1), { label: 'zero-nudge', value: '75%' });

  const none = analyticsOpsCards(opsResult()).find((c) => c.title === 'Tokens (per-run total)');
  assert.ok(none?.kind === 'counts');
  assert.equal(none.empty, 'no usage captured');
});

test('filter options keep a selection that the range no longer contains', () => {
  assert.deepEqual(analyticsFilterOptions(['b', 'a', 'b'], ['z']), ['a', 'b', 'z']);
  const { dimensions } = opsResult({
    dimensions: { projects: [], hosts: ['mini'], flowTypes: [], runners: [], models: [] },
  });
  assert.deepEqual(analyticsOpsFilterRows(dimensions, { runner: 'codex' }), [
    { key: 'host', label: 'Host', active: '', options: ['mini'] },
    { key: 'runner', label: 'Runner', active: 'codex', options: ['codex'] },
  ]);
});

test('view edits toggle filters and drop custom bounds with the custom range', () => {
  const view = viewState('view=ops&range=custom&from=2026-12-01&to=2026-12-03&model=m1');
  view.update((values) => selectAnalyticsRange(values, '30d'));
  assert.equal(view.snapshot(), 'view=ops&range=30d&model=m1');
  view.update((values) => toggleAnalyticsOpsFilter(values, 'flowType', 'dev'));
  view.update((values) => toggleAnalyticsOpsFilter(values, 'host', 'mini'));
  assert.deepEqual(analyticsOpsFilters(readAnalyticsSelection(view)), {
    host: 'mini',
    flowType: 'dev',
    model: 'm1',
  });
  view.update((values) => toggleAnalyticsOpsFilter(values, 'host', 'mini'));
  view.update((values) => toggleAnalyticsOpsFilter(values, 'flowType', 'not-a-flow'));
  assert.deepEqual(analyticsOpsFilters(readAnalyticsSelection(view)), { model: 'm1' });
  view.update(clearAnalyticsFilters);
  assert.equal(view.snapshot(), 'view=ops&range=30d');

  assert.deepEqual(toggleAnalyticsProject(['beta'], 'alpha'), ['alpha', 'beta']);
  assert.deepEqual(toggleAnalyticsProject(['alpha', 'beta'], 'alpha'), ['beta']);
});

test('only a settled relative window expires', () => {
  const now = 10 * ANALYTICS_WINDOW_MAX_AGE_MS;
  const old = { status: 'ready', observedAt: now - ANALYTICS_WINDOW_MAX_AGE_MS };
  assert.equal(analyticsWindowExpired('7d', old, now), true);
  assert.equal(analyticsWindowExpired('7d', { ...old, observedAt: now - 1 }, now), false);
  assert.equal(analyticsWindowExpired('7d', { ...old, status: 'loading' }, now), false);
  assert.equal(analyticsWindowExpired('7d', { status: 'ready' }, now), false);
  assert.equal(analyticsWindowExpired('all', old, now), false);
  assert.equal(analyticsWindowExpired('custom', old, now), false);
});
