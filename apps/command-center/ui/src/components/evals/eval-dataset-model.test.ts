import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  EVAL_BENCH_VIEW,
  EVAL_DATASET_VIEW,
  type EvalBenchTrial,
  type EvalDatasetCase,
  type EvalDatasetGetResult,
} from '@farmslot/protocol';
import { validViewRoute } from '@farmslot/protocol/surfaces/view-links';

import {
  datasetMatrix,
  hasMiss,
  intakeReceipt,
  liveFamilies,
  relativeVerdict,
} from './eval-dataset-model.js';

const record = {
  version: 1,
  project: 'demo',
  createdAt: '2026-01-01',
  updatedAt: '2026-01-02',
} as const;
const entry: EvalDatasetCase = {
  ...record,
  kind: 'eval-case',
  caseId: 'filters',
  taskProfile: 'dev',
  source: { kind: 'merged-pr', repo: 'demo/app', prNumber: 42 },
  objectiveHash: 'digest',
  problemStatement: 'Keep filters',
  candidateStrategies: [],
};
const dataset: EvalDatasetGetResult = {
  cases: [entry],
  dataset: {
    ...record,
    kind: 'eval-dataset',
    datasetId: 'suite',
    label: 'Suite',
    items: [{ datasetItemId: entry.caseId, taskProfile: entry.taskProfile, source: entry.source }],
  },
};
const trial: EvalBenchTrial = {
  runId: 'a',
  dataset: 'suite',
  item: 'filters',
  sourceSha256: 'source',
  problemType: 'dev',
  area: 'search',
  sizeClass: 'small',
  model: 'A',
  modelId: 'a',
  route: 'local',
  effort: 'high',
  reference: { repo: 'demo/app', pr: 42, base: 'b', head: 'h' },
  verdict: 'MATCHES-REF',
  verdictVsMerged: 'PARTIAL',
  unscored: null,
  mergeable: null,
  original: null,
  host: 'east',
  usage: {
    turns: null,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    reasoningTokens: null,
    costNote: null,
    costUsd: null,
    wallMinutes: null,
  },
};

test('the matrix requires the same dataset, case, task and reference, and never discards repeats', () => {
  const rows = [
    trial,
    { ...trial, runId: 'retry' },
    { ...trial, dataset: 'other' },
    { ...trial, item: 'other' },
    { ...trial, problemType: 'proof' },
    { ...trial, reference: { ...trial.reference, pr: 43 } },
  ];
  const { arms, counted } = datasetMatrix(dataset, rows, false, '');
  assert.equal(counted, 2);
  assert.deepEqual(
    arms[0].byCase.get('filters')?.map((t) => t.runId),
    ['a', 'retry'],
  );
  assert.equal(arms[0].solved, 2);
  assert.equal(relativeVerdict(trial, arms[0].byCase.get('filters')), '');
});
test('host and strict controls exclude unknowns and keep an empty arm visible', () => {
  const rows = [
    trial,
    { ...trial, runId: 'b', host: 'west', strictUnnudged: true },
    { ...trial, runId: 'c', waveId: 'other', strictUnnudged: false },
  ];
  assert.equal(datasetMatrix(dataset, rows, false, '', 'host').arms.length, 3);
  assert.equal(datasetMatrix(dataset, rows, true, 'east').counted, 0);
  const { arms, counted } = datasetMatrix(dataset, rows, true, 'west');
  assert.equal(counted, 1);
  assert.equal(arms.length, 2);
  assert.equal(arms[1].scored, 0);
});
test('only comparable, scored pre-review results flip or regress', () => {
  const miss = { ...trial, verdict: 'PARTIAL' };
  assert.equal(relativeVerdict(trial, [miss]), 'Flip +');
  assert.equal(relativeVerdict(miss, [trial]), 'Regression');
  assert.equal(relativeVerdict({ ...miss, unscored: 'cancelled' }, [trial]), '');
  assert.equal(
    relativeVerdict({ ...miss, reference: { ...trial.reference, head: 'new' } }, [trial]),
    'Different reference',
  );
  assert.ok(hasMiss(entry, datasetMatrix(dataset, [miss], false, '').arms));
});
test('only held runs of the same family, project and ticket share live cards', () => {
  const run = {
    project: 'demo',
    ticketOrPr: 'filters',
    flowType: 'dev',
    familyId: 'f',
    completionPolicy: 'hold-for-promotion',
  } as const;
  const groups = liveFamilies([
    run,
    run,
    { ...run, familyId: 'g' },
    { ...run, project: 'other' },
    { ...run, ticketOrPr: 'tags' },
    { ...run, archivedAt: 'yesterday' },
    { ...run, completionPolicy: 'artifact-only' },
  ]);
  assert.deepEqual(
    groups.map((group) => group.length),
    [2, 1, 1, 1],
  );
});
test('intake JSON must match both stored objective and cleaned text, including unchanged receipts', () => {
  const receipt = {
    objectiveHash: 'digest',
    originalText: 'Keep filters',
    cleanedText: 'Keep filters',
    beforeAfterDiff: '',
  };
  assert.equal(intakeReceipt(receipt, entry)?.diff, '');
  assert.equal(
    intakeReceipt({ command: 'eval.intake', status: 'ok', data: receipt }, entry)?.before,
    receipt.originalText,
  );
  for (const patch of [
    { objectiveHash: 'other' },
    { cleanedText: 'different' },
    { beforeAfterDiff: 42 },
  ])
    assert.equal(intakeReceipt({ ...receipt, ...patch }, entry), null);
});
test('compare and live selections survive share links without storing prompts', () => {
  const params = new URLSearchParams();
  EVAL_BENCH_VIEW.write(params, 'datasets');
  for (const field of Object.values(EVAL_DATASET_VIEW)) params.set(field.key, 'selection');
  EVAL_DATASET_VIEW.mode.write(params, 'live');
  assert.ok(validViewRoute('#evals?' + params));
  assert.equal(EVAL_BENCH_VIEW.read(params), 'datasets');
  assert.equal(EVAL_DATASET_VIEW.mode.read(params), 'live');
  EVAL_DATASET_VIEW.mode.write(params, 'eval');
  assert.equal(params.has('evalMode'), false);
});
