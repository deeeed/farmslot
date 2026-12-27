// A held slot whose run record is gone is reclaimed after a census finds nothing in its
// checkout. A blind trial Git restore that cannot be proven keeps the hold; only a proven
// restore lets the reclaim publish the slot ready.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';

const root = await mkdtemp(path.join(os.tmpdir(), 'runless-hold-blind-restore-'));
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
await writeFile(path.join(root, 'CLAUDE.md'), '# Runless hold fixture\n');
await writeFile(path.join(root, 'scripts/dev.sh'), 'exit 1\n');
await writeFile(path.join(root, 'services/gateway/package.json'), '{}');

const REPO = '/fixture/slot/repo';
const core = await import('../core/index.js');
mock.module('../core/index.js', {
  namedExports: {
    ...core,
    loadSlotVars: async (slotId: string) => ({ slotId, remoteRepo: REPO }),
    // An empty checkout: no pane in it and one process elsewhere.
    execOnSlot: async (_vars: unknown, command: string) => ({
      exitCode: command.includes('list-panes') ? 1 : 0,
      stdout: command.startsWith('ps ')
        ? '1 0 1 Mon Jan 1 00:00:00 2026 /sbin/launchd\n'
        : command.startsWith('lsof ')
          ? 'p1\nn/\n'
          : '',
      stderr: '',
    }),
  },
});
const slotIo = await import('../core/slot-io.js');
mock.module('../core/slot-io.js', {
  namedExports: { ...slotIo, slotRealpath: async (_vars: unknown, file: string) => file },
});
const leftover = await import('../evals/blind-trial-leftover.js');
let restored = false;
let released: unknown[] = [];
mock.module('../evals/blind-trial-leftover.js', {
  namedExports: {
    ...leftover,
    restoreLeftoverBlindTrialGitBeforeReset: async (
      _slotId: string,
      stillOwned: (row: Readonly<Record<string, unknown>>) => boolean,
      runs: readonly unknown[],
    ) => {
      released = [...runs];
      assert.equal(stillOwned(await slotRow()), true, 'the restore runs under the observed hold');
      return restored;
    },
  },
});
const deviceClaims = await import('../fleet/slot-device-claims.js');
const freed: string[] = [];
mock.module('../fleet/slot-device-claims.js', {
  namedExports: {
    ...deviceClaims,
    releaseSlotDeviceClaims: async (slotId: string, owner: string | null) => {
      freed.push(`${slotId} ${owner} while ${(await slotRow()).lifecycle}`);
      return null;
    },
  },
});
const { statusFile } = await import('../core/state.js');
const { reclaimRunlessHold } = await import('./slot-teardown.js');

const slotRow = async () => JSON.parse(await readFile(statusFile, 'utf8')).slots[0];
const hold = {
  slot: 'runless-slot',
  lifecycle: 'held',
  phase: 'occupied',
  slot_epoch: 2,
  current_run_id: 'run-gone',
  held_reason: 'Workspace cleanup deferred',
};

test('a runless hold stays until its blind trial Git restore is proven', async () => {
  await writeFile(statusFile, JSON.stringify({ slots: [hold] }));
  assert.equal(await reclaimRunlessHold('runless-slot', hold, 'run-gone'), false);
  assert.deepEqual(released, ['run-gone'], 'the gone run is named to the restore');
  assert.equal((await slotRow()).lifecycle, 'held', 'never ready on unproven Git');
  assert.deepEqual(freed, []);
  restored = true;
  assert.equal(await reclaimRunlessHold('runless-slot', hold, 'run-gone'), true);
  assert.equal((await slotRow()).lifecycle, 'ready');
  assert.equal((await slotRow()).current_run_id, null);
  assert.deepEqual(freed, ['runless-slot run-gone while held']);
});
