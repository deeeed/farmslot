import assert from 'node:assert/strict';
import test from 'node:test';

import {
  desiredRecipeRunId,
  firstAvailableRecipeRunId,
  recipeRunIdExists,
  type RecipeRunIdLike,
  replayedRecipeRunId,
  selectedRecipeRun,
} from './recipe-run-selection-model.js';

function run(id: string): RecipeRunIdLike {
  return { id };
}

test('recipe run selection helpers preserve id existence and fallback behavior', () => {
  const recipeRuns = [run('first'), run('second')];

  assert.equal(recipeRunIdExists(recipeRuns, 'second'), true);
  assert.equal(recipeRunIdExists(recipeRuns, 'missing'), false);
  assert.equal(recipeRunIdExists(recipeRuns, ''), false);
  assert.equal(firstAvailableRecipeRunId(recipeRuns), 'first');
  assert.equal(firstAvailableRecipeRunId([]), '');
  assert.equal(selectedRecipeRun(recipeRuns, 'second'), recipeRuns[1]);
  assert.equal(selectedRecipeRun(recipeRuns, 'missing'), recipeRuns[0]);
  assert.equal(selectedRecipeRun([], 'missing'), null);
});

test('desiredRecipeRunId chooses the first existing candidate before defaulting to first run', () => {
  const recipeRuns = [run('first'), run('pending'), run('current')];

  assert.equal(desiredRecipeRunId(recipeRuns, [null, 'missing', 'pending', 'current']), 'pending');
  assert.equal(desiredRecipeRunId(recipeRuns, ['missing', undefined]), 'first');
  assert.equal(desiredRecipeRunId([], ['missing']), '');
});

test('with no usable pick the attempt the latest-valid pointer names wins over the first group', () => {
  const recipeRuns = [
    { id: 'recipe-baseline-run', promoted: false },
    { id: 'recipe-runs/new', promoted: true },
  ];

  assert.equal(firstAvailableRecipeRunId(recipeRuns), 'recipe-runs/new');
  assert.equal(desiredRecipeRunId(recipeRuns, ['', null]), 'recipe-runs/new');
  assert.equal(selectedRecipeRun(recipeRuns, 'missing'), recipeRuns[1]);
  assert.equal(desiredRecipeRunId(recipeRuns, ['recipe-baseline-run']), 'recipe-baseline-run');
});

test('a replay is found by its own run id or by its folder, never by another attempt', () => {
  const recipeRuns = [
    { id: 'current-artifacts', recipeRunId: null, artifactRoot: '/task/artifacts' },
    {
      id: 'artifacts/recipe-runs/recipe-1',
      recipeRunId: null,
      artifactRoot: '/task/artifacts/recipe-runs/recipe-1',
    },
    { id: 'recipe-2', recipeRunId: 'recipe-2', artifactRoot: '/task/artifacts/elsewhere' },
  ];
  assert.equal(replayedRecipeRunId(recipeRuns, 'recipe-1'), 'artifacts/recipe-runs/recipe-1');
  assert.equal(replayedRecipeRunId(recipeRuns, 'recipe-2'), 'recipe-2');
  assert.equal(replayedRecipeRunId(recipeRuns, 'recipe-3'), undefined);
  assert.equal(replayedRecipeRunId(recipeRuns, ''), undefined);
});
