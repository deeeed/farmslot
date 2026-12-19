// The store while a device lock holder and a registry mutation both write it: neither may undo the
// other, whatever order their writes land in and whichever of them fails.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type { RuntimeCapabilityRegistry } from '../registry.js';
import {
  acquireShared,
  CrashingStore,
  DEVICE,
  type DeviceModel,
} from '../shared-devices/fixture.test-support.js';
import { latestHandoff, openWindows } from '../shared-devices/windows.js';
import { RuntimeCapabilityStore, type RuntimeCapabilityStoreSnapshot } from '../store.js';

import { controlled, gate, install, twoDevices } from './device-locks.test-support.js';

/** A store whose next write can be held back, or fail. */
class SteeredStore extends RuntimeCapabilityStore {
  nextHeld: ReturnType<typeof gate> | undefined;
  failNext = false;
  override async replace(snapshot: RuntimeCapabilityStoreSnapshot): Promise<void> {
    const held = this.nextHeld;
    this.nextHeld = undefined;
    await held?.pass();
    if (this.failNext) {
      this.failNext = false;
      throw new Error('disk full');
    }
    await super.replace(snapshot);
  }
}

test('a boot that outlasts a whole install does not write the old window back', async (t) => {
  const fx = await twoDevices(t);
  const registry = fx.open();
  const window = await controlled(registry);
  const admitting = fx.hold('endpoint-bound');
  const result = install(registry, window.id, async () => {
    fx.device.install('run-a');
    return { ok: true };
  });
  await admitting.arrival;
  // Copied the store with the window still `installing`.
  const booting = fx.hold('slot-c:sim-app.acquire');
  const elsewhere = acquireShared(registry, 'slot-c', 'run-c');
  await booting.arrival;
  admitting.open();
  // Long enough for the install to settle, if it did not have to wait for that boot.
  await delay(50);
  booting.open();
  assert.equal((await elsewhere).ok, true);
  const after = await result;
  const stored = await new RuntimeCapabilityStore(fx.storePath).load();
  const states = openWindows(stored).map(({ slotId, state }) => [slotId, state]);
  assert.deepEqual(states.sort(), [
    ['slot-a', 'ready'],
    ['slot-c', 'ready'],
  ]);
  const kept = openWindows(stored).find(({ id }) => id === window.id);
  assert.equal(kept?.controlOverride?.handoffEpoch, after.handoffEpoch);
});

test('two writes at once both last', async (t) => {
  const fx = await twoDevices(t);
  const store = new SteeredStore(fx.storePath);
  const registry = fx.open(store);
  const window = await controlled(registry);
  const cleaning = fx.hold('uninstall-app');
  const result = install(registry, window.id, async () => {
    fx.device.install('run-a');
    return { ok: true };
  });
  await cleaning.arrival;
  const slow = gate();
  store.nextHeld = slow;
  const queued = acquireShared(registry, 'slot-b', 'run-b', true);
  await slow.arrival;
  const checking = fx.hold('apps-absent');
  cleaning.open();
  // Long enough for the cleanup's write to land first, if it did not have to wait its turn.
  await delay(50);
  slow.open();
  await Promise.all([queued, checking.arrival]);
  const stored = await new RuntimeCapabilityStore(fx.storePath).load();
  const outgoing = latestHandoff(stored, DEVICE.physicalId)?.outgoing;
  assert.ok(outgoing?.completedSteps.some((step) => step.startsWith('uninstall-app')));
  assert.equal(stored.leases.find(({ owner }) => owner.runId === 'run-b')?.state, 'queued');
  checking.open();
  await result;
});

test('a write that fails mid-cleanup never lets an older draft call the device ready', async (t) => {
  const fx = await twoDevices(t);
  const store = new SteeredStore(fx.storePath);
  const registry = fx.open(store);
  const window = await controlled(registry);
  assert.equal((await acquireShared(registry, 'slot-c', 'run-c')).ok, true);
  const cleaning = fx.hold('uninstall-app');
  const failed = assert.rejects(
    install(registry, window.id, () => assert.fail('the cleanup was not recorded')),
    /disk full/,
  );
  await cleaning.arrival;
  // Copies the store while the cleanup runs, and writes it after the cleanup has failed.
  const stopping = fx.hold('slot-c:sim-app.release');
  const released = registry.release({ slotId: 'slot-c', ownerRunId: 'run-c' });
  await stopping.arrival;
  store.failNext = true;
  cleaning.open();
  await delay(50);
  stopping.open();
  await Promise.all([failed, released]);
  const stored = await new RuntimeCapabilityStore(fx.storePath).load();
  const outgoing = latestHandoff(stored, DEVICE.physicalId)?.outgoing;
  assert.ok(outgoing?.completedSteps.some((step) => step.startsWith('uninstall-app')));
  assert.ok(!openWindows(stored).some(({ state }) => state === 'ready'));
});

test('a gateway crash after every write of an install never leaves the device usable and unproven', async (t) => {
  const script = async (registry: RuntimeCapabilityRegistry, device: DeviceModel) => {
    const window = await controlled(registry);
    await install(registry, window.id, async () => {
      device.install('run-a');
      return { ok: true };
    });
  };
  const counted = await twoDevices(t);
  const counter = new CrashingStore(counted.storePath);
  await script(counted.open(counter), counted.device);
  const { writes } = counter;
  assert.ok(writes > 20, `the install crosses many boundaries (${writes})`);
  for (let crashAfter = 1; crashAfter <= writes; crashAfter++) {
    const label = `crash after write ${crashAfter}/${writes}`;
    const fx = await twoDevices(t);
    const crashed = fx.open(new CrashingStore(fx.storePath, crashAfter));
    await assert.rejects(script(crashed, fx.device), /simulated gateway crash/);
    const restarted = fx.open();
    await restarted.recover();
    const snapshot = await restarted.snapshot();
    const handoff = latestHandoff(snapshot, DEVICE.physicalId);
    const [window] = openWindows(snapshot);
    if (window) {
      assert.equal(window.state, 'ready', label);
      assert.ok(handoff?.state === 'ready' && handoff.incoming?.receipt, label);
      // Ready again only before the cleanup began or after the last check: build and marker are on.
      assert.deepEqual([fx.device.app?.owner, fx.device.marker], ['run-a', window.id], label);
    } else {
      assert.ok(!snapshot.leases.some(({ state }) => state === 'acquired'), label);
      assert.ok(!handoff || ['clean', 'quarantined'].includes(handoff.state), label);
      assert.ok(handoff?.state !== 'clean' || fx.device.empty, `${label}: clean means empty`);
    }
  }
});
