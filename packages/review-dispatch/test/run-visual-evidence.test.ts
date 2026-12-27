import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  ArtifactRef,
  RecipeRunArtifactGroup,
  RunArtifactManifestEntry,
} from '@farmslot/protocol';

import {
  previewRunVisuals,
  runVisualCountLabel,
  runVisualEmptyLabel,
  runVisualKind,
  selectRunVisualEvidence,
} from '../src/index.js';

const TASK = '/farm/tasks/T-1';

function group(
  id: string,
  root: string,
  paths: string[],
  extra: Partial<RecipeRunArtifactGroup> = {},
): RecipeRunArtifactGroup {
  return {
    id,
    label: id,
    groupKind: 'live-run',
    promoted: false,
    status: 'pass',
    source: 'recipe-run-artifacts',
    selectionReason: 'latest-run',
    isStale: false,
    recipeRunId: id,
    artifactRoot: `${TASK}/${root}`,
    recipeJson: null,
    recipeQualityArtifact: null,
    qualityReport: null,
    workerLearnings: null,
    artifactManifest: paths.map((path): ArtifactRef => ({ path, purpose: 'other' })),
    ...extra,
  };
}

/** Over 140 documents, all sorting before the captures under artifacts/recipe-runs. */
const documents: RunArtifactManifestEntry[] = [
  'ac-matrix.md',
  'acceptance-status.json',
  'approach.md',
  ...Array.from({ length: 140 }, (_, i) => `audit-${String(i).padStart(3, '0')}.json`),
].map((name) => ({ path: `artifacts/${name}`, purpose: 'other' }));

const captures: RunArtifactManifestEntry[] = [
  'artifacts/recipe-runs/r1/old.png',
  'artifacts/recipe-runs/r2/home.png',
  'artifacts/recipe-runs/r2/flow.mp4',
].map((path) => ({ path, purpose: 'other' }));

const failed = group('r1', 'artifacts/recipe-runs/r1', ['artifacts/old.png'], { status: 'fail' });
const promoted = group(
  'r2',
  'artifacts/recipe-runs/r2',
  ['artifacts/home.png', 'artifacts/flow.mp4'],
  { promoted: true, groupKind: 'latest-valid' },
);

test('captures are found behind 140+ documents, once each, latest proof first', () => {
  const evidence = selectRunVisualEvidence({
    runArtifacts: [...documents, ...captures],
    recipeRuns: [failed, promoted],
  });
  assert.deepEqual(
    evidence.visuals.map(({ key, kind }) => [key, kind]),
    [
      ['artifacts/recipe-runs/r2/home.png', 'image'],
      ['artifacts/recipe-runs/r2/flow.mp4', 'video'],
      ['artifacts/recipe-runs/r1/old.png', 'image'],
    ],
  );
  assert.equal(runVisualCountLabel(evidence), '2 screenshots · 1 video');
  assert.deepEqual(
    evidence.reports.map(({ path }) => path),
    ['artifacts/ac-matrix.md', 'artifacts/approach.md'],
  );
});

test('same-named captures of two attempts stay apart', () => {
  const evidence = selectRunVisualEvidence({
    runArtifacts: documents,
    recipeRuns: [
      group('r1', 'artifacts/recipe-runs/r1', ['artifacts/home.png'], { status: 'fail' }),
      group('r2', 'artifacts/recipe-runs/r2', ['artifacts/home.png'], { promoted: true }),
      group('r3', 'elsewhere/r3', ['artifacts/home.png']),
    ],
  });
  assert.deepEqual(
    evidence.visuals.map((visual) => visual.source === 'recipe' && visual.group.id),
    ['r2', 'r3', 'r1'],
  );
});

test('a claim’s pair leads, matched within the attempt the model reads', () => {
  const model = {
    pairedArtifacts: <T extends { path: string }>(artifacts: readonly T[]) => {
      const named = (name: string) => artifacts.find(({ path }) => path === `artifacts/${name}`);
      const [before, after] = [named('z-before.png'), named('z-after.png')];
      return before && after ? [{ before, after, claimId: 'AC-1' }] : [];
    },
  };
  const evidence = selectRunVisualEvidence({
    runArtifacts: [{ path: 'artifacts/a.png', purpose: 'screenshot' }],
    recipeRuns: [
      promoted,
      group('r4', 'artifacts/recipe-runs/r4', ['artifacts/z-after.png', 'artifacts/z-before.png']),
    ],
    selectedRecipeRunId: 'r4',
    model,
  });
  assert.deepEqual(
    evidence.pairs.map(({ before, after, claimId }) => [before.key, after.key, claimId]),
    [['artifacts/recipe-runs/r4/z-before.png', 'artifacts/recipe-runs/r4/z-after.png', 'AC-1']],
  );
  assert.deepEqual(
    evidence.visuals.slice(0, 2).map(({ label }) => label),
    ['z-before.png', 'z-after.png'],
  );
});

test('media is told by path first, then by its metadata', () => {
  assert.equal(runVisualKind({ path: 'a/clip.webm' }), 'video');
  assert.equal(runVisualKind({ path: 'a/shot.WEBP' }), 'image');
  assert.equal(runVisualKind({ path: 'a/capture', mimeType: 'video/mp4' }), 'video');
  assert.equal(runVisualKind({ path: 'a/capture', type: 'screenshot' }), 'image');
  assert.equal(runVisualKind({ path: 'a/shot.md', type: 'screenshot' }), null);
});

test('a preview keeps a place for a video that sorts after the limit', () => {
  const { visuals } = selectRunVisualEvidence({
    runArtifacts: [
      ...Array.from({ length: 30 }, (_, i) => ({ path: `artifacts/${i}.png`, purpose: 'image' })),
      { path: 'artifacts/z.mp4', purpose: 'video' },
    ],
    recipeRuns: [],
  });
  const preview = previewRunVisuals(visuals, 6);
  assert.equal(preview.length, 6);
  assert.equal(preview.at(-1)?.label, 'z.mp4');
  assert.deepEqual(previewRunVisuals(visuals, 1), visuals.slice(0, 1));
});

test('captures the run no longer keeps are counted, not shown', () => {
  const gone: ArtifactRef = { path: 'artifacts/a.png', purpose: 'image', availability: 'pruned' };
  const evidence = selectRunVisualEvidence({ runArtifacts: [gone], recipeRuns: [] });
  assert.deepEqual(evidence.visuals, []);
  const { missingCount } = evidence;
  assert.equal(
    runVisualEmptyLabel({ missingCount, loading: false }),
    '1 visual capture is no longer kept.',
  );
  assert.equal(
    runVisualEmptyLabel({ missingCount: 0, loading: false }),
    'No visual captures in this run.',
  );
  assert.equal(
    runVisualEmptyLabel({ missingCount: 0, loading: true }),
    'Looking for visual captures…',
  );
});

test('a file its attempt no longer keeps is counted, whatever the run’s saved list says', () => {
  const pruned = group('r1', 'artifacts/recipe-runs/r1', []);
  pruned.artifactManifest = [
    { path: 'artifacts/old.png', purpose: 'other', availability: 'pruned', retentionRevision: 2 },
  ];
  const saved: ArtifactRef = {
    path: 'artifacts/recipe-runs/r1/old.png',
    purpose: 'other',
    availability: 'available',
    retentionRevision: 1,
  };
  for (const listed of [saved, { path: saved.path, purpose: 'other' }]) {
    const evidence = selectRunVisualEvidence({
      runArtifacts: [listed, { path: 'artifacts/own.png', purpose: 'other' }],
      recipeRuns: [pruned],
    });
    assert.deepEqual(
      evidence.visuals.map(({ label }) => label),
      ['own.png'],
    );
    assert.equal(evidence.missingCount, 1);
  }
});

test('a file restored since the run’s list was saved is shown', () => {
  const restored = group('r1', 'artifacts/recipe-runs/r1', []);
  restored.artifactManifest = [
    { path: 'artifacts/old.png', purpose: 'other', availability: 'available' },
  ];
  const saved: ArtifactRef = {
    path: 'artifacts/recipe-runs/r1/old.png',
    purpose: 'other',
    availability: 'pruned',
  };
  const evidence = selectRunVisualEvidence({ runArtifacts: [saved], recipeRuns: [restored] });
  assert.equal(evidence.visuals.length, 1);
  assert.equal(evidence.missingCount, 0);
});

test('a failed attempt ranks last even when the run lists its captures first', () => {
  const evidence = selectRunVisualEvidence({
    runArtifacts: [
      { path: 'artifacts/recipe-runs/r1/old.png', purpose: 'other' },
      { path: 'artifacts/own.png', purpose: 'other' },
    ],
    recipeRuns: [failed],
  });
  assert.deepEqual(
    evidence.visuals.map(({ label }) => label),
    ['own.png', 'old.png'],
  );
});

test('a reviewed snapshot shows only the captures it lists', () => {
  const evidence = selectRunVisualEvidence({
    runArtifacts: [{ path: 'artifacts/recipe-runs/r2/home.png', purpose: 'other' }],
    recipeRuns: [failed, promoted],
    snapshotOnly: true,
  });
  assert.deepEqual(
    evidence.visuals.map(({ key }) => key),
    ['artifacts/recipe-runs/r2/home.png'],
  );
});
