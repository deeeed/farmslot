// Zero-mock tests for cost export, `#analytics` view state and `analytics.query` selectors.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { analyticsQueryParams } from '../src/client-cache/index.js';
import {
  analyticsCostCsv,
  analyticsCostCsvRows,
  analyticsCostJson,
  type AnalyticsCostResult,
  analyticsQueryParamsForView,
  analyticsViewRangeError,
  emptyUsageTotals,
  parseAnalyticsCostCsv,
} from '../src/index.js';

const totals = (valueUsd: number, totalTokens: number) => ({
  ...emptyUsageTotals(),
  valueUsd,
  billedUsd: valueUsd / 2,
  totalTokens,
  receipts: 1,
});

const cost: AnalyticsCostResult = {
  since: '2026-12-12T00:00:00.000Z',
  until: '2026-12-19T00:00:00.000Z',
  bucket: 'day',
  totals: totals(12.5, 9000),
  previous: null,
  runs: 3,
  sessions: 1,
  previousRuns: null,
  p50RunValueUsd: 4,
  series: [],
  byProject: [{ project: 'alpha, "quoted"\nproject', runs: 3, sessions: 1, ...totals(12.5, 9000) }],
  byModel: [
    { model: 'litellm/gpt-5.4', provider: 'litellm', billing: 'metered', ...totals(2, 10) },
  ],
  bySeat: [{ seat: 'seat-a', billing: 'subscription', ...totals(10.5, 8990) }],
  byAccount: [{ accountRef: 'acct_0123456789abcdef01234567', ...totals(10.5, 8990) }],
  byRole: { worker: totals(12.5, 9000) },
  byFlow: { dev: totals(12.25, 8980), chat: totals(0.25, 20) },
  topRuns: [],
  failedValueUsd: 0,
  failedUnpricedReceipts: 0,
  previousFailedUnpricedReceipts: null,
  meteredUnpricedReceipts: 0,
  previousMeteredUnpricedReceipts: null,
  previousFailedValueUsd: null,
  coverage: { full: 3, partial: 0, tokensOnly: 1, legacyNoUsage: 0 },
};

test('CSV export round-trips every row, including quoted cells', () => {
  const rows = parseAnalyticsCostCsv(analyticsCostCsv(cost));
  assert.deepEqual(rows, analyticsCostCsvRows(cost));
  assert.equal(rows.find((r) => r.section === 'project')?.key, 'alpha, "quoted"\nproject');
  assert.equal(rows.find((r) => r.section === 'flow' && r.key === 'chat')?.valueUsd, '0.25');
  assert.throws(() => parseAnalyticsCostCsv('nope\n'), /Not an analytics cost export/);
});

test('CSV export of a result from before accounts were recorded has no account rows', () => {
  const { byAccount: _byAccount, ...older } = cost;
  assert.ok(!analyticsCostCsvRows(older).some(({ section }) => section === 'account'));
});

test('JSON export round-trips the cost result', () => {
  assert.deepEqual(JSON.parse(analyticsCostJson(cost)), cost);
});

test('view selections map to gateway-resolved windows and custom UTC day ranges', () => {
  const base = { view: 'cost' as const, projects: [], from: '', to: '' };
  assert.deepEqual(analyticsQueryParamsForView({ ...base, range: '7d' }), {
    include: ['cost'],
    window: '7d',
  });
  assert.deepEqual(
    analyticsQueryParamsForView({
      ...base,
      range: 'custom',
      from: '2026-12-01',
      to: '2026-12-03',
      projects: ['b', 'a'],
    }),
    {
      include: ['cost'],
      projects: ['a', 'b'],
      since: '2026-12-01T00:00:00.000Z',
      until: '2026-12-04T00:00:00.000Z',
    },
  );
  assert.deepEqual(
    analyticsQueryParamsForView({ ...base, view: 'ops', range: 'all', host: 'mini' }),
    { include: ['ops'], host: 'mini' },
  );
});

test('query selectors are validated, typed and normalized for one cache key', () => {
  assert.deepEqual(
    analyticsQueryParams({ projects: ['b', 'a', 'b'], billing: ['metered'], window: '24h' }),
    { projects: ['a', 'b'], billing: ['metered'], window: '24h' },
  );
  assert.throws(() => analyticsQueryParams({ window: '180d' }), /Invalid analytics window/);
  assert.throws(() => analyticsQueryParams({ include: ['secrets'] }), /Invalid analytics include/);
  assert.throws(() => analyticsQueryParams({ projects: ['../x'] }), /Invalid domain selector/);
});

test('a reversed custom range is reported instead of broadening the query', () => {
  const view = {
    view: 'cost' as const,
    range: 'custom' as const,
    projects: [],
    from: '2026-12-10',
    to: '2026-12-05',
  };
  assert.match(analyticsViewRangeError(view) ?? '', /after the To date/);
  assert.equal(analyticsViewRangeError({ ...view, to: '2026-12-10' }), null);
  assert.equal(analyticsViewRangeError({ ...view, range: '7d' }), null);
  assert.match(analyticsViewRangeError({ ...view, from: 'garbage' }) ?? '', /From date is not/);
  assert.match(analyticsViewRangeError({ ...view, to: '2026-13-01' }) ?? '', /To date is not/);
  assert.match(analyticsViewRangeError({ ...view, to: '2026-02-30' }) ?? '', /To date is not/);
  assert.equal(analyticsViewRangeError({ ...view, from: '' }), null, 'an open bound is allowed');
});
