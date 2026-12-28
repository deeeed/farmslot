import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  clearEvalListFilters,
  EVAL_SORT,
  type EvalBenchTrial,
  type EvalDatasetCase,
  evalRunGroups,
  type RunListRow,
  sortEvalBenchTrials,
  sortEvalCases,
  sortEvalRuns,
} from '../src/index.js';
import { validViewRoute } from '../src/surfaces/view-links-schema.js';

const run = (id: string, createdAt: string, completedAt?: string) => ({
  id,
  createdAt,
  completedAt,
});
const ids = (rows: readonly { id: string }[]) => rows.map(({ id }) => id).join();

test('newest first leaves no trace in a link, and an unknown order reads as newest', () => {
  const params = new URLSearchParams('view=results&evalMode=live&q=cart');
  assert.equal(EVAL_SORT.read(params), 'newest');
  EVAL_SORT.write(params, 'oldest');
  assert.equal(params.toString(), 'view=results&evalMode=live&q=cart&evalSort=oldest');
  assert.equal(validViewRoute(`#evals?${params}`), true);
  clearEvalListFilters({ set: (field, value) => field.write(params, value) });
  assert.equal(EVAL_SORT.read(params), 'oldest', 'an order is no filter');
  EVAL_SORT.write(params, 'newest');
  assert.equal(params.has('evalSort'), false);
  assert.equal(EVAL_SORT.read(new URLSearchParams('evalSort=sideways')), 'newest');
});

test('runs go by when they started, else ended; equal dates by id; undated ones last', () => {
  const runs = [
    run('none', ''),
    run('b', '2026-01-02T00:00:00Z'),
    run('ended', 'unknown', '2026-01-03T00:00:00Z'),
    // The same moment as b, written in another zone.
    run('a', '2026-01-02T02:00:00+02:00'),
    run('first', '2026-01-01T00:00:00Z'),
  ];
  assert.equal(ids(sortEvalRuns(runs, 'newest')), 'ended,a,b,first,none');
  assert.equal(ids(sortEvalRuns(runs, 'oldest')), 'first,a,b,ended,none');
  assert.equal(ids(runs), 'none,b,ended,a,first', 'the rows given stay as they were');
});

test('groups follow the order of their runs, and one that still runs stays first', () => {
  const row = (id: string, familyId: string, day: number, status: RunListRow['status']) => ({
    ...run(id, `2026-01-0${day}T00:00:00Z`),
    project: 'demo',
    familyId,
    ticketOrPr: id,
    flowType: 'fix-bug' as const,
    completionPolicy: 'artifact-only' as const,
    archivedAt: null,
    status,
    engineState: { evalExperiment: { experimentId: familyId } },
  });
  const rows = [
    row('a1', 'a', 1, 'done'),
    row('b2', 'b', 2, 'done'),
    row('live', 'c', 3, 'running'),
    row('a4', 'a', 4, 'done'),
  ];
  const order = (sort?: 'oldest') => evalRunGroups(rows, sort).map(({ runs }) => ids(runs));
  assert.deepEqual(order(), ['live', 'a4,a1', 'b2']);
  assert.deepEqual(order('oldest'), ['live', 'a1,a4', 'b2']);
});

test('archived trials take the date of their run, and the rest keep the archive order', () => {
  const usage = {
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    reasoningTokens: null,
    costUsd: null,
    costNote: null,
    turns: null,
    wallMinutes: null,
  };
  const trials = ['z', 'old', 'c', 'new'].map(
    (runId): EvalBenchTrial => ({
      runId,
      sourceSha256: '',
      dataset: 'd',
      item: 'i',
      problemType: 'dev',
      area: '',
      sizeClass: '',
      model: '',
      modelId: '',
      route: '',
      effort: '',
      reference: { repo: 'example/shop', base: '', head: '', pr: null },
      verdict: null,
      verdictVsMerged: null,
      mergeable: null,
      unscored: null,
      usage,
      original: null,
    }),
  );
  const runs = [run('old', '2026-01-01T00:00:00Z'), run('new', '2026-01-02T00:00:00Z')];
  const order = (sort: 'newest' | 'oldest') => {
    const sorted = sortEvalBenchTrials(trials, runs, sort);
    return [sorted.trials.map(({ runId }) => runId).join(), sorted.undated];
  };
  assert.deepEqual(order('newest'), ['new,old,z,c', 2]);
  assert.deepEqual(order('oldest'), ['old,new,z,c', 2]);
});

test('cases go by their last change, else their merge', () => {
  const entry = (caseId: string, updatedAt: string, mergedAt?: string): EvalDatasetCase => ({
    version: 1,
    kind: 'eval-case',
    caseId,
    project: 'demo',
    taskProfile: 'dev',
    source: { kind: 'merged-pr', repo: 'example/shop', prNumber: 1 },
    objectiveHash: 'digest',
    candidateStrategies: [],
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt,
    ...(mergedAt ? { metadata: { mergedAt } } : {}),
  });
  const cases = [entry('changed', '2026-01-02T00:00:00Z'), entry('merged', '', '2026-01-03')];
  assert.deepEqual(
    sortEvalCases(cases, 'newest').map(({ caseId }) => caseId),
    ['merged', 'changed'],
  );
  const together = ['second-id', 'a-id'].map((caseId) => entry(caseId, '2026-01-02T00:00:00Z'));
  for (const sort of ['newest', 'oldest'] as const)
    assert.deepEqual(sortEvalCases(together, sort), together, 'saved together, kept as authored');
});
