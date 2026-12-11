// A terminal run's failure reset publishes its slot ready without the run's release. A blind
// trial's isolated Git (no origin, fetches refused) must come back first, or the slot stays
// fenced for the owner-bound release.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { mock, test } from 'node:test';

import type { Run } from '@farmslot/protocol';

const leftover = await import('../evals/blind-trial-leftover.js');
let restored = false;
const restores: string[] = [];
mock.module('../evals/blind-trial-leftover.js', {
  namedExports: {
    ...leftover,
    restoreLeftoverBlindTrialGitBeforeReset: async (
      slotId: string,
      stillOwned: (row: Readonly<Record<string, unknown>>) => boolean,
    ) => {
      const row = JSON.parse(await readFile(statusFile, 'utf8')).slots[0];
      assert.equal(stillOwned(row), true, 'the restore runs under the reset fence');
      restores.push(slotId);
      return restored;
    },
  },
});
const { statusFile } = await import('../core/state.js');
const { createRun, deleteRun, updateRun } = await import('../runs/store.js');
const { cleanupSlotAfterRunFailure } = await import('./orchestrator.js');

/** The row a working run owns, before any cleanup fence. */
async function ownedRow(slotId: string, runId: string): Promise<void> {
  const row = { slot: slotId, current_run_id: runId, handoff_run_id: null, slot_epoch: 1 };
  await writeFile(
    statusFile,
    JSON.stringify({ slots: [{ ...row, lifecycle: 'busy', phase: 'working' }] }),
  );
}
async function blockedTrial(slotId: string, capsule: boolean): Promise<Run> {
  const run = createRun({ flowType: 'dev', project: 'example', ticketOrPr: slotId });
  updateRun(run.id, {
    status: 'blocked',
    slotId,
    ...(capsule
      ? {
          engineState: {
            evalExperiment: {
              experimentId: 'experiment',
              experimentKey: 'key',
              experimentManifestPath: '/fixture/experiment.json',
              packagePath: '/fixture/candidate.json',
              candidateStrategyFingerprint: 'fingerprint',
              trialId: run.id,
              blind: {
                version: 1,
                baseSha: 'a'.repeat(40),
                problemDigest: 'problem',
                referenceCommits: [],
                referencePatchId: 'reference',
                forbiddenInputs: [],
              },
            },
          },
        }
      : {}),
  });
  await ownedRow(slotId, run.id);
  return run;
}
async function retire(runId: string): Promise<void> {
  updateRun(runId, { status: 'done', completedAt: new Date().toISOString() });
  await deleteRun(runId);
}
const slotRow = async () => JSON.parse(await readFile(statusFile, 'utf8')).slots[0];

test("a blind trial's failure reset restores its Git before the slot is ready", async (t) => {
  const run = await blockedTrial('trial-slot', true);
  t.after(() => retire(run.id));
  restores.length = 0;
  restored = false;
  await assert.rejects(
    cleanupSlotAfterRunFailure('trial-slot', run.id, 'monitor-terminal blocked', async () => {}),
    /blind trial Git restore failed for trial-slot .*slot left fenced as releasing/,
  );
  assert.equal((await slotRow()).phase, 'releasing', 'never published ready on isolated Git');
  assert.equal((await slotRow()).current_run_id, run.id);

  // The owner-bound retry finds the fence cleared again; this time the restore succeeds.
  await ownedRow('trial-slot', run.id);
  restored = true;
  await cleanupSlotAfterRunFailure(
    'trial-slot',
    run.id,
    'monitor-terminal blocked',
    async () => {},
  );
  assert.deepEqual(restores, ['trial-slot', 'trial-slot']);
  assert.equal((await slotRow()).lifecycle, 'ready');
  assert.equal((await slotRow()).current_run_id, null);
});

test('a run without a capsule resets without reading trial Git', async (t) => {
  const run = await blockedTrial('normal-slot', false);
  t.after(() => retire(run.id));
  restores.length = 0;
  await cleanupSlotAfterRunFailure(
    'normal-slot',
    run.id,
    'monitor-terminal blocked',
    async () => {},
  );
  assert.deepEqual(restores, []);
  assert.equal((await slotRow()).lifecycle, 'ready');
});
