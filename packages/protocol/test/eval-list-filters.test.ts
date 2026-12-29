import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  clearEvalFilterGroups,
  createViewStateContext,
  EVAL_BENCH_FILTERS,
  EVAL_FILTER_VIEW,
  evalActiveFilterCount,
  evalBenchArchiveNotice,
  type EvalBenchTrial,
  evalCaseFilterGroups,
  type EvalDatasetCase,
  evalDatasetFilterGroups,
  type EvalDatasetSummary,
  evalLiveFilterGroups,
  evalLiveReviewView,
  evalLiveRollupKey,
  evalLiveRollups,
  evalLiveRollupView,
  type EvalLiveRun,
  evalRunModel,
  evalScorecardFilterGroups,
  filterEvalBenchTrials,
  filterEvalCases,
  filterEvalDatasets,
  filterEvalRuns,
  filterEvalScorecardRuns,
  isEvalDatasetCaseFields,
  isEvalDatasetManifest,
  openEvalsTab,
} from '../src/index.js';
import { validViewRoute } from '../src/surfaces/view-links.js';

function link(query = '') {
  let params = new URLSearchParams(query);
  return createViewStateContext({
    read: () => params,
    write: (next) => {
      params = next;
    },
    subscribe: () => () => undefined,
  });
}

interface TrialOptions extends Partial<Omit<EvalLiveRun, 'metrics' | 'slotId'>> {
  libraries?: string[];
  noRecipes?: true;
  model?: string;
  actualModel?: string;
  cost?: number;
  rounds?: { max: number; used: number; state: 'waiting' | 'running' | 'pass' | 'issues' };
}

function trial(id: string, options: TrialOptions = {}): EvalLiveRun {
  const {
    libraries = [],
    noRecipes,
    model = 'local/m1',
    actualModel,
    cost,
    rounds,
    ...run
  } = options;
  return {
    id,
    project: 'mobile',
    familyId: `family-${id}`,
    ticketOrPr: 'EVAL-0123456789AB',
    slotId: null,
    flowType: 'fix-bug',
    status: 'done',
    createdAt: '2026-01-01T00:00:00.000Z',
    metrics: {
      nudgeCount: 0,
      runner: 'pi',
      model,
      ...(actualModel ? { actualModel } : {}),
      ...(cost == null ? {} : { costEstimate: cost }),
    },
    engineState: {
      evalExperiment: {
        display: {
          caseId: 'case-1',
          caseLabel: 'example/shop#41687',
          sourceKind: 'merged-pr',
          sourceRepo: 'example/shop',
          sourceTitle: 'fix: empty chart overlay',
          jiraKey: 'TAT-5028',
          trialLabel: `${id}-label`,
          armLibraries: libraries,
          ...(noRecipes ? { noRecipes } : {}),
          blind: true,
          taskSummary: 'Make the chart reflect the setting.',
        },
        ...(rounds ? { fixRounds: rounds } : {}),
      },
    },
    ...run,
  };
}

const held: EvalLiveRun = {
  ...trial('held'),
  completionPolicy: 'hold-for-promotion',
  engineState: undefined,
};
const ids = (runs: readonly EvalLiveRun[]) => runs.map((run) => run.id);

test('live search needs every word and reads title, PR, ticket, repo, label, model, runner and arm', () => {
  const runs = [
    trial('one', { noRecipes: true }),
    trial('two', { libraries: ['core', 'perps'], model: 'gpt-5.5' }),
  ];
  for (const text of ['chart overlay', '41687', 'tat-5028', 'example/shop', 'pi'])
    assert.deepEqual(ids(filterEvalRuns(runs, link(`q=${text}`))), ['one', 'two'], text);
  assert.deepEqual(ids(filterEvalRuns(runs, link('q=one-label'))), ['one']);
  assert.deepEqual(ids(filterEvalRuns(runs, link('q=no recipes'))), ['one']);
  assert.deepEqual(ids(filterEvalRuns(runs, link('q=PERPS gpt-5.5'))), ['two']);
  assert.deepEqual(ids(filterEvalRuns(runs, link('q=perps m1'))), []);
  assert.deepEqual(ids(filterEvalRuns(runs, link('q=%20%20'))), ['one', 'two']);
});

test('status and recipe filters: cancelled is failed, a domain default has recipes, a held run has no arm', () => {
  const runs = [
    trial('active', { status: 'monitoring', noRecipes: true }),
    trial('done'),
    trial('failed', { status: 'failed', libraries: ['core'] }),
    trial('cancelled', { status: 'cancelled', noRecipes: true }),
    held,
  ];
  assert.deepEqual(ids(filterEvalRuns(runs, link('evalStatus=active'))), ['active']);
  assert.deepEqual(ids(filterEvalRuns(runs, link('evalStatus=done'))), ['done', 'held']);
  assert.deepEqual(ids(filterEvalRuns(runs, link('evalStatus=failed'))), ['failed', 'cancelled']);
  assert.deepEqual(ids(filterEvalRuns(runs, link('evalArm=none'))), ['active', 'cancelled']);
  assert.deepEqual(ids(filterEvalRuns(runs, link('evalArm=with'))), ['done', 'failed']);
  assert.equal(filterEvalRuns(runs, link('evalStatus=bogus')).length, runs.length);
});

test('project and model choices show only when they can narrow, or are already set', () => {
  const labels = (runs: EvalLiveRun[], query = '') =>
    evalLiveFilterGroups(runs, link(query)).map((group) => group.label);
  assert.deepEqual(labels([trial('one')]), ['Status', 'Recipes']);
  assert.deepEqual(labels([trial('one')], 'evalProject=gone'), ['Status', 'Recipes', 'Project']);
  assert.deepEqual(labels([trial('one'), trial('two', { project: 'web', model: 'm2' })]), [
    'Status',
    'Recipes',
    'Project',
    'Model',
  ]);
});

test('a trial keeps one model name before and after its session reports it', () => {
  assert.equal(evalRunModel(trial('a')), 'local/m1');
  assert.equal(evalRunModel(trial('a', { actualModel: 'm1' })), 'local/m1');
  assert.equal(evalRunModel(trial('a', { actualModel: 'other' })), 'other');
});

test('a review trial is filed under review, though it runs in the dev flow', () => {
  const run = trial('r', { flowType: 'dev' });
  const display = run.engineState?.evalExperiment?.display;
  assert.ok(display);
  display.reviewRange = { baseCommit: 'a'.repeat(40), headCommit: 'b'.repeat(40) };
  assert.equal(evalLiveRollups([run])[0].profile, 'review');
  assert.equal(filterEvalScorecardRuns([run], link('problem=dev')).length, 0);
});

test('two harness profiles of one runner and model stay apart', () => {
  const runs = [
    trial('stock', { requestedHarnessProfile: 'pi-stock' }),
    trial('farmslot', { requestedHarnessProfile: 'pi-farmslot-v1' }),
  ];
  assert.deepEqual(ids(filterEvalScorecardRuns(runs, link('harness=pi-farmslot-v1'))), [
    'farmslot',
  ]);
  assert.deepEqual(ids(filterEvalScorecardRuns(runs, link('harness=pi-stock'))), ['stock']);
  assert.deepEqual(
    evalLiveRollups(runs).map((row) => evalLiveRollupView(row).title),
    ['pi-farmslot-v1 × local/m1', 'pi-stock × local/m1'],
  );
});

test('live rollups group by profile, arm and model and never price an unmetered trial', () => {
  const rows = evalLiveRollups([
    trial('a', {
      noRecipes: true,
      actualModel: 'm1',
      cost: 0.5,
      rounds: { max: 2, used: 1, state: 'pass' },
    }),
    trial('b', {
      noRecipes: true,
      status: 'monitoring',
      rounds: { max: 2, used: 0, state: 'waiting' },
    }),
    trial('c', { noRecipes: true, status: 'failed', rounds: { max: 2, used: 2, state: 'issues' } }),
    trial('d', { libraries: ['perps', 'core'] }),
    trial('e', { libraries: ['core'] }),
    trial('f', { flowType: 'qa' }),
    trial('archived', { archivedAt: '2026-01-02T00:00:00.000Z' }),
    held,
  ]);
  assert.deepEqual(
    rows.map((row) => [row.profile, row.armMode, row.trials, row.active, row.done, row.failed]),
    [
      ['fix-bug', 'none', 3, 1, 1, 1],
      ['fix-bug', 'with', 2, 0, 2, 0],
      ['proof', 'with', 1, 0, 1, 0],
    ],
  );
  const [baseline, recipes] = rows.map(evalLiveRollupView);
  assert.equal(baseline.title, 'pi × local/m1');
  assert.equal(baseline.review, '1/2 passed review (50%) · 3 fix rounds');
  assert.equal(baseline.cost, 'Est. $0.50 · 1/3 priced');
  assert.equal(recipes.arm, 'With recipes: core, perps');
  assert.equal(recipes.review, 'No review verdict yet');
  assert.equal(recipes.cost, 'Unmetered');
});

test('a scorecard names its own trials, by a key that outlives new ones', () => {
  const runs = [
    trial('a', { noRecipes: true }),
    trial('b', { libraries: ['core'] }),
    trial('c', { noRecipes: true, status: 'monitoring' }),
  ];
  const rows = evalLiveRollups([...runs, held]);
  assert.deepEqual(
    rows.map((row) => row.runIds),
    [['a', 'c'], ['b']],
  );
  for (const row of rows)
    for (const run of runs)
      assert.equal(evalLiveRollupKey(run) === row.key, row.runIds.includes(run.id));
  assert.equal(evalLiveRollups([runs[2]])[0].key, rows[0].key);
});

test('the review of a scorecard keeps trials without a verdict out of its pass rate', () => {
  const row = { trials: 84, active: 0, reviewed: 8, passed: 8, fixRounds: 12 };
  assert.deepEqual(evalLiveReviewView(row), {
    verdict: '8/8 passed (100%) · 12 fix rounds',
    unreviewed: '76 unreviewed',
  });
  assert.deepEqual(evalLiveReviewView({ ...row, trials: 8, passed: 6, fixRounds: 1 }), {
    verdict: '6/8 passed (75%) · 1 fix round',
    unreviewed: '',
  });
  const none = { ...row, reviewed: 0, passed: 0, fixRounds: 0 };
  assert.equal(evalLiveReviewView(none).verdict, 'Unreviewed');
  assert.equal(evalLiveReviewView({ ...none, active: 1 }).verdict, 'No review verdict yet');
});

const bench = (
  item: string,
  problemType: string,
  area: string,
  modelId: string,
): EvalBenchTrial => ({
  item,
  dataset: 'bench',
  sourceSha256: 'digest',
  runId: `run-${item}`,
  problemType,
  area,
  sizeClass: 'small',
  model: modelId,
  modelId,
  waveId: 'w1',
  route: 'hosted',
  effort: 'high',
  runner: 'codex',
  reference: { repo: 'example/shop', pr: 7, base: '', head: '' },
  verdict: 'MATCHES-REF',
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

test('scorecard filters narrow live trials and archive records together', () => {
  const runs = [trial('one', { noRecipes: true }), trial('two', { flowType: 'dev' })];
  const records = [bench('A', 'dev', 'Core', 'gpt-5.5'), bench('B', 'fix-bug', 'Swaps', 'gpt-5.5')];
  const dev = link('problem=dev');
  assert.deepEqual(ids(filterEvalScorecardRuns(runs, dev)), ['two']);
  assert.deepEqual(
    filterEvalBenchTrials(records, dev).map((row) => row.item),
    ['A'],
  );
  // A live trial records no area, so the archive filter leaves it alone.
  assert.equal(filterEvalScorecardRuns(runs, link('area=Core')).length, 2);
  assert.equal(filterEvalBenchTrials(records, link('area=Core')).length, 1);
  assert.equal(filterEvalBenchTrials(records, link('q=example/shop%237 swaps')).length, 1);
  assert.deepEqual(ids(filterEvalScorecardRuns(runs, link('evalArm=none'))), ['one']);
  const groups = evalScorecardFilterGroups(runs, [], link());
  assert.deepEqual(
    groups.map((group) => group.label),
    ['Recipes (live)', 'Problem type'],
  );
});

test('datasets filter by project, and cases by profile and split', () => {
  const dataset = (datasetId: string, project: string) => ({
    version: 1 as const,
    kind: 'eval-dataset' as const,
    datasetId,
    label: `Set ${datasetId}`,
    project,
    createdAt: '',
    updatedAt: '',
    caseCount: 1,
  });
  const datasets = [dataset('a', 'mobile'), dataset('b', 'web')];
  assert.equal(evalDatasetFilterGroups(datasets, link()).length, 1);
  assert.equal(filterEvalDatasets(datasets, link('evalProject=web'))[0].datasetId, 'b');
  assert.equal(filterEvalDatasets(datasets, link('q=set a'))[0].datasetId, 'a');
  const entry = (
    caseId: string,
    taskProfile: 'dev' | 'review',
    split: string,
  ): EvalDatasetCase => ({
    version: 1,
    kind: 'eval-case',
    caseId,
    project: 'mobile',
    taskProfile,
    objectiveHash: 'h',
    createdAt: '',
    updatedAt: '',
    candidateStrategies: [],
    source: { kind: 'merged-pr', repo: 'example/shop', prNumber: 7 },
    metadata: { split },
  });
  const cases = [entry('x', 'dev', 'dev'), entry('y', 'review', 'holdout')];
  assert.equal(evalCaseFilterGroups(cases, link()).length, 2);
  assert.equal(filterEvalCases(cases, link('evalProfile=review'))[0].caseId, 'y');
  assert.equal(filterEvalCases(cases, link('evalSplit=dev'))[0].caseId, 'x');
  assert.equal(filterEvalCases(cases, link('q=shop%237 holdout')).length, 1);
  // One split still narrows when other cases have none.
  const partly = [entry('x', 'dev', ''), entry('y', 'dev', 'holdout')];
  assert.deepEqual(
    evalCaseFilterGroups(partly, link()).map((group) => group.label),
    ['Split'],
  );
});

test('tags filter and search datasets and cases, and one tag is enough to show the choice', () => {
  const dataset = (datasetId: string, tags?: string[]): EvalDatasetSummary => ({
    version: 1,
    kind: 'eval-dataset',
    datasetId,
    project: 'mobile',
    label: datasetId,
    createdAt: '',
    updatedAt: '',
    caseCount: 0,
    ...(tags ? { tags } : {}),
  });
  const datasets = [dataset('one', ['cart', 'wave-1']), dataset('two', ['cart']), dataset('three')];
  const found = (query: string) =>
    filterEvalDatasets(datasets, link(query)).map(({ datasetId }) => datasetId);
  assert.deepEqual(found('evalTag=cart'), ['one', 'two']);
  assert.deepEqual(found('evalTag=car'), [], 'a tag is matched whole');
  assert.deepEqual(found('q=wave-1'), ['one']);
  assert.deepEqual(found('q=%23cart'), ['one', 'two']);
  assert.deepEqual(evalDatasetFilterGroups(datasets, link()), [
    {
      field: EVAL_FILTER_VIEW.tag,
      label: 'Tag',
      options: [
        { value: 'cart', label: '#cart' },
        { value: 'wave-1', label: '#wave-1' },
      ],
    },
  ]);
  const labels = (rows: EvalDatasetSummary[], query = '') =>
    evalDatasetFilterGroups(rows, link(query)).map((group) => group.label);
  assert.deepEqual(labels([dataset('one', ['cart'])]), ['Tag']);
  assert.deepEqual(labels([dataset('one')]), []);
  assert.deepEqual(labels([dataset('one')], 'evalTag=gone'), ['Tag'], 'a set filter can be undone');

  const entry = (caseId: string, tags?: string[]): EvalDatasetCase => ({
    version: 1,
    kind: 'eval-case',
    caseId,
    project: 'mobile',
    taskProfile: 'dev',
    objectiveHash: 'h',
    createdAt: '',
    updatedAt: '',
    candidateStrategies: [],
    source: { kind: 'merged-pr', repo: 'example/shop', prNumber: 7 },
    ...(tags ? { tags } : {}),
  });
  const cases = [entry('x', ['flaky']), entry('y')];
  assert.deepEqual(
    filterEvalCases(cases, link('evalTag=flaky')).map(({ caseId }) => caseId),
    ['x'],
  );
  assert.equal(filterEvalCases(cases, link('q=flaky')).length, 1);
  assert.deepEqual(
    evalCaseFilterGroups(cases, link()).map((group) => group.label),
    ['Tag'],
  );
});

test('stored tags are a list of text, and records without any stay readable', () => {
  const manifest = {
    version: 1,
    kind: 'eval-dataset',
    datasetId: 'one',
    project: 'mobile',
    label: 'One',
    createdAt: '',
    updatedAt: '',
    items: [],
  };
  const fields = {
    taskProfile: 'dev',
    source: { kind: 'merged-pr', repo: 'example/shop', prNumber: 7 },
  };
  for (const tags of [undefined, [], ['cart']]) {
    assert.equal(isEvalDatasetManifest({ ...manifest, tags }), true);
    assert.equal(isEvalDatasetCaseFields({ ...fields, tags }), true);
  }
  for (const tags of ['cart', [1], null, {}]) {
    assert.equal(isEvalDatasetManifest({ ...manifest, tags }), false);
    assert.equal(isEvalDatasetCaseFields({ ...fields, tags }), false);
  }
});

test('filters live in the link: valid to share, counted, cleared, and dropped with the tab', () => {
  const query =
    'q=a&evalStatus=done&evalArm=none&evalProject=p&evalModel=m&evalProfile=dev&evalSplit=s&evalTag=t';
  assert.equal(validViewRoute(`#evals?${query}`), true);
  const view = link(`${query}&problem=dev&view=results`);
  const groups = evalLiveFilterGroups([], view);
  assert.equal(evalActiveFilterCount(groups, view), 4);
  view.update((values) => clearEvalFilterGroups(groups, values));
  assert.equal(view.get(EVAL_FILTER_VIEW.search), '');
  assert.equal(evalActiveFilterCount(groups, view), 0);
  assert.equal(view.get(EVAL_FILTER_VIEW.profile), 'dev');
  assert.equal(view.get(EVAL_BENCH_FILTERS.problem), 'dev');
  view.update((values) => openEvalsTab(values, 'datasets'));
  assert.equal(view.get(EVAL_FILTER_VIEW.profile), '');
});

test('a missing or unreadable archive is a notice, and a loading one is not', () => {
  assert.equal(evalBenchArchiveNotice({}), null);
  assert.equal(evalBenchArchiveNotice({ data: { configured: true } }), null);
  assert.match(evalBenchArchiveNotice({ data: { configured: false } }) ?? '', /No external/);
  assert.match(
    evalBenchArchiveNotice({
      error: {
        code: 'BENCHMARK_SOURCE_UNREADABLE',
        message: 'Configured benchmark dataset is unavailable',
      },
    }) ?? '',
    /unavailable on this gateway/,
  );
  // Records held from an earlier read do not hide that the archive is gone.
  assert.ok(evalBenchArchiveNotice({ data: { configured: true }, error: { message: 'gone' } }));
  assert.match(evalBenchArchiveNotice({ error: { code: 'X', message: 'boom' } }) ?? '', /boom/);
});
