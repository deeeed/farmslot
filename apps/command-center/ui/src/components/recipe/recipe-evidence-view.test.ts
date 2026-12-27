import assert from 'node:assert/strict';
import test from 'node:test';

import type { RecipeRunArtifactGroup } from '@farmslot/protocol';

import { gatewayResourceUrl } from '../../utils/gateway-origin.js';

import {
  includedRecipeLabel,
  includedRecipes,
  ownRecipeFiles,
  recipeArtifactUrl,
  recipeJsonFallbackWarning,
  recipeRunHelpText,
  recipeRunKindLabel,
  recipeRunSourceDetail,
  recipeRunStatusLabel,
  recipeViewerFiles,
  selectedIncludedRecipe,
  shownRecipeArtifact,
} from './recipe-evidence-view.js';

function recipeRun(
  overrides: Partial<RecipeRunArtifactGroup> & Pick<RecipeRunArtifactGroup, 'id' | 'groupKind'>,
): RecipeRunArtifactGroup {
  return {
    id: overrides.id,
    label: overrides.label ?? overrides.id,
    groupKind: overrides.groupKind,
    promoted: overrides.promoted ?? false,
    status: overrides.status ?? 'unknown',
    source: overrides.source ?? 'decision',
    recipeRunId: overrides.recipeRunId ?? null,
    artifactRoot: overrides.artifactRoot ?? null,
    artifactManifest: overrides.artifactManifest ?? null,
    usedTypedArtifactManifest: overrides.usedTypedArtifactManifest,
    recipeJson: overrides.recipeJson ?? null,
    recipeQualityArtifact: overrides.recipeQualityArtifact ?? null,
    qualityReport: overrides.qualityReport ?? null,
    workerLearnings: overrides.workerLearnings ?? null,
    isStale: overrides.isStale ?? false,
    selectionReason: overrides.selectionReason ?? 'decision-derived',
  };
}

const bundle = recipeRun({
  id: 'bundle',
  label: 'Bundle',
  groupKind: 'current-artifacts',
});
const promoted = recipeRun({
  id: 'valid-1',
  label: 'Latest valid',
  groupKind: 'latest-valid',
  promoted: true,
  status: 'pass',
});
const live = recipeRun({
  id: 'attempt-1',
  label: 'Attempt',
  groupKind: 'live-run',
  status: 'fail',
});

test('recipe attempts are labelled by kind and status', () => {
  assert.equal(recipeRunKindLabel(promoted), 'Promoted');
  assert.equal(recipeRunKindLabel(live), 'Attempted');
  assert.equal(recipeRunStatusLabel(promoted), 'Valid');
  assert.equal(recipeRunStatusLabel(live), 'Failed');
  assert.equal(recipeRunHelpText(live).startsWith('Attempted run'), true);
});

test('included recipes are the resolved ones, named by their label', () => {
  const included = `artifacts/resolved-recipes/${'a'.repeat(64)}.recipe.json`;
  const host = {
    artifactManifest: [
      { path: included, purpose: 'recipe', label: 'demo.login' },
      { path: 'artifacts/evidence/after.png', purpose: 'screenshot' },
    ],
  };
  assert.deepEqual(
    includedRecipes(host).map((artifact) => artifact.path),
    [included],
  );
  assert.equal(selectedIncludedRecipe(host, included)?.path, included);
  assert.equal(selectedIncludedRecipe(host, 'artifacts/other.recipe.json'), null);
  assert.equal(includedRecipeLabel(host, included), 'demo.login');
  assert.equal(includedRecipeLabel(host, ''), 'Main recipe');
});

test('the preview shows the named file, and never another one in its place', () => {
  const [shot, hidden] = [
    { path: 'a.png', purpose: 'screenshot' },
    { path: 'log.txt', purpose: 'log' },
  ];
  const evidence = [shot!];
  const manifest = [shot!, hidden!];
  const shown = (requested: string) => shownRecipeArtifact({ requested, evidence, manifest });
  assert.deepEqual(shown(''), { artifact: shot, missing: false });
  assert.deepEqual(shown('log.txt'), { artifact: hidden, missing: false });
  assert.deepEqual(shown('gone.png'), { artifact: null, missing: true });
});

test('the viewer steps through what can be viewed, and keeps the previewed file', () => {
  const evidence = [
    { path: 'before-home.png', purpose: 'screenshot' },
    { path: 'after-home.png', purpose: 'screenshot' },
    { path: 'data.json', purpose: 'state' },
  ];
  const files = (selected: { path: string; purpose: string }) => {
    const { items, index } = recipeViewerFiles({
      evidence,
      selected,
      artifactUrl: ({ path }) => path,
    });
    return [items.map((item) => item.path), index];
  };
  assert.deepEqual(files(evidence[1]!), [['before-home.png', 'after-home.png'], 1]);
  assert.deepEqual(files(evidence[2]!), [['before-home.png', 'after-home.png'], -1]);
  const leftOut = { path: 'extra.png', purpose: 'screenshot' };
  assert.deepEqual(files(leftOut), [['extra.png', 'before-home.png', 'after-home.png'], 0]);
});

test('a recipe package says whether it is the local copy', () => {
  assert.equal(
    recipeRunSourceDetail(
      { ...bundle, artifactRoot: '/repo/task/artifacts' },
      '/repo/task/task.md',
    ),
    'Source: local cache',
  );
  assert.equal(
    recipeRunSourceDetail(
      { ...bundle, artifactRoot: '/tmp/farmslot/artifacts' },
      '/repo/task/task.md',
    ),
    'Source: worker bundle',
  );
});

test("a fallback recipe is announced, and a file's address names its attempt", () => {
  assert.equal(
    recipeJsonFallbackWarning({
      selectedRun: promoted,
      recipeHostRecipeJson: null,
      packageRunRecipeJson: '{}',
    })?.startsWith('Selected recipe run'),
    true,
  );
  assert.equal(
    recipeJsonFallbackWarning({
      selectedRun: bundle,
      recipeHostRecipeJson: null,
      packageRunRecipeJson: '{}',
    }),
    null,
  );
  assert.equal(
    recipeArtifactUrl({
      runId: 'run-1',
      artifactPath: 'artifacts/after.png',
      artifactManifest: [
        {
          path: 'artifacts/after.png',
          purpose: 'screenshot',
          sha256: 'abcdef1234567890',
          sizeBytes: 42,
        },
      ],
      selectedRun: promoted,
    }),
    gatewayResourceUrl(
      '/api/run-artifact?runId=run-1&path=artifacts%2Fafter.png&recipeRunId=valid-1&v=abcdef123456&vsize=42',
    ),
  );
});

test('a file of the package’s own folder is asked for by that folder', () => {
  const url = recipeArtifactUrl({
    runId: 'run-1',
    artifactPath: 'artifacts/after.png',
    selectedRun: { ...bundle, id: 'current-artifacts' },
  });
  assert.match(url, /recipeRunId=current-artifacts/);
});

test('the package shows its own files, not those of the attempts inside its folder', () => {
  const files = ['artifacts/recipe.json', 'artifacts/recipe-runs/first/check.png'].map((path) => ({
    path,
    purpose: 'evidence',
  }));
  const shown = (attempt: RecipeRunArtifactGroup) =>
    ownRecipeFiles(attempt, files).map(({ path }) => path);
  assert.deepEqual(shown(recipeRun({ id: 'package', groupKind: 'current-artifacts' })), [
    'artifacts/recipe.json',
  ]);
  assert.equal(shown(recipeRun({ id: 'attempt', groupKind: 'latest-valid' })).length, 2);
});

test('a file the run no longer has is named but never previewed by default or put in the viewer', () => {
  const gone = { path: 'gone.png', purpose: 'screenshot', availability: 'pruned' as const };
  const kept = { path: 'kept.png', purpose: 'screenshot', availability: 'available' as const };
  const evidence = [gone, kept];
  const shown = (requested: string) =>
    shownRecipeArtifact({ requested, evidence, manifest: evidence }).artifact?.path;
  assert.equal(shown(''), 'kept.png');
  assert.equal(shown('gone.png'), 'gone.png');
  const viewer = recipeViewerFiles({ evidence, selected: gone, artifactUrl: ({ path }) => path });
  assert.deepEqual(
    viewer.items.map((item) => item.path),
    ['kept.png'],
  );
  assert.equal(viewer.index, -1);
});
