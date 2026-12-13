import assert from 'node:assert/strict';
import { mock, test, type TestContext } from 'node:test';

import { WebSocket } from 'ws';

import type { FleetStatus, PoolConfig, Principal, Run, RunStatus } from '@farmslot/protocol';

import { registerNode, unregisterByWs } from '../fleet/machine-registry.js';
import { handleNodeResponse } from '../fleet/node-rpc.js';
import { acceptNodeStorage, bindSlotCheckouts, watchNodeStorage } from '../fleet/slot-storage.js';
import { createRun, deleteRun, getRun, updateRun, updateRunStep } from '../runs/store.js';
import { assertNativeRunOwner } from '../security/native-worker-owner.js';
import { runWithSessionOriginator } from '../security/work-originator.js';

import {
  failRunIfStorageLost,
  startSlotStorageReactions,
  type StorageLossEngine,
} from './slot-storage-loss.js';

const REPO = '/Volumes/disk/loss-slot';
const lost = {
  unavailable: [{ path: REPO, volume: '/Volumes/disk', error: 'Storage unavailable: gone' }],
};

function fixture(t: TestContext, status: RunStatus) {
  const warn = mock.method(console, 'warn', () => {});
  bindSlotCheckouts([
    {
      machine: 'far',
      host: 'far.invalid',
      platform: 'cli',
      project: 'proof',
      slots: [{ id: 'loss-slot', repo: REPO }],
    } as PoolConfig,
  ]);
  const run = createRun({
    flowType: 'dev',
    mode: 'interactive',
    project: 'example-mobile-farm',
    ticketOrPr: `STORAGE-LOSS-${status}`,
    slotId: 'loss-slot',
  });
  updateRunStep(run.id, 'monitor', { status: 'running' });
  updateRun(run.id, { status });
  const stopped: string[] = [];
  const failures: Array<{ id: string; reason: string }> = [];
  const engine: StorageLossEngine = {
    stopLoop: (runId) => void stopped.push(runId),
    fail: async (failed: Run, reason) => {
      failures.push({ id: failed.id, reason });
      updateRun(failed.id, { status: 'failed', error: reason });
    },
  };
  let stopReactions = () => {};
  const react = () => {
    stopReactions = startSlotStorageReactions(engine, async () => assert.fail('nothing came back'));
  };
  t.after(async () => {
    stopReactions();
    acceptNodeStorage('far', { unavailable: [] });
    bindSlotCheckouts([]);
    warn.mock.restore();
    updateRun(run.id, { status: 'cancelled' });
    await deleteRun(run.id);
  });
  return { run, engine, react, stopped, failures };
}

const settled = () => new Promise((resolve) => setImmediate(resolve));
/** Reactions load modules on demand, which takes any number of turns. */
async function until(reached: () => boolean): Promise<void> {
  for (const deadline = Date.now() + 2_000; !reached() && Date.now() < deadline; ) await settled();
}

test('a run using the checkout fails with the volume as its reason', async (t) => {
  const { run, react, stopped, failures } = fixture(t, 'monitoring');
  react();
  acceptNodeStorage('far', lost);
  await settled();
  assert.deepEqual(stopped, [run.id]);
  assert.deepEqual(failures, [{ id: run.id, reason: 'Storage unavailable: gone' }]);
  const steps = getRun(run.id)!.steps;
  const monitor = steps.find((step) => step.name === 'monitor')!;
  assert.equal(monitor.status, 'failed');
  assert.equal(monitor.detail, 'Storage unavailable: gone');
  assert.ok(steps.every((step) => step.status !== 'pending' && step.status !== 'running'));
});

test('a run waiting for a person or for CI outlives the outage', async (t) => {
  for (const status of ['human-gating', 'ci-watching', 'paused'] as const)
    await t.test(status, async (t) => {
      const { run, react, failures } = fixture(t, status);
      react();
      acceptNodeStorage('far', lost);
      await settled();
      assert.deepEqual(failures, []);
      assert.equal(getRun(run.id)!.status, status);
    });
});

test('a failing step takes the volume as its reason only while the volume is away', async (t) => {
  const { run, engine, failures } = fixture(t, 'preparing');
  const superseded = () => false;
  assert.equal(await failRunIfStorageLost(run.id, engine, superseded), false);
  acceptNodeStorage('far', lost);
  assert.equal(await failRunIfStorageLost(run.id, engine, () => true), true);
  assert.deepEqual(failures, [], 'An operator action that settled the run first stands');
  assert.equal(await failRunIfStorageLost(run.id, engine, superseded), true);
  assert.equal(failures.length, 1);
});

const DISKS = { 'disk-a': '/Volumes/a/slot', 'disk-b': '/Volumes/b/slot' };
type DiskSlot = keyof typeof DISKS;
const away = (...slots: DiskSlot[]) =>
  acceptNodeStorage('far', {
    unavailable: slots.map((slot) => ({
      path: DISKS[slot],
      volume: DISKS[slot].replace('/slot', ''),
      error: `Storage unavailable: ${slot}`,
    })),
  });

/** Two monitoring runs, each on a slot of its own disk. */
function twoDisks(
  t: TestContext,
  fail: (run: Run) => Promise<void>,
  nativeOwnerPrincipalId?: string,
) {
  const warn = mock.method(console, 'warn', () => {});
  const ids = Object.keys(DISKS) as DiskSlot[];
  const pool: PoolConfig = {
    machine: 'far',
    host: 'far.invalid',
    sshUser: 'proof',
    platform: 'cli',
    os: 'darwin',
    project: 'proof',
    slots: ids.map((id) => ({
      id,
      repo: DISKS[id],
      enabled: true,
      mode: 'dispatch',
      project: 'proof',
      session: id,
    })),
  };
  bindSlotCheckouts([pool]);
  const runs = ids.map((slotId) => {
    const run = createRun(
      {
        flowType: 'dev',
        project: 'proof',
        ticketOrPr: `STORAGE-${slotId}`,
        slotId,
        transport: nativeOwnerPrincipalId ? 'native' : 'tmux',
      },
      { nativeOwnerPrincipalId },
    );
    return updateRun(run.id, { status: 'monitoring' });
  });
  const cleaned: string[] = [];
  t.mock.module('../run-lifecycle/stale-hold-reclaim.js', {
    namedExports: {
      reconcileOccupiedHold: async (slotId: string) => void cleaned.push(slotId),
    },
  });
  const failed: string[] = [];
  const fleet: FleetStatus = {
    checkedAt: '',
    slots: [],
    summary: {
      total: 0,
      ready: 0,
      busy: 0,
      held: 0,
      manual: 0,
      disabled: 0,
      blocked: 0,
      warmCount: 0,
    },
  };
  let probes = 0;
  const stop = startSlotStorageReactions(
    {
      stopLoop: () => {},
      fail: async (run, reason) => {
        updateRun(run.id, { status: 'failed', error: reason });
        failed.push(run.slotId!);
        await fail(run);
      },
    },
    async () => {
      probes++;
      return { fleet };
    },
  );
  t.after(async () => {
    stop();
    away();
    bindSlotCheckouts([]);
    warn.mock.restore();
    for (const { id } of runs) {
      updateRun(id, { status: 'cancelled' });
      await deleteRun(id);
    }
  });
  return { runs, failed, cleaned, probes: () => probes };
}

test('a slow cleanup on one slot delays neither the loss nor the return of another', async (t) => {
  let unstick = () => {};
  const stuck = new Promise<void>((resolve) => (unstick = resolve));
  const { failed, cleaned, probes } = twoDisks(t, (run) =>
    run.slotId === 'disk-a' ? stuck : Promise.resolve(),
  );
  away('disk-a');
  await settled();
  away('disk-a', 'disk-b');
  await until(() => failed.length === 2);
  assert.deepEqual(failed, ['disk-a', 'disk-b']);

  away();
  await until(() => probes() === 1);
  assert.deepEqual(cleaned, ['disk-b'], 'disk-a still waits for its own worker to stop');
  assert.equal(probes(), 1, 'disk-b is probed without waiting for disk-a');

  unstick();
  await until(() => probes() === 2);
  assert.deepEqual(cleaned, ['disk-b', 'disk-a']);
  assert.equal(probes(), 2);
});

test('a loss stands when the disk is back first, unless the run was replayed', async (t) => {
  const { runs, failed } = twoDisks(t, async () => {});
  away('disk-a', 'disk-b');
  away();
  updateRun(runs[1]!.id, { engineState: { ...runs[1]!.engineState, generation: 7 } });
  await settled();
  assert.deepEqual(failed, ['disk-a']);
  assert.equal(getRun(runs[0]!.id)!.error, 'Storage unavailable: disk-a');
  assert.equal(getRun(runs[1]!.id)!.status, 'monitoring');
});

test("a node's reconnect stops a native run as its recorded owner", async (t) => {
  const configured = process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
  process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = 'native-owner';
  const socket: WebSocket = Object.create(WebSocket.prototype, {
    readyState: { value: WebSocket.OPEN },
  });
  t.mock.method(socket, 'send', (frame: string) => {
    const unavailable = [{ path: DISKS['disk-a'], volume: '/Volumes/a', error: 'gone' }];
    const { id } = JSON.parse(frame) as { id: string };
    setImmediate(() => handleNodeResponse(id, true, { unavailable }, undefined, undefined, socket));
  });
  t.after(() => {
    unregisterByWs(socket);
    if (configured === undefined) delete process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
    else process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = configured;
  });
  const stops: string[] = [];
  twoDisks(
    t,
    async (run) => {
      // The check every native worker stop starts with.
      try {
        assertNativeRunOwner(run);
        stops.push('allowed');
      } catch (error) {
        stops.push((error as Error).message);
      }
    },
    'native-owner',
  );
  registerNode('far', 1, socket, undefined, undefined, undefined, undefined, undefined, undefined, {
    storage: 1,
  });
  const node: Principal = {
    id: 'node-far',
    subject: { type: 'node', displayName: 'far', machine: 'far' },
    roles: [],
  };
  // node.connect asks for the volumes inside the node's own authenticated request.
  await runWithSessionOriginator(node, () => watchNodeStorage('far'));
  await until(() => stops.length > 0);
  assert.deepEqual(stops, ['allowed']);
});
