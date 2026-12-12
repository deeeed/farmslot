import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import type { EvalBlindTrial } from '@farmslot/protocol';

const home = mkdtempSync(path.join(os.tmpdir(), 'take-run-'));
Object.assign(process.env, {
  NODE_TEST_CONTEXT: '1',
  FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
  FARMSLOT_HOME: home,
  FARMSLOT_RUNS_DIR: path.join(home, 'runs'),
});
after(() => rmSync(home, { recursive: true, force: true }));
const { createRun, getRun, updateRun } = await import('../../../runs/store.js');
const { enqueueRunWrite } = await import('../../../runs/store/persistence.js');
const { deleteTestRunIfPresent } = await import('../../../run-engine/test-fixtures.js');
const { runReplayStep } = await import('../replay-step.js');

const blind: EvalBlindTrial = {
  version: 1,
  baseSha: 'a'.repeat(40),
  problemDigest: 'problem',
  referenceCommits: ['b'.repeat(40)],
  referencePatchId: 'reference',
  forbiddenInputs: [],
  isolation: {
    slotId: 'owned',
    slotEpoch: 7,
    capsulePath: '/synthetic',
    repoKey: 'd'.repeat(64),
    verifiedAt: 'now',
  },
};
const evalExperiment = {
  experimentId: 'experiment',
  experimentKey: 'key',
  experimentManifestPath: '/synthetic/experiment.json',
  packagePath: '/synthetic/candidate.json',
  candidateStrategyFingerprint: 'fingerprint',
  trialId: 'trial',
  blind,
};

for (const { name, engineState, waits } of [
  { name: 'a blind trial waits for its write turn', engineState: { evalExperiment }, waits: true },
  { name: 'an ordinary run does not wait for its writes', engineState: {}, waits: false },
]) {
  test(`run.replay supersedes a run: ${name}`, async (t) => {
    const run = createRun({ flowType: 'dev', project: 'fixture', ticketOrPr: 'PROJ-1' });
    t.after(() => deleteTestRunIfPresent(run.id));
    updateRun(run.id, {
      engineState,
      status: 'human-gating',
      steps: run.steps.map((step) => ({
        ...step,
        status: step.name === 'human-gate' ? 'running' : 'done',
      })),
    });
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let atPlan = () => {};
    const planned = new Promise<void>((resolve) => (atPlan = resolve));
    const stop = new Error('Observed the superseded run');
    let replay: Promise<unknown> | undefined;
    try {
      replay = runReplayStep({ runId: run.id, stepName: 'human-gate' }, () => {}, {
        afterGenerationBump: async () => {
          throw stop;
        },
        // The last await before replay takes the run: a save enters its write turn here.
        afterSlotPlanning: async () => {
          void enqueueRunWrite(run.id, () => held);
          atPlan();
        },
      });
      replay.catch(() => {});
      await Promise.race([planned, replay]);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(getRun(run.id)?.engineState?.generation ?? 0, waits ? 0 : 1);
    } finally {
      // Teardown waits for the run's writes, so a failure must not leave this one held.
      release();
    }
    await assert.rejects(replay, (error) => error === stop);
    assert.equal(getRun(run.id)?.engineState?.generation, 1);
  });
}
