import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  createViewStateContext,
  EVAL_DATASET_VIEW,
  EVAL_FILTER_VIEW,
  type EvalDatasetCase,
  type EvalPackageSource,
} from '@farmslot/protocol';
import { validViewRoute } from '@farmslot/protocol/surfaces/view-links';

import {
  evalCaseDatasets,
  evalCaseKey,
  evalCasesCatalog,
  filterEvalCatalog,
  matchesEvalCoverage,
  sortEvalCatalog,
  supersededEvalDatasets,
} from './eval-cases-catalog.js';
import {
  evalDatasetTrials,
  type EvalStoredDataset,
  type EvalTrialRow,
  indexEvalTrials,
} from './eval-live-trials.js';

const pr = (prNumber: number): EvalPackageSource => ({
  kind: 'merged-pr',
  repo: 'demo/app',
  prNumber,
});
const stored = (
  caseId: string,
  source: EvalPackageSource,
  extra: Partial<EvalDatasetCase> = {},
): EvalDatasetCase => ({
  version: 1,
  kind: 'eval-case',
  caseId,
  project: 'demo',
  label: `Case ${caseId}`,
  source,
  taskProfile: 'fix-bug',
  objectiveHash: `hash-${caseId}`,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  candidateStrategies: [],
  ...extra,
});
const dataset = (datasetId: string, cases: EvalDatasetCase[]): EvalStoredDataset => ({
  dataset: {
    version: 1,
    kind: 'eval-dataset',
    datasetId,
    project: 'demo',
    label: `Label ${datasetId}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
  cases,
});
/** A trial its launch filed under one dataset, or under none. */
const trial = (id: string, caseId: string, prNumber: number, suiteId?: string): EvalTrialRow => ({
  id,
  project: 'demo',
  familyId: id,
  ticketOrPr: 'EVAL-1',
  flowType: 'fix-bug',
  completionPolicy: 'artifact-only',
  status: 'done',
  createdAt: '2026-12-01T00:00:00.000Z',
  engineState: {
    evalExperiment: {
      ...(suiteId ? { suiteId } : {}),
      display: {
        caseId,
        caseLabel: 'case',
        sourceKind: 'merged-pr',
        sourceRepo: 'demo/app',
        sourcePrNumber: prNumber,
        armLibraries: [],
        blind: true,
        taskSummary: '',
      },
    },
  },
});
function catalog(data: EvalStoredDataset[], runs: EvalTrialRow[] = []) {
  const index = indexEvalTrials(
    runs,
    data.map((it) => it.dataset.datasetId),
  );
  return evalCasesCatalog(data, (id) =>
    evalDatasetTrials(index, data.find((it) => it.dataset.datasetId === id)!),
  );
}
function link(query = '') {
  let params = new URLSearchParams(query);
  return createViewStateContext({
    read: () => params,
    write: (next) => (params = next),
    subscribe: () => () => {},
  });
}

const one = stored('one', pr(1));
const two = stored('two', pr(2), { taskProfile: 'dev', tags: ['cart'] });
const DATA = [
  dataset('team', [one, two]),
  dataset('dev-set', [one]),
  // The same objective under another record.
  dataset('nightly', [stored('one-again', pr(1), { objectiveHash: one.objectiveHash })]),
];

test('a case in several datasets is listed once, with each of them', () => {
  const rows = catalog(DATA);
  assert.equal(rows.length, 2);
  assert.deepEqual(
    evalCaseDatasets(rows[0]).map((it) => it.datasetId),
    ['team', 'dev-set', 'nightly'],
  );
  assert.deepEqual(evalCaseDatasets(rows[1]), [{ datasetId: 'team', label: 'Label team' }]);
});

test('without an objective the source tells a case; project and profile always do', () => {
  const bare = (id: string, extra = {}) => stored(id, pr(7), { objectiveHash: '', ...extra });
  assert.equal(evalCaseKey(bare('a')), evalCaseKey(bare('b')));
  assert.notEqual(evalCaseKey(bare('a')), evalCaseKey({ ...bare('b'), source: pr(8) }));
  assert.notEqual(evalCaseKey(one), evalCaseKey({ ...one, taskProfile: 'proof' }));
  assert.notEqual(evalCaseKey(one), evalCaseKey({ ...one, project: 'web' }));
  // Reviews share generic instructions, so the reviewed change tells them apart.
  const review = (id: string, extra: Partial<EvalDatasetCase>) =>
    evalCaseKey(stored(id, pr(7), { objectiveHash: 'generic', taskProfile: 'review', ...extra }));
  const range = (digit: string) => ({
    baseCommit: digit.repeat(40),
    headCommit: digit.repeat(40),
    source: { kind: 'git-ref' as const, ref: 'main', repository: 'demo/app' },
  });
  assert.notEqual(review('a', {}), review('b', { source: pr(8) }));
  assert.notEqual(review('a', range('1')), review('b', range('2')));
  assert.equal(review('a', { headCommit: '1' }), review('b', { headCommit: '2' }), 'one PR');
});

test('live trials add up across datasets, each counted once', () => {
  const runs = [
    trial('in-team', 'one', 1, 'team'),
    trial('in-nightly', 'one-again', 1, 'nightly'),
    // Filed under no dataset, so all three datasets find it.
    trial('loose', 'experiment-case-x', 1),
  ];
  const [first, second] = catalog(DATA, runs);
  assert.deepEqual(first.trials?.map((run) => run.id).sort(), ['in-nightly', 'in-team', 'loose']);
  assert.deepEqual(second.trials, []);
  const [counting] = evalCasesCatalog(DATA, () => undefined);
  assert.equal(counting.trials, undefined);
});

test('coverage, dataset, profile and tag narrow the cases', () => {
  const rows = catalog(DATA, [trial('x', 'one', 1, 'dev-set')]);
  const found = (query: string) =>
    filterEvalCatalog(rows, link(query)).map(({ entry }) => entry.caseId);
  assert.deepEqual(found('evalCoverage=with'), ['one']);
  assert.deepEqual(found('evalCoverage=none'), ['two']);
  // Shown and launched as that dataset has it, with the trials of every dataset.
  const [nightly] = filterEvalCatalog(rows, link('evalInDataset=nightly'));
  assert.deepEqual(
    [nightly.datasetId, nightly.entry.caseId, nightly.trials?.length],
    ['nightly', 'one-again', 1],
  );
  assert.deepEqual(found('evalProfile=dev'), ['two']);
  assert.deepEqual(found('evalTag=cart'), ['two']);
  assert.deepEqual(found('evalProject=web'), []);
  // Nothing is ruled out before it is counted.
  assert.ok(matchesEvalCoverage(link('evalCoverage=with'), undefined));
  const order = (sort: 'trials' | 'newest' | 'name') =>
    sortEvalCatalog([...rows].reverse(), sort).map(({ entry }) => entry.caseId);
  assert.deepEqual(
    [order('trials'), order('name')],
    [
      ['one', 'two'],
      ['one', 'two'],
    ],
  );
});

test('a dataset is superseded only by a later version with cases, in its own project', () => {
  const row = (datasetId: string, caseCount = 5, project = 'core', label = datasetId) => ({
    datasetId,
    project,
    label,
    caseCount,
  });
  const found = (...rows: ReturnType<typeof row>[]) => [...supersededEvalDatasets(rows)];
  assert.deepEqual(found(row('review-202612'), row('review-202612-v2')), ['review-202612']);
  assert.deepEqual(found(row('a-v1'), row('a-v3'), row('a-v2')), ['a-v1', 'a-v2']);
  assert.deepEqual(found(row('review'), row('review-v2', 5, 'web')), []);
  assert.deepEqual(found(row('review'), row('review-v2', 0)), []);
  assert.deepEqual(found(row('unseen-v3-mobile'), row('unseen-mobile')), []);
  // Generated ids say nothing, so the names tell.
  assert.deepEqual(found(row('d1', 5, 'core', 'Cart'), row('d2', 5, 'core', 'Cart v2')), ['d1']);
});

test('the shown record of a case comes from the version that is not replaced', () => {
  const objectiveHash = 'same';
  const [row] = catalog([
    dataset('review', [
      stored('old', pr(3), { objectiveHash, updatedAt: '2026-12-31T00:00:00.000Z' }),
    ]),
    dataset('review-v2', [stored('new', pr(3), { objectiveHash })]),
  ]);
  assert.deepEqual([row.datasetId, row.entry.caseId], ['review-v2', 'new']);
});

test('a link holds the cases list, its filters and the hidden datasets', () => {
  const view = link();
  view.update((v) => {
    v.set(EVAL_DATASET_VIEW.list, 'cases');
    v.set(EVAL_DATASET_VIEW.caseSort, 'name');
    v.set(EVAL_DATASET_VIEW.hide, 'stale');
    v.set(EVAL_FILTER_VIEW.coverage, 'none');
    v.set(EVAL_FILTER_VIEW.dataset, 'team');
  });
  assert.ok(validViewRoute(`#evals?${view.snapshot()}`));
  const again = link(view.snapshot());
  assert.deepEqual(
    [again.get(EVAL_DATASET_VIEW.list), again.get(EVAL_FILTER_VIEW.coverage)],
    ['cases', 'none'],
  );
  view.set(EVAL_DATASET_VIEW.list, 'datasets');
  assert.doesNotMatch(view.snapshot(), /evalList/);
});
