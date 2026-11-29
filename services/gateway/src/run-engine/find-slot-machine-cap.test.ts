// max_concurrent_runs at the claim write: two automatic claims that each selected a different
// idle slot on a capped machine race through the real serialized status write.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import type { PoolConfig, Run } from '@farmslot/protocol';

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
const { commitSlotClaim, machineRunCapForClaim } = await import('./find-slot-step.js');

type ClaimCap = NonNullable<Parameters<typeof commitSlotClaim>[5]>['machineCap'];

const ready = (slot: string, machine: string) => ({
  slot,
  machine,
  lifecycle: 'ready',
  phase: null,
  agent: 'idle',
  current_run_id: null,
  slot_epoch: 1,
});
const runs: Record<string, Pick<Run, 'status' | 'engineState'>> = {};
const claim = (slot: string, runId: string, machineCap?: ClaimCap) => {
  runs[runId] = { status: 'slot-finding' };
  return commitSlotClaim(
    slot,
    runId,
    0,
    'preparing',
    undefined,
    machineCap ? { machineCap } : undefined,
    {
      runLookup: (id) => runs[id],
    },
  );
};
const cap = {
  machine: 'overflow',
  maxConcurrentRuns: 1,
  slotIds: ['overflow-1', 'overflow-2', 'overflow-3'],
};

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
  await claim('mini-1', 'run-c', { machine: 'mini', maxConcurrentRuns: 1, slotIds: ['mini-1'] });
  await claim('overflow-2', 'run-b2');
  assert.equal((await state.readSlotRow('overflow-2'))?.current_run_id, 'run-b2');
});

test('the cap counts rows by pool membership with the fleet reading of legacy lifecycles', async () => {
  for (const [label, busyRow] of [
    // A claim-created row carries ownership only, no machine.
    [
      'claim-created row',
      {
        slot: 'overflow-1',
        lifecycle: 'busy',
        phase: 'preparing',
        current_run_id: 'run-x',
        slot_epoch: 1,
      },
    ],
    // An old-format row: no phase key, legacy lifecycle the fleet maps to busy.
    [
      'legacy row',
      { slot: 'overflow-1', machine: 'overflow', lifecycle: 'working', current_run_id: 'run-x' },
    ],
  ] as const) {
    await writeFile(
      state.statusFile,
      JSON.stringify({ slots: [busyRow, ready('overflow-2', 'overflow')] }),
    );
    await assert.rejects(claim('overflow-2', `run-${label}`, cap), /max_concurrent_runs 1/, label);
  }
});

test('a claim takes its machine cap from the pools, unless the run is pinned', () => {
  const pool = (
    machine: string,
    ids: string[],
    dispatch?: { maxConcurrentRuns: number },
  ): PoolConfig => ({
    machine,
    project: 'proof-farm',
    platform: 'cli',
    os: 'macos',
    host: 'localhost',
    sshUser: 'me',
    ...(dispatch ? { dispatch } : {}),
    slots: ids.map((id) => ({
      id,
      enabled: true,
      mode: 'dispatch',
      project: 'proof-farm',
      repo: `/r/${id}`,
      session: id,
    })),
  });
  const pools = [
    pool('overflow', ['overflow-1'], { maxConcurrentRuns: 1 }),
    pool('mini', ['mini-1']),
  ];
  const automatic = { requestedSlotId: null, allowedSlots: null };
  assert.deepEqual(machineRunCapForClaim(automatic, pools, 'overflow-1'), {
    machine: 'overflow',
    maxConcurrentRuns: 1,
    slotIds: ['overflow-1'],
  });
  assert.equal(machineRunCapForClaim(automatic, pools, 'mini-1'), undefined, 'no policy');
  assert.equal(
    machineRunCapForClaim(
      { requestedSlotId: 'overflow-1', allowedSlots: null },
      pools,
      'overflow-1',
    ),
    undefined,
    'an operator pin bypasses the cap',
  );
});
