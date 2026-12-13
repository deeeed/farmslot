import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import type { EvalBlindTrial, Run, RunOutput } from '@farmslot/protocol';

import '../runtime/mock-pty.test-support.js';

import { makeRun } from './test-fixtures.js';

/** A capture that copied the report, as COMPLETE records it. */
const capturedOutput = (): RunOutput => ({
  capturedAt: '2026-01-01T00:00:00.000Z',
  workerFinished: true,
  artifactManifest: [{ path: 'artifacts/report.md', purpose: 'report' }],
  manifestDigest: 'digest',
  reportPath: 'artifacts/report.md',
  artifactBundle: {
    storeId: 'store',
    bundleDigest: 'bundle',
    taskKey: 'task',
    manifestDigest: 'digest',
  },
  retentionMissingData: missingData,
});
/** The output the trial's evidence was verified on. */
const kept = {
  capturedAt: '2026-01-01T00:00:00.000Z',
  manifestDigest: 'digest',
  bundleDigest: 'bundle',
};
const calls: unknown[][] = [];
let failing: 'capture' | 'freeze' | null = null;
/** Runs while the first output is frozen: a mirror refresh that commits meanwhile. */
let duringFreeze: (() => void) | null = null;
let run: Run;
/** What the retained bundle reports missing after the capture. */
let missingData: string[] = [];
const step =
  (name: 'capture' | 'freeze') =>
  async (...args: unknown[]) => {
    calls.push([name, ...args]);
    if (failing === name) throw new Error(`${name} failed`);
    if (name === 'capture') run.output = capturedOutput();
    if (name === 'freeze') duringFreeze?.();
  };
mock.module('../runs/store.js', { namedExports: { getRun: () => run } });
mock.module('../run-completion/output.js', {
  namedExports: { captureRunOutput: step('capture') },
});
mock.module('../evals/blind-trial.js', {
  namedExports: { freezeBlindTrialFirstOutput: step('freeze') },
});
const { trialEvidenceRetained, trialEvidenceStillRetained } =
  await import('./trial-completion-refusal.js');

const blind: EvalBlindTrial = {
  version: 1,
  executionPolicy: 'normal-slot',
  baseSha: 'a'.repeat(40),
  problemDigest: 'problem',
  referenceCommits: [],
  referencePatchId: 'reference',
  forbiddenInputs: [],
  workspace: { slotId: 'slot-1', slotEpoch: 1, preparedAt: '2026-01-01T00:00:00.000Z' },
};
const trialState: NonNullable<Run['engineState']> = {
  evalExperiment: {
    experimentId: 'experiment',
    experimentKey: 'experiment',
    experimentManifestPath: '/evals/manifest.json',
    packagePath: '/evals/package.json',
    candidateStrategyFingerprint: 'fingerprint',
    trialId: 'trial',
    review: false,
    blind,
  },
};

beforeEach(() => {
  calls.length = 0;
  failing = null;
  duringFreeze = null;
  missingData = [];
  run = makeRun({ id: 'trial', engineState: trialState });
});

test('a trial copies its artifacts, then freezes its first output', async () => {
  assert.deepEqual(await trialEvidenceRetained('trial'), kept);
  assert.deepEqual(calls, [
    ['capture', 'trial', true, true, { requireSourceArtifacts: true }],
    ['freeze', 'trial'],
  ]);
});

for (const name of ['capture', 'freeze'] as const) {
  test(`a trial whose ${name} failed is not retained`, async () => {
    failing = name;
    assert.equal(await trialEvidenceRetained('trial'), undefined);
  });
}

test('a copied report beside media the spool had no room for is not retained', async () => {
  missingData = ['media-capacity:artifacts/recording.mp4'];
  assert.equal(await trialEvidenceRetained('trial'), undefined);
  assert.deepEqual(
    calls.map(([name]) => name),
    ['capture'],
    'the slot still has the only recording',
  );
});

test('a refresh that commits quota-deferred media during the freeze is not retained', async () => {
  duringFreeze = () => {
    run.output = {
      ...capturedOutput(),
      capturedAt: '2026-01-01T00:05:00.000Z',
      artifactBundle: { ...capturedOutput().artifactBundle!, bundleDigest: 'refreshed' },
      retentionMissingData: ['media-capacity:artifacts/recording.mp4'],
    };
  };
  assert.equal(await trialEvidenceRetained('trial'), undefined);
});

test('files the bundle never keeps do not hold the slot', async () => {
  missingData = ['excluded:artifacts/token.txt', 'optional-receipt-unavailable:artifacts/ci.json'];
  assert.deepEqual(await trialEvidenceRetained('trial'), kept);
});

test('a run that is not a blind trial is left alone', async () => {
  run = makeRun({ id: 'trial', engineState: {} });
  assert.equal(await trialEvidenceRetained('trial'), undefined);
  assert.deepEqual(calls, []);
});

test('kept evidence holds only while its output is current and keeps every byte', () => {
  run.output = capturedOutput();
  assert.equal(trialEvidenceStillRetained(run, kept), true);
  // run.refreshMirror recaptured during the hold: new bundle, recording left on the slot.
  run.output = {
    ...capturedOutput(),
    artifactBundle: { ...capturedOutput().artifactBundle!, bundleDigest: 'refreshed' },
    retentionMissingData: ['media-capacity:artifacts/recording.mp4'],
  };
  assert.equal(trialEvidenceStillRetained(run, kept), false);
  run.output = { ...capturedOutput(), retentionMissingData: ['media-capacity:artifacts/a.mp4'] };
  assert.equal(trialEvidenceStillRetained(run, kept), false, 'same bundle, bytes left behind');
  run.output = { ...capturedOutput(), captureError: 'Artifact mirror unavailable' };
  assert.equal(trialEvidenceStillRetained(run, kept), false);
  run.output = { ...capturedOutput(), capturedAt: '2026-01-01T00:05:00.000Z' };
  assert.equal(trialEvidenceStillRetained(run, kept), false, 'a later capture of the same files');
});
