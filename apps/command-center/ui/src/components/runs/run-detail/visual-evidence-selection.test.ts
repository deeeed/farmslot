import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  ArtifactRef,
  FamilyObservabilityArtifact,
  ReadyGatePayload,
  RecipeRunArtifactGroup,
} from '@farmslot/protocol';

import {
  reviewedCaptures,
  visualEvidenceFor,
  type VisualEvidenceHost,
  visualUrl,
} from './visual-evidence-selection.js';

const file = (path: string): FamilyObservabilityArtifact => ({
  runId: 'run-1',
  familyId: 'run-1',
  path,
  purpose: 'other',
  source: 'artifact-manifest',
});

test('choosing another capture in the comparison changes the pair on the same model', () => {
  const row = {
    selectedBefore: { identity: 'artifacts/before.png' },
    selectedAfter: { identity: 'artifacts/after-1.png' },
  };
  const host: VisualEvidenceHost = {
    _recipeRuns: [],
    _evidenceGroupId: null,
    evidenceModel: {
      comparisons: [row],
      pairedArtifacts: (artifacts) => {
        const named = (path: string) => artifacts.find((artifact) => artifact.path === path);
        const before = named(row.selectedBefore.identity);
        const after = named(row.selectedAfter.identity);
        return before && after ? [{ before, after, claimId: 'AC-1' }] : [];
      },
    },
  };
  const artifacts = ['before', 'after-1', 'after-2'].map((name) => file(`artifacts/${name}.png`));
  const read = () => visualEvidenceFor(host, ['run'], () => artifacts);
  const first = read();
  assert.equal(first.pairs[0]?.after.key, 'artifacts/after-1.png');
  assert.equal(read(), first, 'an unrelated render selects nothing again');
  row.selectedAfter = { identity: 'artifacts/after-2.png' };
  assert.equal(read().pairs[0]?.after.key, 'artifacts/after-2.png');
});

test('a publication gate shows its reviewed package, not all its bundle retains', () => {
  const payload: ReadyGatePayload = {
    kind: 'ready',
    prNumber: null,
    repo: null,
    diffStat: { files: 0, additions: 0, deletions: 0 },
    workerReport: '',
    branch: 'b',
    artifactManifest: [{ path: 'artifacts/shown.png', purpose: 'evidence' }],
  };
  const artifacts = [file('artifacts/shown.png'), file('artifacts/recipe-runs/r1/failed.png')];
  const paths = (pin: Parameters<typeof reviewedCaptures>[1]) =>
    reviewedCaptures(artifacts, pin).map(({ path }) => path);
  assert.deepEqual(paths({ status: 'ready', decision: { payload } }), ['artifacts/shown.png']);
  assert.equal(paths({ status: 'run-output' }).length, 2);
});

const group = (id: string, extra: Partial<RecipeRunArtifactGroup>): RecipeRunArtifactGroup => ({
  id,
  label: id,
  groupKind: 'latest-valid',
  promoted: false,
  status: 'pass',
  source: 'recipe-run-artifacts',
  selectionReason: 'latest-run',
  isStale: false,
  recipeRunId: id,
  artifactRoot: null,
  artifactManifest: [{ path: 'artifacts/x.png', purpose: 'other' }],
  recipeJson: null,
  recipeQualityArtifact: null,
  qualityReport: null,
  workerLearnings: null,
  ...extra,
});

test('a task folder’s capture and the promoted attempt’s same-named one keep their own addresses', () => {
  const host: VisualEvidenceHost = {
    _recipeRuns: [
      group('current-artifacts', {
        groupKind: 'current-artifacts',
        artifactRoot: '/farm/T-1/artifacts',
      }),
      group('r1', { promoted: true, artifactRoot: '/farm/T-1/artifacts/recipe-runs/r1' }),
    ],
    _evidenceGroupId: null,
    evidenceModel: null,
  };
  const { visuals } = visualEvidenceFor(host, ['run'], () => [file('artifacts/x.png')]);
  assert.deepEqual(
    visuals.map((visual) => [
      visual.key,
      new URL(visualUrl('run-1', visual), 'http://farm.test').searchParams.get('recipeRunId'),
    ]),
    [
      ['artifacts/recipe-runs/r1/x.png', 'r1'],
      ['artifacts/x.png', 'current-artifacts'],
    ],
  );
  const own = visuals.find(({ source }) => source === 'run');
  assert.equal(own && visualUrl('run-1', own, () => 'pinned'), 'pinned');
});

test('an agent copy is dropped beside its screenshot and kept when the run lost it', () => {
  const host: VisualEvidenceHost = { _recipeRuns: [], _evidenceGroupId: null, evidenceModel: null };
  const shot = file('artifacts/shot.png');
  const copy = file('artifacts/agent-previews/shot.webp');
  const shown = (state: string, first: typeof shot & Pick<ArtifactRef, 'availability'>) => {
    const { visuals, screenshotCount } = visualEvidenceFor(host, [state], () => [first, copy]);
    return { keys: visuals.map(({ key }) => key), screenshotCount };
  };
  assert.deepEqual(shown('kept', shot), { keys: ['artifacts/shot.png'], screenshotCount: 1 });
  assert.deepEqual(shown('lost', { ...shot, availability: 'pruned' }), {
    keys: ['artifacts/agent-previews/shot.webp'],
    screenshotCount: 1,
  });
});
