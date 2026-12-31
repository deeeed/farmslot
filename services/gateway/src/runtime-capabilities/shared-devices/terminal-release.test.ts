// Two or more worktree slots on one laptop share one simulator: whatever way a run ends (failure,
// cancel, slot reset), its hold or its place in line goes, and the next run in line is served.
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import type { RuntimeCapabilityRegistry } from '../registry.js';

import {
  acquireShared,
  DEVICE,
  POLICY,
  sharedEntry,
  sharedFixture,
} from './fixture.test-support.js';

const FLEET_TOKEN = {
  id: 'fleet-token',
  access: 'exclusive' as const,
  kind: 'device' as const,
  scope: 'fleet' as const,
};

async function reservedFor(registry: RuntimeCapabilityRegistry): Promise<string[]> {
  return (await registry.snapshot()).leases
    .filter((lease) => lease.state === 'acquiring' && lease.wait)
    .map((lease) => lease.owner.runId);
}

type End = (registry: RuntimeCapabilityRegistry, slotId: string, runId: string) => Promise<unknown>;
const ENDS: Record<string, End> = {
  // The engine's one path for a done, failed or cancelled run.
  'a terminal run': (registry, slotId, runId) => registry.releaseRunTerminal(slotId, runId),
  'a slot reset': (registry, slotId) => registry.releaseSlot(slotId),
  'an occupied workspace': (registry, slotId, runId) => registry.releaseOwnership(slotId, runId),
};

for (const [name, end] of Object.entries(ENDS)) {
  if (name !== 'an occupied workspace')
    test(`${name} hands the shared simulator to the runs waiting for it, in order`, async (t) => {
      const fx = await sharedFixture(t);
      const registry = fx.open();
      assert.equal((await acquireShared(registry, 'slot-a', 'run-a')).ok, true);
      assert.equal((await acquireShared(registry, 'slot-b', 'run-b', true)).ok, false);
      assert.equal((await acquireShared(registry, 'slot-c', 'run-c', true)).ok, false);
      await end(registry, 'slot-a', 'run-a');
      assert.deepEqual(await reservedFor(registry), ['run-b']);
      assert.equal((await acquireShared(registry, 'slot-b', 'run-b')).ok, true);
      await end(registry, 'slot-b', 'run-b');
      assert.deepEqual(await reservedFor(registry), ['run-c']);
      assert.equal((await acquireShared(registry, 'slot-c', 'run-c')).ok, true);
      assert.deepEqual(
        fx.device.installs.map((install) => install.runId),
        ['run-a', 'run-b', 'run-c'],
      );
      assert.deepEqual(fx.device.exposures, []);
    });

  test(`${name} waiting at the head of the queue does not strand the runs behind it`, async (t) => {
    const { registry, take } = await blockedHead(t);
    assert.deepEqual(await reservedFor(registry), [], 'the blocked head holds the line (FIFO)');
    await end(registry, 'slot-b', 'run-b');
    assert.deepEqual(await reservedFor(registry), ['run-c'], 'run-c is served');
    assert.equal((await take('slot-c', 'sim-app', 'run-c')).ok, true);
  });
}

/** The device is free, but run-b, first in line, also needs a token run-z holds. */
async function blockedHead(t: TestContext) {
  const fx = await sharedFixture(t);
  const device = sharedEntry();
  const cost = (resources: (typeof device)['cost']['resources']) => ({
    class: 'low' as const,
    resources,
  });
  const registry = fx.open(undefined, {
    catalogForSlot: async (slotId) => ({
      slotId,
      project: 'pack',
      machine: 'm',
      capabilities: [
        device,
        { ...sharedEntry('dual'), cost: cost([...device.cost.resources, FLEET_TOKEN]) },
        { ...sharedEntry('token'), cost: cost([FLEET_TOKEN]) },
      ],
      sharedDevice: { device: DEVICE, policy: POLICY, metroPort: 8081 },
    }),
  });
  const take = (slotId: string, capabilityId: string, ownerRunId: string, queue = false) =>
    registry.acquire({
      slotId,
      capabilityId,
      ownerRunId,
      proofRequirement: { capabilityId, reason: 'proof', mode: 'state' },
      ...(queue ? { queueOnConflict: true } : {}),
    });
  assert.equal((await take('slot-a', 'sim-app', 'run-a')).ok, true);
  assert.equal((await take('slot-b', 'dual', 'run-b', true)).ok, false);
  assert.equal((await take('slot-c', 'sim-app', 'run-c', true)).ok, false);
  assert.equal((await take('slot-z', 'token', 'run-z')).ok, true);
  await registry.releaseRunTerminal('slot-a', 'run-a');
  return { registry, take };
}
