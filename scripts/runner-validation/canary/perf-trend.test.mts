import assert from 'node:assert/strict';
import test from 'node:test';

import {
  alertsOf,
  compareRun,
  hostState,
  median,
  type PerfMetric,
  type PerfRun,
  unmeasured,
} from './perf-trend.mjs';

const run = (value: number, extra: Partial<PerfRun> = {}, metric: Partial<PerfMetric> = {}) => {
  const result: PerfRun = {
    v: 1,
    at: '2026-01-01T00:00:00.000Z',
    sha: 'abc',
    host: 'h',
    cpus: 10,
    load: [1, 1, 1],
    status: 'clean',
    suites: {},
    metrics: { m: { suite: 's', label: 'm', unit: 'ms', value, ...metric } },
    ...extra,
  };
  return result;
};
const compare = (latest: PerfRun, earlier: PerfRun[]) => compareRun(latest, earlier)[0]!;
const steady = [100, 100, 100, 100, 100].map((value) => run(value));

test('median of odd and even counts', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
});

test('a 20% rise is a regression and just under it is not', () => {
  assert.equal(compare(run(120), steady).state, 'regression');
  assert.equal(compare(run(119.9), steady).state, 'ok');
  assert.equal(alertsOf(compareRun(run(120), steady)).length, 1);
});

test('the baseline is the last five clean runs, and one spike does not move it', () => {
  const earlier = [900, 900, 100, 100, 500, 100, 100].map((value) => run(value));
  const { baseline, baselineRuns } = compare(run(100), earlier);
  assert.deepEqual([baseline, baselineRuns], [100, 5]);
});

test('other hosts and runs that are not clean stay out of the baseline', () => {
  const others = [run(10, { host: 'other' }), run(10, { status: 'noisy' })];
  others.push(run(10, { status: 'partial' }), run(10, { status: 'skipped', metrics: {} }));
  assert.equal(compare(run(100), [...steady, ...others]).baseline, 100);
});

test('no baseline before three clean runs, but a budget still counts', () => {
  assert.equal(compare(run(500), steady.slice(0, 2)).state, 'new');
  assert.equal(compare(run(500, {}, { verdict: 'fail' }), []).state, 'breach');
});

test('a small absolute rise is noise', () => {
  const earlier = [1, 1, 1].map((value) => run(value));
  assert.equal(compare(run(2.9), earlier).state, 'ok');
  assert.equal(compare(run(3), earlier).state, 'regression');
});

test('a rise from zero alerts without a percentage', () => {
  const earlier = [0, 0, 0].map((value) => run(value, {}, { unit: 'count' }));
  const { state, delta } = compare(run(4, {}, { unit: 'count' }), earlier);
  assert.deepEqual([state, delta], ['regression', null]);
});

test('a tracked-only metric never regresses', () => {
  assert.equal(compare(run(300, {}, { trackOnly: true }), steady).state, 'ok');
});

test('a busy host mutes times and keeps bundle checks', () => {
  const noisy = { status: 'noisy' as const };
  assert.equal(compare(run(300, noisy, { verdict: 'fail' }), steady).state, 'noisy');
  const over = { unit: 'count' as const, verdict: 'fail' as const, loadProof: true };
  assert.equal(compare(run(300, noisy, over), steady).state, 'breach');
});

test('a bundle near its budget warns without an alert', () => {
  const near = run(96, {}, { unit: 'bytes', budget: 100, verdict: 'pass' });
  assert.equal(compare(near, []).state, 'warning');
  assert.equal(alertsOf(compareRun(near, [])).length, 0);
});

test('too few samples warn instead of regressing', () => {
  assert.equal(compare(run(500, {}, { verdict: 'unmeasured' }), steady).state, 'warning');
});

test('a skipped or partial night keeps the last numbers it lost without an alert', () => {
  const skipped = run(0, { status: 'skipped', metrics: {} });
  const rows = unmeasured(skipped, [
    run(90),
    run(100, {}, { verdict: 'fail' }),
    run(5, { host: 'x' }),
  ]);
  assert.deepEqual(
    rows.map(({ value, state }) => [value, state]),
    [[100, 'missing']],
  );
  assert.equal(alertsOf(rows).length, 0);
  assert.equal(unmeasured(run(1), steady).length, 0);
  const suites = { s: { status: 'error' as const, durationS: 1 } };
  const partial = run(1, { status: 'partial', suites });
  const full = run(100);
  full.metrics.other = { ...full.metrics.m!, value: 7 };
  assert.deepEqual(
    unmeasured(partial, [full]).map(({ id }) => id),
    ['other'],
  );
});

test('host load per CPU decides quiet, noisy or skip', () => {
  assert.deepEqual(
    [hostState(5, 10), hostState(5.1, 10), hostState(15, 10), hostState(15.1, 10)],
    ['quiet', 'noisy', 'noisy', 'skip'],
  );
});
