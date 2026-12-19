// A controlled install holds its own device, never the farm: through the real registry, store and
// window engine, over two modelled devices whose host steps stop where a test says.
import assert from 'node:assert/strict';
import test from 'node:test';

import { acquireShared, DEVICE } from '../shared-devices/fixture.test-support.js';
import { latestHandoff, openWindows } from '../shared-devices/windows.js';
import { RuntimeCapabilityStore } from '../store.js';

import {
  ADMIN,
  controlled,
  install,
  OTHER,
  refusedWith,
  twoDevices,
} from './device-locks.test-support.js';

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

test('a batch over both devices serves the free one now and the locked one after its install', async (t) => {
  const fx = await twoDevices(t);
  const registry = fx.open();
  const window = await controlled(registry);
  assert.equal((await acquireShared(registry, 'slot-c', 'run-c')).ok, true);
  for (const device of [fx.device, fx.other]) device.forced.set('stop', 'fail');
  await registry.release({ slotId: 'slot-a', ownerRunId: 'run-a' });
  await registry.release({ slotId: 'slot-c', ownerRunId: 'run-c' });
  for (const device of [fx.device, fx.other]) device.forced.delete('stop');
  const at = fx.hold('uninstall-app');
  const result = install(registry, window.id, async () => {
    fx.device.install('run-a');
    return { ok: true };
  });
  await at.arrival;
  const retried = registry.retryFailedCleanup(['slot-a', 'slot-c']);
  // Queued behind the retry's first pass, so it sees the other device freed or not.
  assert.equal((await acquireShared(registry, 'slot-c', 'run-d')).ok, true);

  fx.other.forced.set('health', 'fail');
  const recovered = registry.recover(['slot-a', 'slot-c']);
  await registry.recover(['slot-none']);
  const held = (await registry.snapshot()).leases.filter(({ state }) => state === 'acquired');
  assert.deepEqual(held, [], 'the dead provider of the other device was found meanwhile');

  at.open();
  assert.equal((await result).state, 'ready');
  assert.deepEqual((await retried).released.map(({ owner }) => owner.runId).sort(), [
    'run-a',
    'run-c',
  ]);
  await recovered;
  assert.ok(fx.device.empty);
  assert.deepEqual(fx.overlaps, []);
});

test('recovery comes back to a locked slot once its install has ended', async (t) => {
  const fx = await twoDevices(t);
  const registry = fx.open();
  const window = await controlled(registry);
  const at = fx.hold('endpoint-bound');
  const result = install(registry, window.id, async () => {
    fx.device.install('run-a');
    return { ok: true };
  });
  await at.arrival;
  fx.device.forced.set('health', 'fail');
  const recovered = registry.recover(['slot-a']);
  at.open();
  assert.equal((await result).state, 'ready');
  await recovered;
  const [lease] = (await registry.snapshot()).leases;
  assert.equal(lease?.state, 'released', 'its provider was probed after the install');
  assert.ok(fx.device.empty);
});

test('an install asked for while its lease is being stopped gets nothing and strands nothing', async (t) => {
  for (const stop of ['release', 'recovery'] as const) {
    const fx = await twoDevices(t);
    const registry = fx.open();
    const window = await controlled(registry);
    fx.device.forced.set('health', 'fail');
    const stopping = fx.hold('slot-a:sim-app.release');
    const stopped =
      stop === 'release'
        ? registry.release({ slotId: 'slot-a', ownerRunId: 'run-a' })
        : registry.recover(['slot-a']);
    await stopping.arrival;
    const refused = assert.rejects(
      install(registry, window.id, () => assert.fail('no build goes onto a stopped device')),
      refusedWith('CONTROL_NOT_HELD'),
    );
    stopping.open();
    await Promise.all([stopped, refused]);
    fx.device.forced.delete('health');
    assert.deepEqual(fx.overlaps, [], stop);
    assert.equal((await acquireShared(registry, 'slot-b', 'run-b')).ok, true, stop);
    assert.deepEqual(fx.device.exposures, []);
  }
});

test('a slot whose configuration breaks during its install leaves the device quarantined', async (t) => {
  const fx = await twoDevices(t);
  const registry = fx.open();
  const window = await controlled(registry);
  await assert.rejects(
    install(registry, window.id, async () => {
      fx.broken.add('slot-a');
      return { ok: true };
    }),
    /slot-a does not load/,
  );
  const stored = await new RuntimeCapabilityStore(fx.storePath).load();
  assert.equal(latestHandoff(stored, DEVICE.physicalId)?.state, 'quarantined');
  assert.equal((await acquireShared(registry, 'slot-b', 'run-b')).ok, false);
});
