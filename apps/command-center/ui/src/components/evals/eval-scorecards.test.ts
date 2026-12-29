import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  createViewStateContext,
  type EvalBenchTrial,
  evalLiveRollups,
  type EvalLiveRun,
} from '@farmslot/protocol';

import { evalHarnessChip, evalProfileBadge } from './eval-arm-badges.js';
import { evalGuideStartsOpen, evalKnownCount, evalListIsRead } from './eval-guide.js';
import { evalComparedDataset } from './eval-live-trials.js';
import { evalScorecardRuns } from './eval-scorecard-arm.js';
import { evalScorecardFilters } from './eval-scorecard-filters.js';

const link = (query = '') =>
  createViewStateContext({
    read: () => new URLSearchParams(query),
    write: () => undefined,
    subscribe: () => () => undefined,
  });

const run = (id: string, day: number, flowType: 'dev' | 'fix-bug' = 'dev'): EvalLiveRun => ({
  id,
  project: 'demo',
  familyId: 'family',
  ticketOrPr: 'EVAL-1',
  slotId: null,
  flowType,
  status: 'done',
  createdAt: `2026-01-0${day}T00:00:00.000Z`,
  metrics: { nudgeCount: 0, runner: 'codex', model: 'gpt-5.5' },
  engineState: { evalExperiment: {} },
});

const archived = (runId: string, area: string, sizeClass: string): EvalBenchTrial => ({
  runId,
  sourceSha256: 'hash',
  dataset: 'bench',
  item: 'case',
  problemType: 'fix-bug',
  area,
  sizeClass,
  model: 'Model',
  modelId: 'model',
  route: 'hosted',
  effort: 'high',
  reference: { repo: 'example/shop', base: 'base', head: 'head', pr: 1 },
  verdict: null,
  verdictVsMerged: null,
  mergeable: null,
  unscored: null,
  usage: {
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    reasoningTokens: null,
    costUsd: null,
    costNote: null,
    turns: null,
    wallMinutes: null,
  },
  original: null,
});

test('area and size stand with the archive, and a leftover choice stays clearable without one', () => {
  const runs = [run('a', 1), run('b', 2, 'fix-bug')];
  const labels = (trials: EvalBenchTrial[], query = '') => {
    const { shared, archive } = evalScorecardFilters(runs, trials, link(query));
    return [shared, archive].map((groups) => groups.map(({ label }) => label));
  };
  const trials = [archived('x', 'Core', 'small'), archived('y', 'Cart', 'large')];
  assert.deepEqual(labels(trials), [
    ['Recipes (live)', 'Problem type', 'Harness', 'Model ID'],
    ['Area', 'Size'],
  ]);
  assert.deepEqual(labels([]), [['Recipes (live)', 'Profile'], []]);
  assert.deepEqual(labels([], 'area=Core'), [['Recipes (live)', 'Profile', 'Area (archive)'], []]);
});

test('the trials of a scorecard follow the date order of the link', () => {
  const runs = [run('a', 1), run('b', 3), run('other', 2, 'fix-bug'), run('c', 2)];
  const row = evalLiveRollups(runs).find(({ profile }) => profile === 'dev')!;
  const ids = (sort: 'newest' | 'oldest') => evalScorecardRuns(row, runs, sort).map(({ id }) => id);
  assert.deepEqual(ids('newest'), ['b', 'c', 'a']);
  assert.deepEqual(ids('oldest'), ['a', 'c', 'b']);
});

test('the guide starts open only on a gateway known to be empty', () => {
  assert.equal(evalGuideStartsOpen(0, 0), true);
  assert.equal(evalGuideStartsOpen(1, undefined), false);
  assert.equal(evalGuideStartsOpen(undefined, 3), false);
  assert.equal(evalGuideStartsOpen(0, undefined), null);
  assert.equal(evalGuideStartsOpen(undefined, 0), null);
});

test('only a complete read says a list is empty, and any read can say it is not', () => {
  const count = (data: string[]) => data.length;
  assert.equal(evalKnownCount({ status: 'ready', data: [] }, count), 0);
  // Active runs read before the run history arrive as a stale, empty list.
  assert.equal(evalKnownCount({ status: 'stale', data: [] }, count), undefined);
  assert.equal(evalKnownCount({ status: 'loading' }, count), undefined);
  assert.equal(evalKnownCount({ status: 'stale', data: ['run'] }, count), 1);
  // Merged runs without change notices may still lack their history.
  assert.equal(evalKnownCount({ status: 'unsupported', data: [] }, count), undefined);
  assert.equal(evalListIsRead({ status: 'unsupported', data: [] }), true);
  assert.equal(
    evalListIsRead({ status: 'unsupported', data: [], error: { code: 'x', message: 'x' } }),
    false,
  );
  assert.equal(evalListIsRead({ status: 'stale', data: [] }), false);
});

test('a comparison names a dataset only when every trial was launched from it', () => {
  const from = (id: string, suiteId?: string) => ({
    ...run(id, 1),
    engineState: { evalExperiment: { suiteId } },
  });
  assert.equal(evalComparedDataset([from('a', 'one'), from('b', 'one')]), 'one');
  assert.equal(evalComparedDataset([from('a', 'one'), from('b', 'two')]), null);
  assert.equal(evalComparedDataset([from('a', 'one'), from('b')]), null);
  assert.equal(evalComparedDataset([from('a'), from('b')]), null);
  assert.equal(evalComparedDataset([]), null);
});

test('a harness shows only when it says more than the runner, and each profile has a flow color', () => {
  assert.equal(evalHarnessChip('pi', 'pi'), '');
  assert.equal(evalHarnessChip('', 'pi'), '');
  assert.equal(evalHarnessChip('pi-farmslot-v1', 'pi'), 'pi-farmslot-v1');
  assert.deepEqual(evalProfileBadge('dev'), {
    flow: 'dev',
    overrides: { title: 'Task profile: dev' },
  });
  assert.equal(evalProfileBadge('proof').overrides.label, 'PROOF');
  assert.equal(evalProfileBadge('review').flow, 'review-pr');
});
