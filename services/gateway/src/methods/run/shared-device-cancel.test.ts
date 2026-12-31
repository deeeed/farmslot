// Two worktree slots of one laptop pool share one simulator. Real runs, the real pool file, lease
// registry and `run.cancel` path; only the simulator itself is modelled.
process.env.NODE_TEST_CONTEXT = '1';

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import type { Run } from '@farmslot/protocol';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'shared-device-cancel-')));
const pools = path.join(root, 'pool');
const projects = path.join(root, 'projects');
process.env.FARMSLOT_HOME = path.join(root, 'home');
process.env.FARMSLOT_POOL_DIR = pools;
process.env.FARMSLOT_PROJECTS_DIR = projects;
const slot = (id: string, port: number) => {
  mkdirSync(path.join(root, id), { recursive: true });
  return {
    id,
    repo: path.join(root, id),
    session: `${path.basename(root)}-${id}`,
    resources: { 'ios-sim': { $shared: 'ios-sim-1' }, 'dev-server': { metro_port: port } },
  };
};
mkdirSync(pools);
mkdirSync(path.join(projects, 'pack'), { recursive: true });

const { DEVICE, POLICY, acquireShared, sharedFixture } =
  await import('../../runtime-capabilities/shared-devices/fixture.test-support.js');
writeFileSync(
  path.join(pools, 'm.json'),
  JSON.stringify({
    machine: 'm',
    host: 'localhost',
    ssh_user: 'u',
    platform: 'ios',
    project: 'pack',
    shared_resources: {
      'ios-sim-1': {
        identity: DEVICE.identity,
        meta: { kind: 'simulator', platform: 'ios', dedicated: true },
        isolation: POLICY.id,
      },
    },
    slots: [slot('slot-a', 8081), slot('slot-b', 8082), slot('slot-c', 8083)],
  }),
);
// The project file names the policy by its key.
const { id: policyId, ...policy } = POLICY;
writeFileSync(
  path.join(projects, 'pack', 'project.json'),
  JSON.stringify({ name: 'pack', isolation_policies: { [policyId]: policy } }),
);

await import('../../runtime/mock-pty.test-support.js');
const { loadSlotVars } = await import('../../core/config.js');
const { createRun, deleteRun, getRun, updateRun } = await import('../../runs/store.js');
await import('../runtime-capabilities.js');
const { registerRuntimeCapabilityRegistry } =
  await import('../../runtime-capabilities/registry-handle.js');
const { runCancel } = await import('./lifecycle-control.js');

after(() => rmSync(root, { recursive: true, force: true }));

function slotRun(t: test.TestContext, slotId: string): Run {
  const run = createRun({
    flowType: 'fix-bug',
    project: 'pack',
    ticketOrPr: `LEASE-${slotId}`,
    slotId,
  });
  updateRun(run.id, { status: 'monitoring', steps: [{ name: 'monitor', status: 'running' }] });
  t.after(async () => {
    if (!getRun(run.id)) return;
    updateRun(run.id, { status: 'cancelled', completedAt: new Date().toISOString() });
    await deleteRun(run.id);
  });
  return run;
}

test('cancelling runs in two worktree slots passes the shared simulator down the line', async (t) => {
  for (const id of ['slot-a', 'slot-b'])
    assert.equal(
      (await loadSlotVars(id)).sharedDevices?.[0]?.physicalId,
      DEVICE.physicalId,
      `${id} borrows the one simulator the pool declares`,
    );
  const fx = await sharedFixture(t);
  const registry = fx.open();
  registerRuntimeCapabilityRegistry(registry);
  const [a, b, c] = ['slot-a', 'slot-b', 'slot-c'].map((id) => slotRun(t, id));
  const waiting = async () =>
    (await registry.snapshot()).leases
      .filter((lease) => lease.state === 'queued')
      .map((lease) => lease.owner.runId);

  assert.equal((await acquireShared(registry, 'slot-a', a!.id)).ok, true);
  assert.equal((await acquireShared(registry, 'slot-b', b!.id, true)).ok, false);
  assert.equal((await acquireShared(registry, 'slot-c', c!.id, true)).ok, false);
  assert.deepEqual(await waiting(), [b!.id, c!.id]);

  // The holder is cancelled: the slot that asked first gets the simulator, not the last one.
  assert.equal((await runCancel({ runId: a!.id })).run.status, 'cancelled');
  assert.deepEqual(await waiting(), [c!.id]);
  assert.equal((await acquireShared(registry, 'slot-b', b!.id)).ok, true);

  assert.equal((await runCancel({ runId: b!.id })).run.status, 'cancelled');
  assert.deepEqual(await waiting(), []);
  assert.equal((await acquireShared(registry, 'slot-c', c!.id)).ok, true);
  assert.deepEqual(
    fx.device.installs.map((install) => install.runId),
    [a!.id, b!.id, c!.id],
  );
  assert.deepEqual(fx.device.exposures, [], 'no slot saw another slot’s app data');
});
