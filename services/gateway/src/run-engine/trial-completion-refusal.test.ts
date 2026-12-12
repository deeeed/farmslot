import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import type { Run } from '@farmslot/protocol';

import '../runtime/mock-pty.test-support.js';

import { makeRun } from './test-fixtures.js';

const calls: unknown[][] = [];
let failing: 'capture' | 'freeze' | null = null;
let run: Run;
const step =
  (name: 'capture' | 'freeze') =>
  async (...args: unknown[]) => {
    calls.push([name, ...args]);
    if (failing === name) throw new Error(`${name} failed`);
  };
mock.module('../runs/store.js', { namedExports: { getRun: () => run } });
mock.module('../run-completion/output.js', {
  namedExports: { captureRunOutput: step('capture') },
});
mock.module('../evals/blind-trial.js', {
  namedExports: { freezeBlindTrialFirstOutput: step('freeze') },
});
const { trialEvidenceRetained } = await import('./trial-completion-refusal.js');

const trialState = { evalExperiment: { blind: {} } } as NonNullable<Run['engineState']>;

beforeEach(() => {
  calls.length = 0;
  failing = null;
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

test('a run that is not a blind trial is left alone', async () => {
  run = makeRun({ id: 'trial', engineState: {} });
  assert.equal(await trialEvidenceRetained('trial'), false);
  assert.deepEqual(calls, []);
});
