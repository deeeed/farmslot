// max_concurrent_runs at the claim write: two automatic claims that each selected a different
// idle slot on a capped machine race through the real serialized status write.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import type { Run } from '@farmslot/protocol';

const root = await mkdtemp(path.join(os.tmpdir(), 'find-slot-machine-cap-'));
for (const dir of ['scripts', 'services/gateway', 'pool', 'projects', 'runs', 'home'])
  await mkdir(path.join(root, dir), { recursive: true });
await writeFile(path.join(root, 'CLAUDE.md'), '# Machine cap fixture\n');
await writeFile(path.join(root, 'scripts/dev.sh'), 'exit 1\n');
await writeFile(path.join(root, 'services/gateway/package.json'), '{}');
Object.assign(process.env, {
  NODE_TEST_CONTEXT: '1',
  FARMSLOT_ROOT: root,
  FARMSLOT_HOME: path.join(root, 'home'),
  FARMSLOT_RUNS_DIR: path.join(root, 'runs'),
  FARMSLOT_TEST_STATUS_FILE: path.join(root, 'status.json'),
});
after(() => rm(root, { recursive: true, force: true }));

const state = await import('../core/state.js');
const { commitSlotClaim } = await import('./find-slot-step.js');

const ready = (slot: string, machine: string) => ({
  slot,
  machine,
  lifecycle: 'ready',
  phase: null,
  agent: 'idle',
  current_run_id: null,
  slot_epoch: 1,
});
const runs: Record<string, Pick<Run, 'status' | 'engineState'>> = {
  'run-a': { status: 'slot-finding' },
  'run-b': { status: 'slot-finding' },
  'run-c': { status: 'slot-finding' },
};
const claim = (
  slot: string,
  runId: string,
  machineCap?: { machine: string; maxConcurrentRuns: number },
) =>
  commitSlotClaim(slot, runId, 0, 'preparing', undefined, machineCap ? { machineCap } : undefined, {
    runLookup: (id) => runs[id],
  });

test('concurrent automatic claims on distinct slots cannot exceed a machine cap', async () => {
  await writeFile(
    state.statusFile,
    JSON.stringify({
      slots: [
        ready('overflow-1', 'overflow'),
        ready('overflow-2', 'overflow'),
        ready('mini-1', 'mini'),
      ],
    }),
  );
  const cap = { machine: 'overflow', maxConcurrentRuns: 1 };
  const results = await Promise.allSettled([
    claim('overflow-1', 'run-a', cap),
    claim('overflow-2', 'run-b', cap),
  ]);
  assert.deepEqual(
    results.map((result) => result.status),
    ['fulfilled', 'rejected'],
  );
  const refusal = (results[1] as PromiseRejectedResult).reason as Error & {
    code?: string;
    claimConflict?: unknown;
  };
  assert.equal(refusal.code, 'SLOT_CLAIM_REFUSED');
  assert.match(refusal.message, /Machine overflow runs 1 of max_concurrent_runs 1/);
  assert.ok(refusal.claimConflict, 'the refused run goes back to selection, which waits');
  assert.equal((await state.readSlotRow('overflow-1'))?.current_run_id, 'run-a');
  assert.equal((await state.readSlotRow('overflow-2'))?.lifecycle, 'ready');

  // Another machine, and a claim without a cap (an operator pin), are not limited.
  await claim('mini-1', 'run-c', { machine: 'mini', maxConcurrentRuns: 1 });
  runs['run-b'] = { status: 'slot-finding' };
  await claim('overflow-2', 'run-b');
  assert.equal((await state.readSlotRow('overflow-2'))?.current_run_id, 'run-b');
});
