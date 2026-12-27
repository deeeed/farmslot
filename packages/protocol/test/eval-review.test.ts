import assert from 'node:assert/strict';
import test from 'node:test';

import {
  EVAL_TASK_PROFILES,
  evalArmAxes,
  evalCaseReviewRetries,
  evalCellQueueParams,
  type EvalDatasetCase,
  evalDatasetLaunchCase,
  evalExperimentCreateParams,
  type EvalExperimentCreateResult,
  evalLaunchCaseProblem,
  evalNoRecipesProblem,
  evalRecipeLibrariesProblem,
  evalReviewOutputText,
  evalReviewRangeProblem,
  evalTaskProfileFlow,
  isEvalDatasetCaseFields,
  isEvalReviewInput,
  isEvalReviewOutputSummary,
  isEvalTaskProfile,
} from '../src/index.js';

const baseCommit = 'a'.repeat(40);
const headCommit = 'b'.repeat(40);
const stored: EvalDatasetCase = {
  version: 1,
  kind: 'eval-case',
  caseId: 'cart-review',
  project: 'shop',
  taskProfile: 'review',
  baseCommit,
  headCommit,
  objectiveHash: 'digest',
  problemStatement: 'Review the cart change.',
  source: { kind: 'git-ref', ref: 'main', repository: 'acme/shop' },
  createdAt: '2026-01-01',
  updatedAt: '2026-01-01',
  candidateStrategies: [],
};

test('a review range needs two distinct full commit ids', () => {
  assert.equal(evalReviewRangeProblem({ baseCommit, headCommit }), null);
  assert.match(evalReviewRangeProblem({ headCommit }) ?? '', /needs baseCommit/);
  assert.match(evalReviewRangeProblem({ baseCommit }) ?? '', /needs headCommit/);
  assert.match(evalReviewRangeProblem({ baseCommit: 'main', headCommit }) ?? '', /baseCommit/);
  assert.match(evalReviewRangeProblem({ baseCommit, headCommit: 'abc123' }) ?? '', /headCommit/);
  assert.match(
    evalReviewRangeProblem({ baseCommit, headCommit: baseCommit.toUpperCase() }) ?? '',
    /differs/,
  );
});

test('a stored case carries a range exactly when its profile is review', () => {
  assert.ok(isEvalTaskProfile('review'));
  assert.ok(EVAL_TASK_PROFILES.includes('review'));
  assert.equal(evalTaskProfileFlow('review'), 'dev');
  assert.ok(isEvalDatasetCaseFields(stored));
  for (const missing of ['baseCommit', 'headCommit'] as const)
    assert.equal(isEvalDatasetCaseFields({ ...stored, [missing]: undefined }), false, missing);
  assert.equal(isEvalDatasetCaseFields({ ...stored, taskProfile: 'dev' }), false);
});

test('a review case launches with its range, and says what it lacks', () => {
  const launch = evalDatasetLaunchCase(stored);
  assert.ok(launch);
  assert.equal(evalLaunchCaseProblem(launch), null, 'its range pins a git ref without commits');
  assert.deepEqual(evalExperimentCreateParams(launch, 'reviews'), {
    project: 'shop',
    taskProfile: 'review',
    source: { kind: 'git-ref', ref: 'main', repository: 'acme/shop' },
    objective: 'Review the cart change.',
    objectiveHash: 'digest',
    datasetId: 'reviews',
    datasetItemId: 'cart-review',
    baseCommit,
    headCommit,
  });
  const problem = (patch: object) => evalLaunchCaseProblem({ ...launch, ...patch }) ?? '';
  assert.match(problem({ baseCommit: undefined }), /baseCommit/);
  assert.match(problem({ headCommit: undefined }), /headCommit/);
  assert.match(problem({ source: { kind: 'git-ref', ref: 'main' } }), /owner\/repo/);
  assert.match(problem({ source: { kind: 'prior-run', runId: 'r' } }), /merged PR or a pinned/);
  assert.match(problem({ objective: ' ' }), /problem text/);
  const dev = evalExperimentCreateParams({ ...launch, taskProfile: 'dev' }, 'reviews');
  assert.equal('baseCommit' in dev, false, 'another profile never sends a range');
});

test('review arms need no recipe libraries, and named ones are refused', () => {
  assert.equal(evalNoRecipesProblem([stored]), null);
  assert.equal(evalRecipeLibrariesProblem([stored], undefined), null);
  assert.equal(evalRecipeLibrariesProblem([stored], []), null);
  assert.match(evalRecipeLibrariesProblem([stored], ['core']) ?? '', /runs no recipe/);
  assert.equal(evalRecipeLibrariesProblem([{ taskProfile: 'dev' }], ['core']), null);
  assert.equal(evalCaseReviewRetries('review', 2), undefined);
  const axes = evalArmAxes({ taskProfile: 'review', runner: 'codex', model: 'm' });
  assert.equal(axes.harness, undefined);
  assert.deepEqual(axes.prompt, { name: 'review' });

  const experiment = {
    experimentId: 'e',
    experimentKey: 'k'.repeat(20),
    familyId: 'f',
    experimentManifestPath: '/m.json',
    referencePackage: {},
  } as EvalExperimentCreateResult;
  const cell = evalCellQueueParams({
    entry: { project: 'shop', label: 'Cart', taskProfile: 'review' },
    caseSelectionId: 'c',
    arm: { id: 'a', label: 'Arm', variant: 'v', axes, runner: 'codex', model: 'm' },
    experiment,
    datasetId: 'reviews',
    capGroupId: 'g',
    cellId: 'c:a',
    trialId: 't',
    reviewMaxRetries: 2,
  });
  assert.equal(cell.flowType, 'dev');
  assert.equal('reviewMaxRetries' in cell.evalCell.trialStartParams, false);
  assert.equal('recipeLibraries' in cell.evalCell.trialStartParams, false);
});

test('frozen review records are validated and counted for the scorecard', () => {
  const source = {
    baseSha: baseCommit,
    headSha: headCommit,
    treeSha: 'c'.repeat(40),
    diffSha256: 'd'.repeat(64),
  };
  assert.ok(isEvalReviewInput({ version: 1, source }));
  assert.equal(isEvalReviewInput({ version: 1, source: { ...source, headSha: 'main' } }), false);
  const output = {
    sha256: 'e'.repeat(64),
    findings: 3,
    severities: { critical: 1, minor: 2 },
  };
  assert.ok(isEvalReviewOutputSummary(output));
  assert.equal(isEvalReviewOutputSummary({ ...output, findings: -1 }), false);
  assert.equal(evalReviewOutputText(output), '3 findings · 1 critical, 2 minor');
  assert.equal(evalReviewOutputText({ ...output, findings: 0, severities: {} }), '0 findings');
});
