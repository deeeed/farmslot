// A terminal run's failure reset publishes its slot ready without the run's release. A blind
// trial's isolated Git (no origin, fetches refused) must come back first, or the slot stays
// fenced for the owner-bound release.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';

import type { Run } from '@farmslot/protocol';

const root = await mkdtemp(path.join(os.tmpdir(), 'failed-run-blind-restore-'));
for (const directory of ['pool', 'projects', 'scripts', 'services/gateway', 'runs', 'home'])
  await mkdir(path.join(root, directory), { recursive: true });
Object.assign(process.env, {
  NODE_TEST_CONTEXT: '1',
  FARMSLOT_ROOT: root,
  FARMSLOT_HOME: path.join(root, 'home'),
  FARMSLOT_POOL_DIR: path.join(root, 'pool'),
  FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
  FARMSLOT_RUNS_DIR: path.join(root, 'runs'),
  FARMSLOT_TEST_STATUS_FILE: path.join(root, 'status.json'),
});
after(() => rm(root, { recursive: true, force: true }));
// The root markers a FARMSLOT_ROOT must carry; nothing here reads them.
await writeFile(path.join(root, 'CLAUDE.md'), '# Isolated failed-run reset fixture\n');
await writeFile(path.join(root, 'scripts/dev.sh'), 'exit 1\n');
await writeFile(path.join(root, 'services/gateway/package.json'), '{}');

const leftover = await import('../evals/blind-trial-leftover.js');
let restored = false;
const restores: string[] = [];
let releasedRuns: unknown[] = [];
mock.module('../evals/blind-trial-leftover.js', {
  namedExports: {
    ...leftover,
    restoreLeftoverBlindTrialGitBeforeReset: async (
      slotId: string,
      stillOwned: (row: Readonly<Record<string, unknown>>) => boolean,
      released: readonly unknown[],
    ) => {
      releasedRuns = [...released];
      const row = JSON.parse(await readFile(statusFile, 'utf8')).slots[0];
      assert.equal(stillOwned(row), true, 'the restore runs under the reset fence');
      restores.push(slotId);
      return restored;
    },
  },
});
const deviceClaims = await import('../fleet/slot-device-claims.js');
const freed: string[] = [];
mock.module('../fleet/slot-device-claims.js', {
  namedExports: {
    ...deviceClaims,
    releaseSlotDeviceClaims: async (
      slotId: string,
      owner: string | null,
      { owns }: { owns: (row: Readonly<Record<string, unknown>>) => boolean },
    ) => {
      const row = JSON.parse(await readFile(statusFile, 'utf8')).slots[0];
      assert.equal(owns(row), true, 'freed under the reset fence');
      assert.equal(row.phase, 'releasing', 'freed before the slot is ready');
      freed.push(`${slotId} ${owner}`);
      return null;
    },
  },
});
const { statusFile } = await import('../core/state.js');
const { createRun, deleteRun, updateRun } = await import('../runs/store.js');
const { cleanupSlotAfterRunFailure } = await import('./failed-run-slot-cleanup.js');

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
  // The blocked run has not ended: only naming it as released lets its trial Git come back.
  assert.ok(releasedRuns.includes(run.id), 'the blocked run is released to the restore');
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
  assert.equal(freed.at(-1), `normal-slot ${run.id}`);
  assert.equal((await slotRow()).lifecycle, 'ready');
});
