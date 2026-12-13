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
  retentionMissingData: missingData,
});
const calls: unknown[][] = [];
let failing: 'capture' | 'freeze' | null = null;
let run: Run;
/** What the retained bundle reports missing after the capture. */
let missingData: string[] = [];
const step =
  (name: 'capture' | 'freeze') =>
  async (...args: unknown[]) => {
    calls.push([name, ...args]);
    if (failing === name) throw new Error(`${name} failed`);
    if (name === 'capture') run.output = capturedOutput();
  };
mock.module('../runs/store.js', { namedExports: { getRun: () => run } });
mock.module('../run-completion/output.js', {
  namedExports: { captureRunOutput: step('capture') },
});
mock.module('../evals/blind-trial.js', {
  namedExports: { freezeBlindTrialFirstOutput: step('freeze') },
});
const { trialEvidenceRetained } = await import('./trial-completion-refusal.js');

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
  missingData = [];
  run = makeRun({ id: 'trial', engineState: trialState });
});

test('a trial copies its artifacts, then freezes its first output', async () => {
  assert.equal(await trialEvidenceRetained('trial'), true);
  assert.deepEqual(calls, [
    ['capture', 'trial', true, true, { requireSourceArtifacts: true }],
    ['freeze', 'trial'],
  ]);
});

for (const name of ['capture', 'freeze'] as const) {
  test(`a trial whose ${name} failed is not retained`, async () => {
    failing = name;
    assert.equal(await trialEvidenceRetained('trial'), false);
  });
}

test('a copied report beside media the spool had no room for is not retained', async () => {
  missingData = ['media-capacity:artifacts/recording.mp4'];
  assert.equal(await trialEvidenceRetained('trial'), false);
  assert.deepEqual(
    calls.map(([name]) => name),
    ['capture'],
    'the slot still has the only recording',
  );
});

test('files the bundle never keeps do not hold the slot', async () => {
  missingData = ['excluded:artifacts/token.txt', 'optional-receipt-unavailable:artifacts/ci.json'];
  assert.equal(await trialEvidenceRetained('trial'), true);
});

test('a run that is not a blind trial is left alone', async () => {
  run = makeRun({ id: 'trial', engineState: {} });
  assert.equal(await trialEvidenceRetained('trial'), false);
  assert.deepEqual(calls, []);
});
