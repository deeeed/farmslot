import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createViewStateContext,
  encodeEvalPlanState,
  EVAL_BENCH_VIEW,
  EVAL_LAUNCH_VIEW,
  EVAL_PLAN_STATE,
  evalArmAxes,
  evalCandidateVariant,
  evalCaseSplit,
  evalCellQueueParams,
  evalCellTrialId,
  type EvalDatasetCase,
  evalDatasetLaunchCase,
  evalExperimentCreateParams,
  evalFixRoundsLabel,
  evalLaunchCaseProblem,
  evalLinkedPlan,
  evalMatrixSummary,
  evalNoRecipesProblem,
  evalRunFixRounds,
  evalRunGroups,
  evalsTab,
  openEvalDatasetLaunch,
  openEvalsResults,
  type RunListRow,
} from '../src/index.js';
import { validViewRoute } from '../src/surfaces/view-links.js';

const stored: EvalDatasetCase = {
  version: 1,
  kind: 'eval-case',
  caseId: 'cart-totals',
  project: 'shop',
  taskProfile: 'fix-bug',
  objectiveHash: 'digest',
  problemStatement: 'Totals are wrong',
  source: { kind: 'merged-pr', repo: 'acme/shop', prNumber: 7 },
  createdAt: '2026-01-01',
  updatedAt: '2026-01-01',
  candidateStrategies: [],
  metadata: { split: 'holdout' },
};

test('a stored case launches from its own source, digest and dataset item', () => {
  const launch = evalDatasetLaunchCase(stored);
  assert.ok(launch);
  assert.equal(evalCaseSplit(stored), 'holdout');
  assert.deepEqual(evalExperimentCreateParams(launch, 'shop-bugs'), {
    project: 'shop',
    taskProfile: 'fix-bug',
    source: { kind: 'merged-pr', ref: 'acme/shop#7' },
    objective: 'Totals are wrong',
    objectiveHash: 'digest',
    datasetId: 'shop-bugs',
    datasetItemId: 'cart-totals',
  });
  assert.equal(
    evalDatasetLaunchCase({ ...stored, source: { kind: 'package', packageId: 'p' } }),
    null,
  );
});

test('a proof case needs criteria and a QA profile, and other profiles never send them', () => {
  const launch = evalDatasetLaunchCase(stored);
  assert.ok(launch);
  assert.equal(evalLaunchCaseProblem(launch), null);
  assert.match(evalLaunchCaseProblem({ ...launch, objective: ' ' }) ?? '', /ticket problem/);
  const proof = { acceptanceCriteria: ['Totals match'], qaProfileId: '' };
  assert.match(evalLaunchCaseProblem({ ...launch, taskProfile: 'proof' }) ?? '', /criterion/);
  assert.match(evalLaunchCaseProblem({ ...launch, taskProfile: 'proof', proof }) ?? '', /QA/);
  assert.equal('qaProfileId' in evalExperimentCreateParams({ ...launch, proof }, 'd'), false);
});

test('a fix budget is its own trial and review axis; zero keeps the first-pass identity', () => {
  const cell = {
    datasetId: 'd',
    cellId: 'c:a',
    arm: { variant: 'codex-m' },
    repeat: false,
    nonce: 1,
  };
  assert.equal(evalCellTrialId({ ...cell, reviewMaxRetries: 0 }), evalCellTrialId(cell));
  assert.notEqual(evalCellTrialId({ ...cell, reviewMaxRetries: 2 }), evalCellTrialId(cell));
  assert.notEqual(
    evalCellTrialId({ ...cell, arm: { variant: 'claude-m' } }),
    evalCellTrialId(cell),
  );
  const libraries = (recipeLibraries: string[]) =>
    evalCellTrialId({ ...cell, arm: { variant: 'codex-m', recipeLibraries } });
  assert.notEqual(libraries(['core']), evalCellTrialId(cell));
  assert.equal(libraries(['core', 'social']), libraries(['social', 'core']));
  assert.notEqual(libraries([]), evalCellTrialId(cell));
  const arm = { taskProfile: 'fix-bug', runner: 'codex', model: 'm' } as const;
  assert.deepEqual(evalArmAxes(arm).review, { name: 'none', version: 'first-pass' });
  assert.deepEqual(evalArmAxes({ ...arm, reviewMaxRetries: 2 }).review, {
    name: 'worker-fix-rounds',
    version: 'max-2',
  });
  assert.equal(evalMatrixSummary(4, 1), '4 cases × 1 arm = 4 trials');
  assert.equal(
    evalCandidateVariant({
      taskProfile: 'fix-bug',
      templateName: 'fix-bug.md',
      templateHash: 'abcdef123456',
      runner: 'codex',
      model: 'gpt-5.5',
    }),
    'fix-bug-codex-gpt-5-5-abcdef12',
  );
});

const run = {
  project: 'demo',
  ticketOrPr: 'EVAL-1',
  flowType: 'dev',
  familyId: 'f',
  completionPolicy: 'hold-for-promotion',
  archivedAt: null,
  status: 'done',
  createdAt: '2026-01-01',
} satisfies Partial<RunListRow>;

test('trials group by experiment and held runs by ticket, live groups first', () => {
  const trial = {
    ...run,
    familyId: 'e',
    completionPolicy: 'artifact-only',
    engineState: { evalExperiment: { experimentId: 'x' } },
  } as const;
  const groups = evalRunGroups([
    run,
    run,
    { ...run, project: 'other' },
    { ...run, ticketOrPr: 'EVAL-2' },
    { ...run, archivedAt: 'yesterday' },
    { ...run, completionPolicy: 'artifact-only' },
    trial,
    { ...trial, ticketOrPr: 'EVAL-9', status: 'running' },
  ]);
  assert.deepEqual(
    groups.map(({ kind, runs, active }) => [kind, runs.length, active]),
    [
      ['trial', 2, 1],
      ['held', 2, 0],
      ['held', 1, 0],
      ['held', 1, 0],
    ],
  );
});

test('fix rounds read from a served count or a full trial record', () => {
  assert.equal(evalRunFixRounds({ engineState: {} }), null);
  const waiting = evalRunFixRounds({ engineState: { evalExperiment: { reviewMaxRetries: 3 } } });
  assert.deepEqual(waiting, { max: 3, used: 0, state: 'waiting' });
  const fixRounds = { max: 3, used: 1, state: 'running' } as const;
  assert.deepEqual(evalRunFixRounds({ engineState: { evalExperiment: { fixRounds } } }), fixRounds);
  assert.equal(evalFixRoundsLabel(fixRounds), 'Fix round 2/3');
});

test('evals links keep old live links working and open a dataset in the launch flow', () => {
  let params = new URLSearchParams('view=datasets&evalMode=live');
  const view = createViewStateContext({
    read: () => params,
    write: (next) => {
      params = next;
    },
    subscribe: () => () => {},
  });
  assert.equal(evalsTab(view), 'results');
  view.update((values) => openEvalsResults(values, 'eval'));
  assert.equal(evalsTab(view), 'results', 'Scorecards on an old live link stays on the results');
  view.set(EVAL_PLAN_STATE, 'an-earlier-plan');
  view.set(EVAL_LAUNCH_VIEW.step, 'launch');
  view.set(EVAL_LAUNCH_VIEW.retries, '5');
  view.update((values) => openEvalDatasetLaunch(values, 'shop-bugs'));
  assert.equal(view.get(EVAL_BENCH_VIEW), 'plan');
  assert.equal(params.toString(), 'evalRetries=5&view=plan&dataset=shop-bugs');
  assert.ok(validViewRoute(`#evals?${params}&evalStep=arms`));
});

test('a pinned ref needs the commits the gateway starts from', () => {
  const problem = (source: object, taskProfile: 'dev' | 'proof' = 'dev') =>
    evalLaunchCaseProblem({
      label: 'Pinned',
      objective: 'Fix it',
      taskProfile,
      source: { kind: 'git-ref', ref: 'main', ...source },
      proof: { acceptanceCriteria: ['It works'], qaProfileId: 'qa' },
    });
  const baseSha = 'a'.repeat(40);
  assert.match(problem({}) ?? '', /full base commit/);
  assert.match(problem({ baseSha: 'abc123' }) ?? '', /full base commit/);
  assert.equal(problem({ baseSha }), null);
  assert.match(problem({ baseSha, headSha: 'abc' }) ?? '', /full head commit/);
  assert.match(problem({ baseSha }, 'proof') ?? '', /full head commit/);
  const headSha = 'b'.repeat(40);
  assert.match(problem({ baseSha, headSha }, 'proof') ?? '', /repository/);
  assert.equal(problem({ baseSha, headSha, repository: 'acme/shop' }, 'proof'), null);
});

test('a linked plan keeps its picks and plain arms, and names what it cannot carry', () => {
  const plain = { id: 'candidate-2', enabled: true, runner: 'codex', model: 'm', label: 'Ünï' };
  const linked = (state: object) => evalLinkedPlan(encodeEvalPlanState(state));
  assert.equal(evalLinkedPlan(''), null);
  assert.deepEqual(linked({ picked: ['a'], candidates: [plain, { ...plain, enabled: false }] }), {
    picked: ['a'],
    arms: [{ id: 'candidate-2', runner: 'codex', model: 'm', label: 'Ünï' }],
    unsupported: [],
  });
  assert.deepEqual(
    linked({
      selected: [{}],
      candidates: [{ ...plain, recipeLibraries: 'core', repeat: true, harnessRef: 'current' }],
    })?.unsupported,
    ['cases outside the dataset', 'recipe libraries', 'a repeated arm'],
  );
  // With every arm off nothing was planned to run, so no other arm may take their place.
  assert.deepEqual(linked({ candidates: [{ ...plain, enabled: false }] })?.unsupported, [
    'only arms that are turned off',
  ]);
  assert.deepEqual(linked({ candidates: [{ ...plain, promptName: 'dev' }] })?.unsupported, [
    'a prompt',
  ]);
  const baseline = linked({
    candidates: [{ ...plain, noRecipes: true, recipeLibraries: 'core', harnessRef: 'v2' }],
  });
  assert.deepEqual([baseline?.arms[0].noRecipes, baseline?.unsupported], [true, []]);
  assert.equal(evalLinkedPlan('not base64!')?.unsupported.length, 1);
});

test('a no-recipe arm is sent as [] in the capsule, and proof cases rule it out', () => {
  const entry = { project: 'shop', label: 'Cart', taskProfile: 'fix-bug' as const };
  const sent = (recipeLibraries?: string[]) =>
    evalCellQueueParams({
      entry,
      caseSelectionId: 'c',
      arm: { id: 'a', label: 'A', variant: 'v', axes: {}, recipeLibraries },
      // Only these fields of the created experiment are read.
      experiment: {
        experimentId: 'e',
        experimentKey: 'key',
        familyId: 'f',
        experimentManifestPath: '/m.json',
        referencePackage: {},
      } as Parameters<typeof evalCellQueueParams>[0]['experiment'],
      datasetId: 'd',
      capGroupId: 'g',
      cellId: 'c:a',
      trialId: 't',
      reviewMaxRetries: 0,
    }).evalCell.trialStartParams;
  assert.deepEqual([sent([]).recipeLibraries, sent([]).isolation], [[], 'capsule']);
  assert.deepEqual(
    [sent(['core']).recipeLibraries, sent(['core']).isolation],
    [['core'], undefined],
  );
  assert.equal('recipeLibraries' in sent(), false);
  assert.equal(evalNoRecipesProblem([entry]), null);
  assert.match(
    evalNoRecipesProblem([entry, { taskProfile: 'proof' }]) ?? '',
    /only output of a proof/,
  );
});
