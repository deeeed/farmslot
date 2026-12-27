import assert from 'node:assert/strict';
import test from 'node:test';

import type { FamilyObservabilityArtifact, ReadyGatePayload } from '@farmslot/protocol';

import {
  reviewedCaptures,
  visualEvidenceFor,
  type VisualEvidenceHost,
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
