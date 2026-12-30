// The orphan pass on a real status file and credential store. Each held slot's cleanup runs the
// real native ownership check before it releases the row.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { CredentialStoreRuntime, CredentialStoreWriter } from '@farmslot/credential-store';
import type { Run } from '@farmslot/protocol';

import { makeRun } from '../methods/run/test-fixtures.js';

const root = await mkdtemp(path.join(os.tmpdir(), 'orphan-foreign-owner-'));
for (const dir of ['scripts', 'services/gateway', 'pool', 'projects', 'runs', 'home'])
  await mkdir(path.join(root, dir), { recursive: true });
await writeFile(path.join(root, 'CLAUDE.md'), '# Foreign owner fixture\n');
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

const writer = new CredentialStoreWriter(
  new CredentialStoreRuntime({ FARMSLOT_HOME: process.env.FARMSLOT_HOME }),
);
const admin = [{ role: 'admin' as const, scope: { kind: 'global' as const } }];
const owner = writer.createPrincipal({ type: 'service', displayName: 'Runner owner' }, admin);
const stranger = writer.createPrincipal({ type: 'service', displayName: 'Stranger' }, admin);
const node = writer.createPrincipal(
  { type: 'node', displayName: 'Node', machine: 'remote', nativeOwnerPrincipalId: owner.id },
  [],
);
process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = owner.id;

const state = await import('../core/state.js');
const { assertNativeRunOwner } = await import('../security/native-worker-owner.js');
const { runWithSessionOriginator } = await import('../security/work-originator.js');
const { reconcileOrphanedSlots } = await import('./recovery.js');
type Deps = Parameters<typeof reconcileOrphanedSlots>[0];

const nativeRun = (id: string, slotId: string, ownerId: string): Run => ({
  ...makeRun({ id, slotId, status: 'done' }),
  transport: 'native',
  nativeOwnerPrincipalId: ownerId,
});

async function fixture(runs: Run[], cleanup: (run: Run) => void): Promise<Deps> {
  await writeFile(
    state.statusFile,
    JSON.stringify({
      slots: runs.map((run) => ({
        slot: run.slotId,
        lifecycle: 'held',
        phase: 'occupied',
        slot_epoch: 1,
        current_run_id: run.id,
      })),
    }),
  );
  return {
    listRuns: () => ({ runs: [] }),
    loadFleetStatus: async () => ({
      slots: runs.map((run) => ({
        slot: run.slotId!,
        lifecycle: 'held',
        phase: 'occupied',
        slotEpoch: 1,
        currentRunId: run.id,
      })),
    }),
    isTerminalTeardownInFlight: () => false,
    readSlotField: state.readSlotField,
    getRun: (id) => runs.find((run) => run.id === id),
    updateRun: () => {},
    resetSlot: state.resetSlot,
    resetSlotIf: state.resetSlotIf,
    updateSlotStatusIf: state.updateSlotStatusIf,
    broadcast: () => {},
    retryOccupiedRunSlot: async (slotId) => {
      const run = runs.find((candidate) => candidate.slotId === slotId)!;
      cleanup(run);
      return state.resetSlotIf(slotId, (row) => row.current_run_id === run.id);
    },
    resumeInterruptedRecovery: () => {},
    absentExecutionNode: async () => null,
  };
}

const lifecycle = async (slot: string) => (await state.readSlotRow(slot))?.lifecycle;

test('a node reconnect cleans up the owner’s slot and leaves a foreign one to its owner', async (t) => {
  const foreign = nativeRun('run-foreign', 'slot-1', stranger.id);
  const owned = nativeRun('run-owned', 'slot-2', owner.id);
  const logged = t.mock.method(console, 'log', () => {});
  const deps = await fixture([foreign, owned], assertNativeRunOwner);
  await runWithSessionOriginator(node, () => reconcileOrphanedSlots(deps));

  assert.equal(await lifecycle('slot-1'), 'held', 'a foreign worker is never released');
  assert.equal(await lifecycle('slot-2'), 'ready', 'the pass goes on past the foreign slot');
  assert.equal(
    logged.mock.calls.filter(({ arguments: [line] }) =>
      /reconcile: slot-1 left to its owner; Native execution requires/.test(String(line)),
    ).length,
    1,
  );
  // The checks themselves are unchanged: the node still cannot act on either worker.
  runWithSessionOriginator(node, () => {
    assert.throws(() => assertNativeRunOwner(owned), /belongs to another principal/);
    assert.throws(() => assertNativeRunOwner(foreign), /belongs to another principal/);
  });
});

test('a cleanup failure that is not an ownership refusal still ends the pass', async () => {
  const deps = await fixture([nativeRun('run-broken', 'slot-1', owner.id)], () => {
    throw new Error('disk detached');
  });
  await assert.rejects(reconcileOrphanedSlots(deps), /disk detached/);
  assert.equal(await lifecycle('slot-1'), 'held');
});
