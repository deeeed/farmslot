// ADR-081 §4: a person's control of a shared window, through the real registry, store and engine.
import assert from 'node:assert/strict';
import test from 'node:test';

import type { DeviceControlOverride, Principal } from '@farmslot/protocol';

import type { SlotDevice } from '../../device-control/slot-devices.js';
import { bindSharedWindow, type TargetCaller } from '../../device-control/target.js';
import type { RuntimeCapabilityRegistry } from '../registry.js';
import {
  acquireShared,
  DEVICE,
  POLICY,
  sharedEntry,
  sharedFixture,
} from '../shared-devices/fixture.test-support.js';
import { latestHandoff, openWindows } from '../shared-devices/windows.js';
import type { RuntimeCapabilityStoreSnapshot } from '../store.js';

const person = (id: string, generation: number, admin = false): Principal => ({
  id,
  generation,
  subject: { type: 'person', displayName: id },
  roles: [{ role: admin ? 'admin' : 'operator', scope: { kind: 'global' } }],
});
const caller = (principal: Principal, live: number | null = principal.generation ?? 0) =>
  ({ principal, currentGeneration: () => live }) satisfies TargetCaller;
const OWNER = caller(person('principal-run-a', 1));

const slotDevice = (dedicated?: boolean): SlotDevice => ({
  slotId: 'slot-a',
  machine: 'm',
  resourceId: DEVICE.resourceId,
  platform: 'ios',
  physicalId: DEVICE.physicalId,
  identity: { key: 'simulator', value: 'SIM-1' },
  shared: { ...DEVICE, ...(dedicated === undefined ? {} : { dedicated }) },
});

const override = (handoffEpoch: number, controlId = 'control-1'): DeviceControlOverride => ({
  controlId,
  principalId: 'principal-run-a',
  principalGeneration: '1',
  takenAt: '2026-12-19T00:00:00.000Z',
  reason: 'test',
  handoffEpoch,
  fence: 'fencing',
});

async function readyWindow(registry: RuntimeCapabilityRegistry) {
  assert.equal((await acquireShared(registry, 'slot-a', 'run-a')).ok, true);
  const snapshot = await registry.snapshot();
  return { snapshot, window: openWindows(snapshot)[0]! };
}

const code = (expected: string) => (error: unknown) =>
  error instanceof Error && 'code' in error && error.code === expected;

test('a ready dedicated window binds for its own live principal and for an admin', async (t) => {
  const { snapshot, window } = await readyWindow((await sharedFixture(t)).open());
  assert.equal(bindSharedWindow(snapshot, slotDevice(true), 1, OWNER).id, window.id);
  const admin = {
    principal: person('boss', 0, true),
    currentGeneration: (id: string) => (id === 'principal-run-a' ? 1 : 0),
  };
  assert.equal(bindSharedWindow(snapshot, slotDevice(true), 1, admin).id, window.id);
});

test('every unproven shared target is refused', async (t) => {
  const { snapshot } = await readyWindow((await sharedFixture(t)).open());
  const changed = (change: (copy: RuntimeCapabilityStoreSnapshot) => void) => {
    const copy = structuredClone(snapshot);
    change(copy);
    return copy;
  };
  const refused = (
    expected: string,
    { store = snapshot, device = slotDevice(true), epoch = 1, who = OWNER as TargetCaller } = {},
  ) => assert.throws(() => bindSharedWindow(store, device, epoch, who), code(expected));

  refused('NON_DEDICATED_CONTROL_REFUSED', { device: slotDevice() });
  refused('NON_DEDICATED_CONTROL_REFUSED', { device: slotDevice(false) });
  // Another slot's window, and a bare hold without any window, are not this slot's window.
  refused('CONTROL_WINDOW_REQUIRED', { device: { ...slotDevice(true), slotId: 'slot-b' } });
  refused('CONTROL_WINDOW_REQUIRED', { store: changed((copy) => (copy.windows = [])) });
  refused('CONTROL_WINDOW_REQUIRED', {
    store: changed((copy) => (openWindows(copy)[0]!.state = 'installing')),
  });
  refused('CONTROL_WINDOW_REQUIRED', {
    store: changed((copy) => delete latestHandoff(copy, DEVICE.physicalId)!.incoming!.receipt),
  });
  refused('CONTROL_WINDOW_REQUIRED', {
    store: changed((copy) => {
      const { checks } = latestHandoff(copy, DEVICE.physicalId)!.incoming!.receipt!;
      checks[Object.keys(checks)[0]!] = 'inconclusive';
    }),
  });
  refused('STALE_CONTROL_EPOCH', { epoch: 2 });
  refused('STALE_CONTROL_EPOCH', {
    store: changed((copy) => (openWindows(copy)[0]!.handoffEpoch += 1)),
  });
  // Authority: legacy rows, other people, an earlier generation, a retired principal.
  const legacy = changed(
    (copy) =>
      (openWindows(copy)[0]!.authority = {
        kind: 'legacy-unattributed',
        adoptedAt: '2026-12-01T00:00:00.000Z',
      }),
  );
  refused('CONTROL_AUTHORITY_REFUSED', { store: legacy });
  refused('CONTROL_AUTHORITY_REFUSED', { store: legacy, who: caller(person('boss', 0, true)) });
  refused('CONTROL_AUTHORITY_REFUSED', { who: caller(person('someone', 1), 1) });
  refused('CONTROL_AUTHORITY_REFUSED', { who: caller(person('principal-run-a', 2)) });
  refused('CONTROL_AUTHORITY_REFUSED', { who: caller(person('principal-run-a', 1), null) });
});

test('one override at a time, only at the current epoch, and only its own session ends it', async (t) => {
  const registry = (await sharedFixture(t)).open();
  const { window } = await readyWindow(registry);
  const { id, handoffEpoch } = window;
  await assert.rejects(
    registry.beginControlOverride(id, override(handoffEpoch + 1)),
    code('STALE_CONTROL_EPOCH'),
  );
  await registry.beginControlOverride(id, override(handoffEpoch));
  await assert.rejects(
    registry.beginControlOverride(id, override(handoffEpoch, 'control-2')),
    code('DEVICE_FENCED_FOR_HUMAN'),
  );
  await assert.rejects(registry.holdControlOverride(id, 'control-2'), code('CONTROL_NOT_HELD'));
  await registry.holdControlOverride(id, 'control-1');
  await registry.endControlOverride(id, 'control-2');
  assert.equal(openWindows(await registry.snapshot())[0]!.controlOverride?.fence, 'held');
});

test('letting go keeps the borrower ahead of every waiter, under a new epoch', async (t) => {
  const fx = await sharedFixture(t);
  const registry = fx.open();
  const { window } = await readyWindow(registry);
  await registry.beginControlOverride(window.id, override(window.handoffEpoch));
  // B joined the queue while a person held A's device.
  assert.equal((await acquireShared(registry, 'slot-b', 'run-b', true)).ok, false);
  await registry.endControlOverride(window.id, 'control-1');

  const snapshot = await registry.snapshot();
  const after = openWindows(snapshot);
  assert.deepEqual(
    after.map(({ id, slotId, state }) => ({ id, slotId, state })),
    [{ id: window.id, slotId: 'slot-a', state: 'ready' }],
  );
  assert.equal(after[0]!.handoffEpoch, window.handoffEpoch + 1);
  assert.equal(after[0]!.controlOverride, undefined);
  assert.equal(bindSharedWindow(snapshot, slotDevice(true), 1, OWNER).id, window.id);
  // Only A's own release hands the device on, cleaned first.
  await registry.release({ slotId: 'slot-a', ownerRunId: 'run-a' });
  assert.equal((await acquireShared(registry, 'slot-b', 'run-b')).ok, true);
  assert.deepEqual(fx.device.exposures, []);
});

test('a restarted gateway drops the override and stales the old epoch', async (t) => {
  const fx = await sharedFixture(t);
  const first = fx.open();
  const { window } = await readyWindow(first);
  await first.beginControlOverride(window.id, override(window.handoffEpoch));

  // A node that reconnects recovers only its slots: this gateway's session goes on.
  await first.recover(['slot-a']);
  assert.ok(openWindows(await first.snapshot())[0]!.controlOverride);

  const restarted = fx.open();
  await restarted.recover();
  const after = openWindows(await restarted.snapshot())[0]!;
  assert.equal(after.controlOverride, undefined);
  assert.ok(after.handoffEpoch > window.handoffEpoch);
  await assert.rejects(
    restarted.beginControlOverride(window.id, override(window.handoffEpoch)),
    code('STALE_CONTROL_EPOCH'),
  );
});

test('an install in a controlled window runs between a full cleanup and a fresh receipt', async (t) => {
  const fx = await sharedFixture(t);
  const registry = fx.open();
  const { snapshot, window } = await readyWindow(registry);
  const before = latestHandoff(snapshot, DEVICE.physicalId)!.incoming!.receipt!;
  await registry.beginControlOverride(window.id, override(window.handoffEpoch));
  const after = await registry.installInControlledWindow({
    windowId: window.id,
    controlId: 'control-1',
    install: async () => {
      assert.ok(fx.device.empty, 'the build goes onto a clean device');
      fx.device.install('run-a');
      return { ok: true };
    },
  });
  const now = await registry.snapshot();
  const receipt = latestHandoff(now, DEVICE.physicalId)!.incoming!.receipt!;
  assert.equal(after.state, 'ready');
  assert.equal(after.id, window.id);
  assert.notEqual(receipt.epoch, before.epoch);
  assert.equal(receipt.epoch, after.handoffEpoch);
  assert.equal(after.controlOverride?.handoffEpoch, after.handoffEpoch);
  assert.equal(bindSharedWindow(now, slotDevice(true), 1, OWNER).handoffEpoch, after.handoffEpoch);
});

for (const [what, fail] of [
  ['the cleanup fails', 'uninstall-app'],
  ['the fresh admission check fails', 'endpoint-bound'],
  ['the install fails', null],
] as const) {
  test(`a controlled install quarantines the device when ${what}`, async (t) => {
    const fx = await sharedFixture(t);
    const registry = fx.open();
    const { window } = await readyWindow(registry);
    await registry.beginControlOverride(window.id, override(window.handoffEpoch));
    if (fail) fx.device.forced.set(fail, 'fail');
    let installed = false;
    await assert.rejects(
      registry.installInControlledWindow({
        windowId: window.id,
        controlId: 'control-1',
        install: async () => {
          installed = true;
          return fail ? { ok: true } : { ok: false, reason: 'bad signature' };
        },
      }),
      code('DEVICE_QUARANTINED'),
    );
    assert.equal(installed, fail !== 'uninstall-app');
    const snapshot = await registry.snapshot();
    assert.equal(latestHandoff(snapshot, DEVICE.physicalId)?.state, 'quarantined');
    assert.throws(
      () => bindSharedWindow(snapshot, slotDevice(true), 1, OWNER),
      code('DEVICE_QUARANTINED'),
    );
    assert.equal((await acquireShared(registry, 'slot-b', 'run-b')).ok, false);
    // The run's lease went with its window, so using the device again means a full admission.
    assert.deepEqual(
      snapshot.leases.filter(({ owner }) => owner.runId === 'run-a').map(({ state }) => state),
      ['released'],
    );
    assert.equal((await acquireShared(registry, 'slot-a', 'run-a')).ok, false);
  });
}

/** An install that runs until the test says how it ended. */
async function installing(registry: RuntimeCapabilityRegistry) {
  const { window } = await readyWindow(registry);
  await registry.beginControlOverride(window.id, override(window.handoffEpoch));
  return new Promise<{
    window: typeof window;
    result: Promise<unknown>;
    finish: (outcome: Promise<{ ok: true }>) => void;
  }>((resolve, reject) => {
    const result = registry.installInControlledWindow({
      windowId: window.id,
      controlId: 'control-1',
      install: () =>
        new Promise((finish) => {
          resolve({ window, result, finish });
        }),
    });
    result.catch(reject);
  });
}

test('a node lost during the install quarantines the device and frees the lease', async (t) => {
  const registry = (await sharedFixture(t)).open();
  const { result, finish } = await installing(registry);
  finish(Promise.reject(new Error('node connection closed')));
  await assert.rejects(result, code('DEVICE_QUARANTINED'));
  const snapshot = await registry.snapshot();
  const handoff = latestHandoff(snapshot, DEVICE.physicalId);
  assert.equal(handoff?.state, 'quarantined');
  assert.match(handoff.quarantine?.reason ?? '', /install-build: unconfirmed: node connection/);
  assert.deepEqual(
    snapshot.leases.map(({ state }) => state),
    ['released'],
  );
  // The one way back, which a window left `installing` would refuse.
  const retried = await registry.retryCleanSharedDevice({
    slotId: 'slot-a',
    physicalId: DEVICE.physicalId,
    actor: { kind: 'principal', principal: person('boss', 0, true) },
    currentGeneration: () => 0,
  });
  assert.equal(retried, 'clean');
});

test('other devices come and go during an install, and its own waits for it', async (t) => {
  const fx = await sharedFixture(t);
  const token = { ...sharedEntry('token'), cost: { class: 'low' as const, resources: [] } };
  const registry = fx.open(undefined, {
    catalogForSlot: async (slotId) => ({
      slotId,
      project: 'pack',
      machine: 'm',
      ...(slotId === 'slot-c'
        ? { capabilities: [token] }
        : {
            capabilities: [sharedEntry()],
            sharedDevice: { device: DEVICE, policy: POLICY, metroPort: 8081 },
          }),
    }),
  });
  const { window, result, finish } = await installing(registry);
  const elsewhere = await registry.acquire({
    slotId: 'slot-c',
    capabilityId: 'token',
    ownerRunId: 'run-c',
    proofRequirement: { capabilityId: 'token', reason: 'another device', mode: 'state' },
  });
  assert.equal(elsewhere.ok, true);
  await registry.release({ slotId: 'slot-c', ownerRunId: 'run-c' });
  // A node that reconnects elsewhere, and the next borrower, leave the device alone.
  await registry.recover(['slot-c']);
  assert.equal((await acquireShared(registry, 'slot-b', 'run-b', true)).ok, false);
  let over = false;
  const released = registry.release({ slotId: 'slot-a', ownerRunId: 'run-a' }).then((outcome) => {
    assert.ok(over, 'the device is not stopped under the build going onto it');
    return outcome;
  });
  const ended = registry.endControlOverride(window.id, 'control-1').then(() => {
    assert.ok(over, 'the person holds the device until the install has ended');
  });
  assert.equal((await registry.snapshot()).leases[0]?.state, 'acquired');

  fx.device.install('run-a');
  over = true;
  finish(Promise.resolve({ ok: true }));
  await result;
  await ended;
  assert.equal((await released).ok, true);
  assert.ok(fx.device.empty, 'the release cleaned the new build off');
  assert.equal(latestHandoff(await registry.snapshot(), DEVICE.physicalId)?.state, 'clean');
  assert.equal((await acquireShared(registry, 'slot-b', 'run-b')).ok, true);
  assert.deepEqual(fx.device.exposures, []);
});
