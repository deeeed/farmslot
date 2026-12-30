// The orphan pass on a real status file and credential store. Each held slot's cleanup runs the
// real native ownership check before it releases the row.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { CredentialStoreRuntime, CredentialStoreWriter } from '@farmslot/credential-store';
import type { Run } from '@farmslot/protocol';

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
const { makeRun } = await import('../methods/run/test-fixtures.js');
const { assertNativeRunOwner } = await import('../security/native-worker-owner.js');
const { runWithSessionOriginator } = await import('../security/work-originator.js');
const { reconcileOrphanedSlots } = await import('./recovery.js');
type Deps = Parameters<typeof reconcileOrphanedSlots>[0];

const nativeRun = (id: string, slotId: string, ownerId: string): Run => ({
  ...makeRun({ id, slotId, status: 'done' }),
  transport: 'native',
  nativeOwnerPrincipalId: ownerId,
  agentContexts: [
    {
      id: 'primary',
      role: 'primary',
      label: 'Worker',
      status: 'working',
      slotId,
      runId: id,
      nativeSession: {
        sessionId: `session-${id}`,
        leaseId: 'lease',
        commandId: 'command',
        ownerPrincipalId: ownerId,
        executionNodeId: 'local',
      },
    },
  ],
});

/** `cleanup` runs before a retried slot is released; the default never checks ownership itself. */
async function fixture(
  runs: Run[],
  cleanup: (run: Run) => void = () => {},
  row: { lifecycle: string; phase: string; [field: string]: unknown } = {
    lifecycle: 'held',
    phase: 'occupied',
  },
): Promise<Deps> {
  await writeFile(
    state.statusFile,
    JSON.stringify({
      slots: runs.map((run) => ({
        slot: run.slotId,
        ...row,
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
        lifecycle: row.lifecycle,
        phase: row.phase,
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
  const deps = await fixture([foreign, owned]);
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

test('a terminal run’s busy slot is not reset while a foreign worker still holds it', async () => {
  const foreign = nativeRun('run-foreign', 'slot-1', stranger.id);
  const owned = nativeRun('run-owned', 'slot-2', owner.id);
  const busy = { lifecycle: 'busy', phase: 'working' };
  await reconcileOrphanedSlots(await fixture([foreign, owned], undefined, busy));
  assert.equal(await lifecycle('slot-1'), 'busy');
  assert.equal(await lifecycle('slot-2'), 'ready');

  // Once that worker is closed nothing is left to protect, and the orphan is reset.
  const [context] = foreign.agentContexts!;
  const closed: Run = {
    ...foreign,
    agentContexts: [
      {
        ...context,
        nativeSession: { ...context.nativeSession!, closedAt: new Date().toISOString() },
      },
    ],
  };
  await reconcileOrphanedSlots(await fixture([closed], undefined, busy));
  assert.equal(await lifecycle('slot-1'), 'ready');
});

test('a refusal raised by the cleanup itself keeps the slot and the pass going', async () => {
  const runs = [
    nativeRun('run-late', 'slot-1', owner.id),
    nativeRun('run-owned', 'slot-2', owner.id),
  ];
  const deps = await fixture(runs, (run) => {
    if (run.id === 'run-late')
      assertNativeRunOwner({ ...run, nativeOwnerPrincipalId: stranger.id });
  });
  await reconcileOrphanedSlots(deps);
  assert.equal(await lifecycle('slot-1'), 'held');
  assert.equal(await lifecycle('slot-2'), 'ready');
});

test('a cleanup failure that is not an ownership refusal still ends the pass', async () => {
  const deps = await fixture([nativeRun('run-broken', 'slot-1', owner.id)], () => {
    throw new Error('disk detached');
  });
  await assert.rejects(reconcileOrphanedSlots(deps), /disk detached/);
  assert.equal(await lifecycle('slot-1'), 'held');
});
