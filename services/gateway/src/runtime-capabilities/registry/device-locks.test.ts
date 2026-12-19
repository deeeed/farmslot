// A controlled install holds its own device, never the farm: through the real registry, store and
// window engine, over two modelled devices whose host steps stop where a test says.
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { type Principal, sharedDevicePhysicalId, type SlotSharedDevice } from '@farmslot/protocol';

import type { RuntimeCapabilityRegistry } from '../registry.js';
import {
  acquireShared,
  CrashingStore,
  DEVICE,
  DeviceModel,
  POLICY,
  sharedEntry,
  sharedFixture,
} from '../shared-devices/fixture.test-support.js';
import type { SharedDeviceHostAdapter } from '../shared-devices/handoff.js';
import { latestHandoff, openWindows } from '../shared-devices/windows.js';
import { RuntimeCapabilityStore } from '../store.js';

const OTHER: SlotSharedDevice = {
  ...DEVICE,
  sharedId: 'ios-sim-2',
  physicalId: sharedDevicePhysicalId('m', 'ios-simulator', 'SIM-2'),
  identity: { simulator: 'SIM-2' },
};
const deviceOf = (slotId: string) => (slotId === 'slot-c' ? OTHER : DEVICE);
const ADMIN: Principal = {
  id: 'boss',
  subject: { type: 'person', displayName: 'boss' },
  roles: [{ role: 'admin', scope: { kind: 'global' } }],
};
const refusedWith = (code: string) => (error: unknown) =>
  error instanceof Error && 'code' in error && error.code === code;

/** Stops whoever reaches it until the test opens it. */
function gate() {
  let reached!: () => void;
  let open!: () => void;
  const arrival = new Promise<void>((resolve) => (reached = resolve));
  const opened = new Promise<void>((resolve) => (open = resolve));
  return {
    arrival,
    open,
    pass: () => {
      reached();
      return opened;
    },
  };
}

/** slot-a and slot-b share one device, slot-c has another. Every host step and hook is recorded. */
async function twoDevices(t: TestContext) {
  const fx = await sharedFixture(t);
  const models = new Map([
    [DEVICE.physicalId, fx.device],
    [OTHER.physicalId, new DeviceModel()],
  ]);
  /** `<step>` on the first device, `other:<step>` on the second, `<slot>:<hook>` for a provider. */
  const gates = new Map<string, ReturnType<typeof gate>>();
  const busy = new Map<string, number>();
  const overlaps: string[] = [];
  const on = async <T>(physicalId: string, name: string, work: () => Promise<T>): Promise<T> => {
    const now = (busy.get(physicalId) ?? 0) + 1;
    busy.set(physicalId, now);
    if (now > 1) overlaps.push(name);
    try {
      await gates.get(name)?.pass();
      return await work();
    } finally {
      busy.set(physicalId, busy.get(physicalId)! - 1);
    }
  };
  const named = (physicalId: string, step: string) =>
    physicalId === OTHER.physicalId ? `other:${step}` : step;
  const adapterOf = (physicalId: string) => models.get(physicalId)!.adapter();
  const adapter: SharedDeviceHostAdapter = {
    runStep: (step, context) => {
      const id = context.device.physicalId;
      return on(id, named(id, step.step), () => adapterOf(id).runStep(step, context));
    },
    check: (check, context) => {
      const id = context.device.physicalId;
      return on(id, named(id, check.check), () => adapterOf(id).check(check, context));
    },
    clearMarker: (context) => {
      const id = context.device.physicalId;
      return on(id, named(id, 'clear-marker'), () => adapterOf(id).clearMarker(context));
    },
  };
  const open = (store?: RuntimeCapabilityStore) =>
    fx.open(store, {
      catalogForSlot: async (slotId) => {
        const device = deviceOf(slotId);
        const entry = sharedEntry();
        entry.cost.resources[0]!.id = device.physicalId;
        return {
          slotId,
          project: 'pack',
          machine: 'm',
          capabilities: [entry],
          sharedDevice: { device, policy: POLICY, metroPort: 8081 },
        };
      },
      runAction: async (slotId, action, _parameters, _declared, runId) => {
        const hook = action.kind === 'slot-action' ? action.actionId : action.action;
        const id = deviceOf(slotId).physicalId;
        return on(id, `${slotId}:${hook}`, async () => {
          if (hook.endsWith('.acquire') && runId) models.get(id)!.install(runId);
          if (hook.endsWith('.release') && models.get(id)!.forced.get('stop') === 'fail')
            return { ok: false, unavailable: true, detail: 'node unreachable' };
          return { ok: true };
        });
      },
      sharedDevices: {
        adapter,
        slotEpochFor: () => 1,
        authorityForRun: (runId) => ({
          kind: 'principal',
          principalId: `principal-${runId}`,
          principalGeneration: 1,
        }),
      },
    });
  const hold = (name: string) => {
    const at = gate();
    gates.set(name, at);
    return at;
  };
  return { ...fx, other: models.get(OTHER.physicalId)!, open, hold, overlaps };
}

/** A person's control of slot-a's window, which is what an install needs. */
async function controlled(registry: RuntimeCapabilityRegistry) {
  assert.equal((await acquireShared(registry, 'slot-a', 'run-a')).ok, true);
  const window = openWindows(await registry.snapshot()).find(({ slotId }) => slotId === 'slot-a')!;
  await registry.beginControlOverride(window.id, {
    controlId: 'control-1',
    principalId: 'principal-run-a',
    principalGeneration: '1',
    takenAt: '2026-12-19T00:00:00.000Z',
    reason: 'test',
    handoffEpoch: window.handoffEpoch,
    fence: 'held',
  });
  return window;
}

const install = (
  registry: RuntimeCapabilityRegistry,
  windowId: string,
  build: () => Promise<{ ok: true } | { ok: false; reason: string }>,
) => registry.installInControlledWindow({ windowId, controlId: 'control-1', install: build });

for (const [when, step] of [
  ['the cleanup before', 'uninstall-app'],
  ['the checks after', 'endpoint-bound'],
] as const) {
  test(`another device is leased and released during ${when} an install`, async (t) => {
    const fx = await twoDevices(t);
    const registry = fx.open();
    const window = await controlled(registry);
    const at = fx.hold(step);
    const result = install(registry, window.id, async () => {
      fx.device.install('run-a');
      return { ok: true };
    });
    await at.arrival;

    // Nothing below can finish while the stopped step holds a lock it needs.
    assert.equal((await acquireShared(registry, 'slot-c', 'run-c')).ok, true);
    await registry.recover(['slot-c']);
    assert.equal((await registry.release({ slotId: 'slot-c', ownerRunId: 'run-c' })).ok, true);
    assert.ok(fx.other.empty, 'the other device was cleaned for its next borrower');
    const during = openWindows(await registry.snapshot()).map(({ id, state }) => [id, state]);
    assert.deepEqual(during, [[window.id, step === 'uninstall-app' ? 'closing' : 'installing']]);

    at.open();
    const after = await result;
    assert.equal(after.state, 'ready');
    // On disk both devices ended where their own work left them.
    const stored = await new RuntimeCapabilityStore(fx.storePath).load();
    const mine = latestHandoff(stored, DEVICE.physicalId)!;
    assert.deepEqual(
      [mine.state, mine.epoch, mine.incoming?.receipt?.epoch],
      ['ready', after.handoffEpoch, after.handoffEpoch],
    );
    const [kept] = openWindows(stored);
    assert.equal(kept?.controlOverride?.handoffEpoch, after.handoffEpoch, 'control goes on');
    assert.equal(latestHandoff(stored, OTHER.physicalId)?.state, 'clean');
    assert.deepEqual(
      stored.leases.map(({ owner, state }) => [owner.runId, state]),
      [
        ['run-a', 'acquired'],
        ['run-c', 'released'],
      ],
    );
    assert.deepEqual(fx.overlaps, []);
  });
}

test('a slow boot elsewhere neither stops an install nor writes over its records', async (t) => {
  const fx = await twoDevices(t);
  const registry = fx.open();
  const window = await controlled(registry);
  const cleaning = fx.hold('uninstall-app');
  const result = install(registry, window.id, async () => {
    fx.device.install('run-a');
    return { ok: true };
  });
  await cleaning.arrival;
  // The other device's admission copied the store now, and holds the registry lock from here on.
  const booting = fx.hold('slot-c:sim-app.acquire');
  const readmitted = fx.hold('endpoint-bound');
  const elsewhere = acquireShared(registry, 'slot-c', 'run-c');
  await booting.arrival;

  cleaning.open();
  await readmitted.arrival;
  const stored = () => new RuntimeCapabilityStore(fx.storePath).load();
  const during = latestHandoff(await stored(), DEVICE.physicalId)!;
  assert.equal(during.state, 'incoming', 'cleaned, installed and being admitted meanwhile');
  // Its later writes carry what it read before the cleanup ended.
  booting.open();
  assert.equal((await elsewhere).ok, true);
  assert.deepEqual(latestHandoff(await stored(), DEVICE.physicalId), during);

  readmitted.open();
  assert.equal((await result).state, 'ready');
  const states = openWindows(await registry.snapshot()).map(({ slotId, state }) => [slotId, state]);
  assert.deepEqual(states.sort(), [
    ['slot-a', 'ready'],
    ['slot-c', 'ready'],
  ]);
});

for (const step of ['uninstall-app', 'endpoint-bound']) {
  test(`work on the same device waits while an install is at ${step}`, async (t) => {
    const fx = await twoDevices(t);
    const registry = fx.open();
    const window = await controlled(registry);
    const at = fx.hold(step);
    const order: string[] = [];
    const build = async () => {
      fx.device.install('run-a');
      return { ok: true } as const;
    };
    const result = install(registry, window.id, build).then(() => order.push('installed'));
    await at.arrival;

    await assert.rejects(install(registry, window.id, build), refusedWith('INPUT_UNAVAILABLE'));
    // Its own run is told to come back, not handed a lease whose device is being replaced.
    const own = await acquireShared(registry, 'slot-a', 'run-a');
    assert.match(own.ok ? '' : own.conflict.reason, /A build is being installed/);
    const next = await acquireShared(registry, 'slot-b', 'run-b', true);
    assert.equal(next.ok ? '' : next.conflict.kind, 'scoped-wait');

    const waiting = [
      registry.recover(['slot-a']).then(() => order.push('recovered')),
      registry
        .retryCleanSharedDevice({
          slotId: 'slot-a',
          physicalId: DEVICE.physicalId,
          actor: { kind: 'principal', principal: ADMIN },
          currentGeneration: () => 0,
        })
        .then(() => order.push('checked')),
      registry.endControlOverride(window.id, 'control-1').then(() => order.push('let go')),
      registry
        .release({ slotId: 'slot-a', ownerRunId: 'run-a' })
        .then(({ ok }) => order.push(ok ? 'released' : 'release failed')),
    ];
    // A full pass of the registry lock: whoever could have gone ahead has.
    await registry.recover(['slot-c']);
    assert.deepEqual(order, []);

    at.open();
    await Promise.all([result, ...waiting]);
    assert.equal(order[0], 'installed');
    assert.deepEqual(order.slice(1).sort(), ['checked', 'let go', 'recovered', 'released']);
    assert.deepEqual(fx.overlaps, [], 'one thing at a time reached the device');
    assert.ok(fx.device.empty, 'the release cleaned the new build off');
    assert.equal((await acquireShared(registry, 'slot-b', 'run-b')).ok, true);
    assert.deepEqual(fx.device.exposures, []);
  });
}

test('a node that comes back retries a failed stop only once the install has ended', async (t) => {
  const fx = await twoDevices(t);
  const registry = fx.open();
  const window = await controlled(registry);
  fx.device.forced.set('stop', 'fail');
  assert.equal((await registry.release({ slotId: 'slot-a', ownerRunId: 'run-a' })).ok, false);
  fx.device.forced.delete('stop');
  const at = fx.hold('uninstall-app');
  const result = install(registry, window.id, async () => {
    fx.device.install('run-a');
    return { ok: true };
  });
  await at.arrival;
  let over = false;
  const retried = registry.retryFailedCleanup(['slot-a']).then((summary) => {
    assert.ok(over, 'the device is not stopped under its cleanup');
    return summary;
  });
  await registry.recover(['slot-c']);
  over = true;
  at.open();
  assert.equal((await result).state, 'ready');
  assert.deepEqual(
    (await retried).released.map(({ owner }) => owner.runId),
    ['run-a'],
  );
  assert.ok(fx.device.empty);
  assert.deepEqual(fx.overlaps, []);
});

test('a release that waited for an install that quarantined frees the lease, not the device', async (t) => {
  const fx = await twoDevices(t);
  const registry = fx.open();
  const window = await controlled(registry);
  const at = fx.hold('uninstall-app');
  fx.device.forced.set('uninstall-app', 'fail');
  const result = install(registry, window.id, () =>
    assert.fail('nothing goes onto a dirty device'),
  );
  const refused = assert.rejects(result, refusedWith('DEVICE_QUARANTINED'));
  await at.arrival;
  const released = registry.release({ slotId: 'slot-a', ownerRunId: 'run-a' });
  at.open();
  await refused;
  assert.equal((await released).ok, true);
  const snapshot = await registry.snapshot();
  assert.equal(latestHandoff(snapshot, DEVICE.physicalId)?.state, 'quarantined');
  assert.deepEqual(
    snapshot.leases.map(({ state }) => state),
    ['released'],
  );
  assert.equal((await acquireShared(registry, 'slot-b', 'run-b')).ok, false);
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
