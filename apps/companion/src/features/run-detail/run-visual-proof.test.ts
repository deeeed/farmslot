import assert from 'node:assert/strict';
import test from 'node:test';

import type { RecipeRunArtifactGroup } from '@farmslot/protocol';

import { selectCompanionVisualEvidence, visualUrl } from './run-visual-proof';

const group = (extra: Partial<RecipeRunArtifactGroup>): RecipeRunArtifactGroup => ({
  id: 'attempt-1',
  label: 'Attempt',
  groupKind: 'live-run',
  promoted: false,
  status: 'pass',
  source: 'recipe-run-artifacts',
  selectionReason: 'latest-run',
  isStale: false,
  recipeRunId: 'attempt-1',
  artifactRoot: '/farm/T-1/artifacts/recipe-runs/attempt-1',
  artifactManifest: [{ path: 'artifacts/shot.png', purpose: 'image' }],
  recipeJson: null,
  recipeQualityArtifact: null,
  qualityReport: null,
  workerLearnings: null,
  ...extra,
});

const urls = (input: Partial<Parameters<typeof selectCompanionVisualEvidence>[0]>) =>
  selectCompanionVisualEvidence({ runArtifacts: [], recipeRuns: [], ...input }).visuals.map(
    (visual) => new URL(visualUrl('ws://farm.test/ws', 'run-1', visual)).searchParams.toString(),
  );

test('an attempt’s capture is read from its attempt and its own bundle', () => {
  const bundleDigest = `sha256:${'a'.repeat(64)}`;
  const [url] = urls({
    recipeRuns: [
      group({
        artifactBundle: {
          storeId: 'store',
          taskKey: 'T-1',
          manifestDigest: 'digest',
          bundleDigest,
        },
      }),
    ],
  });
  const params = new URLSearchParams(url);
  assert.equal(params.get('path'), 'artifacts/shot.png');
  assert.equal(params.get('recipeRunId'), 'attempt-1');
  assert.equal(params.get('bundleDigest'), bundleDigest);
});

test('the run’s own entry for a file is the one that opens', () => {
  const path = 'artifacts/recipe-runs/attempt-1/shot.png';
  const [url, ...rest] = urls({
    runArtifacts: [{ path, purpose: 'image' }],
    recipeRuns: [group({})],
  });
  assert.deepEqual(rest, []);
  assert.equal(new URLSearchParams(url).get('path'), path);
  assert.equal(new URLSearchParams(url).get('recipeRunId'), null);
});

test('a capture of the task’s own folder says so, so an attempt’s same-named file is not opened', () => {
  const [attempt, own] = urls({
    runArtifacts: [{ path: 'artifacts/shot.png', purpose: 'image' }],
    recipeRuns: [
      group({
        id: 'current-artifacts',
        groupKind: 'current-artifacts',
        artifactRoot: '/farm/T-1/artifacts',
      }),
      group({ promoted: true }),
    ],
  });
  assert.equal(new URLSearchParams(own).get('recipeRunId'), 'current-artifacts');
  assert.equal(new URLSearchParams(attempt).get('recipeRunId'), 'attempt-1');
});
