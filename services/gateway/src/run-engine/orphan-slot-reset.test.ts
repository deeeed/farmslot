import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import '../runtime/mock-pty.test-support.js';

import { slotClaimBlockedByRelease } from '../dispatch/slot-scoring/claims.js';
import { NodeExecUnconfirmedError } from '../fleet/node-rpc.js';

const deviceClaims = await import('../fleet/slot-device-claims.js');
let onFreeDevice: (
  slotId: string,
  owner: string | null,
  owns: (row: Row) => boolean,
) => void = () => {};
mock.module('../fleet/slot-device-claims.js', {
  namedExports: {
    ...deviceClaims,
    releaseSlotDeviceClaims: async (
      slotId: string,
      owner: string | null,
      { owns }: { owns: (row: Row) => boolean },
    ) => {
      onFreeDevice(slotId, owner, owns);
      return null;
    },
  },
});
const { orphanedSlotRestoresSettled } = await import('./orphan-slot-reset.js');
const { reconcileOrphanedSlots } = await import('./recovery.js');
const { isTerminalTeardownInFlight } = await import('./terminal-teardown-registry.js');

type Collaborators = Parameters<typeof reconcileOrphanedSlots>[0];
type Row = Record<string, unknown>;
type FleetSlot = Awaited<ReturnType<Collaborators['loadFleetStatus']>>['slots'][number];
type Restore = NonNullable<Collaborators['restoreLeftoverBlindTrialGit']>;

/** Two terminal owners' slots, kept as rows the collaborators read and write conditionally. */
function orphanFleet(restore: Restore) {
  const rows = new Map<string, Row & Pick<FleetSlot, 'lifecycle' | 'phase'>>([
    ['slot-a', { lifecycle: 'busy', phase: 'working', current_run_id: 'trial-a' }],
    ['slot-b', { lifecycle: 'busy', phase: 'working', current_run_id: 'run-b' }],
  ]);
  const write = async (slotId: string, predicate: (row: Row) => boolean, fields: Row) => {
    const row = rows.get(slotId);
    if (!row || !predicate(row)) return false;
    rows.set(slotId, { ...row, ...fields });
    return true;
  };
  const deps: Collaborators = {
    listRuns: () => ({ runs: [] }),
    loadFleetStatus: async () => ({
      slots: [...rows].map(([slot, row]) => ({ slot, lifecycle: row.lifecycle, phase: row.phase })),
    }),
    isTerminalTeardownInFlight,
    readSlotField: async (slotId, field) => rows.get(slotId)?.[field] ?? null,
    getRun: () => undefined,
    updateRun: () => assert.fail('no run update expected'),
    resetSlot: async () => assert.fail('only conditional resets expected'),
    resetSlotIf: (slotId, predicate) =>
      write(slotId, predicate, {
        lifecycle: 'ready',
        phase: null,
        current_run_id: null,
        cleanup_release_token: null,
        releasing_since: null,
        release_gateway_instance: null,
      }),
    restoreLeftoverBlindTrialGit: restore,
    updateSlotStatusIf: write,
    broadcast: () => {},
    retryOccupiedRunSlot: async () => assert.fail('no held slot expected'),
    resumeInterruptedRecovery: () => assert.fail('no recovery expected'),
  };
  return { rows, deps };
}

test('an orphan reset frees the simulator behind its fence, before the slot is ready', async (t) => {
  const { rows, deps } = orphanFleet(async () => true);
  const freed: string[] = [];
  onFreeDevice = (slotId, owner, owns) => {
    const row: Row = rows.get(slotId) ?? {};
    assert.equal(owns(row), true);
    assert.equal(row.phase, 'releasing');
    freed.push(`${slotId} ${owner}`);
  };
  t.after(() => (onFreeDevice = () => {}));
  await reconcileOrphanedSlots(deps);
  await orphanedSlotRestoresSettled();
  assert.deepEqual(freed.sort(), ['slot-a trial-a', 'slot-b run-b']);
  assert.equal(rows.get('slot-a')?.lifecycle, 'ready');
});

test('a paused orphan restore keeps its slot fenced from claims while other slots reset', async () => {
  let release: (restored: boolean) => void = () => assert.fail('restore not started');
  const restores: string[] = [];
  const { rows, deps } = orphanFleet(async (slotId, stillOwned, released) => {
    restores.push(slotId);
    assert.equal(stillOwned(rows.get(slotId) ?? {}), true, 'the restore runs under its fence');
    if (slotId === 'slot-b') return true;
    assert.deepEqual(released, ['trial-a']);
    return new Promise<boolean>((resolve) => (release = resolve));
  });
  await reconcileOrphanedSlots(deps);
  assert.equal(rows.get('slot-b')?.lifecycle, 'ready', 'the pass does not wait for slot-a');
  assert.equal(rows.get('slot-a')?.phase, 'releasing');
  assert.equal(
    slotClaimBlockedByRelease(rows.get('slot-a') ?? {}),
    'releasing',
    'claims are refused',
  );
  await reconcileOrphanedSlots(deps);
  assert.deepEqual(restores, ['slot-a', 'slot-b'], 'a second pass leaves the restore alone');
  release(true);
  await orphanedSlotRestoresSettled();
  assert.equal(rows.get('slot-a')?.lifecycle, 'ready');
  assert.equal(isTerminalTeardownInFlight('slot-a'), false);
});

test('a failed orphan restore reopens the slot as observed for the next pass', async () => {
  let restored = false;
  const { rows, deps } = orphanFleet(async () => restored);
  rows.delete('slot-b');
  await reconcileOrphanedSlots(deps);
  await orphanedSlotRestoresSettled();
  assert.deepEqual(
    rows.get('slot-a'),
    {
      lifecycle: 'busy',
      phase: 'working',
      current_run_id: 'trial-a',
      cleanup_release_token: null,
      releasing_since: null,
      release_gateway_instance: null,
    },
    'not ready, and no fence left behind',
  );
  restored = true;
  await reconcileOrphanedSlots(deps);
  await orphanedSlotRestoresSettled();
  assert.equal(rows.get('slot-a')?.lifecycle, 'ready');
});

test('an orphan restore whose fence is taken over never resets the slot', async () => {
  const { rows, deps } = orphanFleet(async (slotId, stillOwned) => {
    const row = rows.get(slotId);
    assert.ok(row);
    rows.set(slotId, { ...row, cleanup_release_token: 'operator-release' });
    return stillOwned(rows.get(slotId) ?? {});
  });
  rows.delete('slot-b');
  await reconcileOrphanedSlots(deps);
  await orphanedSlotRestoresSettled();
  assert.equal(rows.get('slot-a')?.cleanup_release_token, 'operator-release');
  assert.equal(rows.get('slot-a')?.phase, 'releasing', 'left to the release that took it');
});

test('an orphan restore with an unconfirmed node outcome keeps its fence', async () => {
  const { rows, deps } = orphanFleet(async () => {
    throw new NodeExecUnconfirmedError('node', 'restore', 'disconnected');
  });
  rows.delete('slot-b');
  await reconcileOrphanedSlots(deps);
  await orphanedSlotRestoresSettled();
  // The node may still be moving Git: a reconnect must not claim the slot.
  assert.equal(rows.get('slot-a')?.phase, 'releasing');
  assert.equal(slotClaimBlockedByRelease(rows.get('slot-a') ?? {}), 'releasing');
});
