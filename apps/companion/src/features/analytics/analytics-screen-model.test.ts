import assert from 'node:assert/strict';
import test from 'node:test';

import {
  type AnalyticsCostResult,
  type AnalyticsQueryResult,
  type AnalyticsTimeline,
  type AnalyticsUsageTotals,
  type AnalyticsViewSelection,
  emptyUsageTotals,
} from '@farmslot/protocol';

import {
  analyticsBody,
  type AnalyticsBodyInput,
  analyticsRangeOptions,
  customRangeLabel,
  fitTimeline,
  modelRows,
  projectRows,
  seatRows,
  topRunRows,
  totalsRows,
} from './analytics-screen-model';

const usage = (fields: Partial<AnalyticsUsageTotals> = {}): AnalyticsUsageTotals => ({
  ...emptyUsageTotals(),
  ...fields,
});

const cost = (fields: Partial<AnalyticsCostResult> = {}): AnalyticsCostResult => ({
  since: null,
  until: '2026-12-19T00:00:00.000Z',
  bucket: 'day',
  totals: usage(),
  previous: null,
  runs: 1,
  sessions: 0,
  previousRuns: null,
  p50RunValueUsd: null,
  series: [],
  byProject: [],
  byModel: [],
  bySeat: [],
  byAccount: [],
  byRole: {},
  byFlow: {},
  topRuns: [],
  failedValueUsd: 0,
  failedUnpricedReceipts: 0,
  previousFailedUnpricedReceipts: null,
  meteredUnpricedReceipts: 0,
  previousMeteredUnpricedReceipts: null,
  previousFailedValueUsd: null,
  coverage: { full: 1, partial: 0, tokensOnly: 0, legacyNoUsage: 0 },
  ...fields,
});

const none = { n: 0, p50: null, p90: null, max: null };
const result = (fields: Partial<AnalyticsQueryResult> = {}): AnalyticsQueryResult => ({
  generatedAt: '2026-12-19T00:00:00.000Z',
  matchedRuns: 1,
  scannedRuns: 1,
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
});

const selection = (fields: Partial<AnalyticsViewSelection> = {}): AnalyticsViewSelection => ({
  view: 'cost',
  range: '7d',
  projects: [],
  from: '',
  to: '',
  ...fields,
});

const body = (fields: Partial<AnalyticsBodyInput>) =>
  analyticsBody({
    selection: selection(),
    hasFilters: false,
    invalid: null,
    connected: true,
    read: {},
    ...fields,
  });

test('a view without data says whether it is loading, offline, failed or invalid', () => {
  assert.deepEqual(body({}), { kind: 'loading' });

  const offline = body({ connected: false, read: { error: { message: 'socket closed' } } });
  assert.ok(offline.kind === 'message');
  assert.equal(offline.title, 'Offline');
  assert.equal(offline.retry, undefined, 'the reconnect reads again by itself');

  const failed = body({ read: { error: { message: 'sink unreadable' } } });
  assert.ok(failed.kind === 'message');
  assert.equal(failed.tone, 'error');
  assert.equal(failed.detail, 'sink unreadable');
  assert.equal(failed.retry, true);

  const invalid = body({
    invalid: 'The From date is after the To date.',
    read: { data: result() },
  });
  assert.ok(invalid.kind === 'message');
  assert.equal(invalid.detail, 'The From date is after the To date.');
});

test('held data stays on screen through an error or a disconnect', () => {
  const data = result({ cost: cost() });
  const read = { data, error: { message: 'socket closed' } };
  assert.equal(body({ read }).kind, 'cost');
  assert.equal(body({ connected: false, read }).kind, 'cost');
});

test('each tab has its own empty state, and an older gateway is not an empty one', () => {
  const emptyCost = body({ read: { data: result({ cost: cost({ runs: 0 }) }) } });
  assert.ok(emptyCost.kind === 'message');
  assert.equal(emptyCost.title, 'No usage in this range');
  assert.equal(
    body({ read: { data: result({ cost: cost({ runs: 0, sessions: 1 }) }) } }).kind,
    'cost',
  );

  const filtered = body({
    selection: selection({ view: 'ops' }),
    hasFilters: true,
    read: { data: result({ matchedRuns: 0 }) },
  });
  assert.ok(filtered.kind === 'message');
  assert.equal(filtered.title, 'No runs match');
  assert.match(filtered.detail ?? '', /Clear the filters/);

  const old = body({ read: { data: result() } });
  assert.ok(old.kind === 'message');
  assert.equal(old.title, 'No cost data from this gateway');
  assert.equal(
    body({ selection: selection({ view: 'ops' }), read: { data: result() } }).kind,
    'ops',
  );
});

test('custom dates from a link are an option only while they apply', () => {
  const values = (range: AnalyticsViewSelection['range']) =>
    analyticsRangeOptions(range).map((option) => option.value);
  assert.deepEqual(values('7d'), ['24h', '7d', '30d', '90d', 'all']);
  assert.deepEqual(values('custom'), ['24h', '7d', '30d', '90d', 'all', 'custom']);
  assert.equal(customRangeLabel(selection()), null);
  assert.equal(
    customRangeLabel(selection({ range: 'custom', from: '2026-12-01' })),
    '2026-12-01 to now (UTC)',
  );
  assert.equal(customRangeLabel(selection({ range: 'custom' })), 'All time');
});

test('a long timeline merges neighbours without losing usage', () => {
  const timeline: AnalyticsTimeline = {
    max: 5,
    bars: [1, 2, 3, 4, 5].map((value) => ({
      t: `t${value}`,
      label: `d${value}`,
      total: value,
      segments: [{ mode: value % 2 ? 'metered' : 'local', value }],
    })),
  };
  assert.equal(fitTimeline(timeline, 5), timeline);
  const fitted = fitTimeline(timeline, 3);
  assert.deepEqual(
    fitted.bars.map((bar) => [bar.label, bar.total]),
    [
      ['d1 – d2', 3],
      ['d3 – d4', 7],
      ['d5', 5],
    ],
  );
  assert.equal(fitted.max, 7);
  assert.deepEqual(fitted.bars[0]?.segments, [
    { mode: 'metered', value: 1 },
    { mode: 'local', value: 2 },
  ]);
});

test('rows keep billed spend next to the API-equivalent value', () => {
  const data = cost({
    byProject: [
      { project: 'alpha', runs: 2, sessions: 1, ...usage({ valueUsd: 10, billedUsd: 1 }) },
      { project: 'beta', runs: 1, sessions: 0, ...usage({ valueUsd: 5, totalTokens: 1500 }) },
    ],
    byModel: [
      {
        model: 'api',
        provider: 'p',
        billing: 'metered',
        ...usage({ totalTokens: 10, unpricedReceipts: 2 }),
      },
      { model: 'seat', provider: 'p', billing: 'subscription', ...usage({ valueUsd: 3 }) },
      { model: 'mystery', provider: null, billing: 'unknown', ...usage({ valueUsd: 1 }) },
    ],
    bySeat: [{ seat: 'seat-a', billing: 'subscription', ...usage({ valueUsd: 3 }) }],
  });
  const [alpha, beta] = projectRows(data);
  assert.equal(alpha?.detail, '2 runs · 1 session · 0 tok · cache —');
  assert.equal(alpha?.billed, 'billed $1.00');
  assert.equal(beta?.detail, '1 run · 1.5k tok · cache —');
  assert.equal(beta?.share, 0.5);

  const [api, seat, mystery] = modelRows(data);
  assert.equal(api?.value, 'unpriced');
  assert.equal(api?.billed, 'billed unpriced');
  assert.match(api?.detail ?? '', /^Metered API · .* · 2 unpriced$/);
  assert.equal(seat?.billed, 'billed $0');
  assert.equal(mystery?.billed, undefined);
  assert.equal(seatRows(data)[0]?.detail, 'billed $0 · shadow $3.00 · 0 tok');
  assert.deepEqual(
    totalsRows({ fix: usage({ valueUsd: 1 }), worker: usage({ valueUsd: 4 }) }).map((row) => [
      row.title,
      row.share,
    ]),
    [
      ['worker', 1],
      ['fix', 0.25],
    ],
  );
});

test('only runs open from the top list; native sessions have no run screen', () => {
  const item = { project: 'alpha', status: 'done', ts: '', slices: [], ...usage({ valueUsd: 1 }) };
  const rows = topRunRows(
    cost({
      topRuns: [
        { runId: 'run-1', kind: 'run', title: 'Fix login', ...item },
        { runId: 'session:s1', kind: 'session', title: null, ...item },
      ],
    }),
  );
  assert.deepEqual(
    rows.map((row) => [row.title, row.runId]),
    [
      ['Fix login', 'run-1'],
      ['session:s1', undefined],
    ],
  );
});
