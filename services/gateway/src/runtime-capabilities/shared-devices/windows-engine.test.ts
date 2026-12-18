// ADR-080 Part B Lean V1: LV1-1 (restart at every handoff step boundary,
// pressure refusal, boot cancel) and LV1-5 (FIFO drain on release and on a
// queued-window cancel), through the real registry, store and handoff engine.
import assert from 'node:assert/strict';
import test from 'node:test';

import type { RuntimeCapabilityRegistry } from '../registry.js';
import type { RuntimeCapabilityStoreSnapshot } from '../store.js';

import {
  acquireShared,
  CrashingStore,
  DEVICE,
  type DeviceModel,
  POLICY,
  sharedEntry,
  sharedFixture,
} from './fixture.test-support.js';
import { latestHandoff, openWindows } from './windows.js';

const ADMIN = {
  kind: 'principal' as const,
  principal: {
    id: 'admin-1',
    subject: { type: 'person' as const, displayName: 'Admin' },
    roles: [{ role: 'admin' as const, scope: { kind: 'global' as const } }],
  },
};

/** A→B handoff and B's exit: two admissions, two outgoing legs, one FIFO grant. */
async function handoffScript(registry: RuntimeCapabilityRegistry): Promise<void> {
  assert.equal((await acquireShared(registry, 'slot-a', 'run-a')).ok, true);
  const queued = await acquireShared(registry, 'slot-b', 'run-b', true);
  assert.equal(queued.ok, false);
  await registry.release({ slotId: 'slot-a', ownerRunId: 'run-a' });
  assert.equal((await acquireShared(registry, 'slot-b', 'run-b')).ok, true);
  await registry.release({ slotId: 'slot-b', ownerRunId: 'run-b' });
}

/** The invariants that must hold after any restart. */
function assertSafe(snapshot: RuntimeCapabilityStoreSnapshot, device: DeviceModel, label: string) {
  assert.deepEqual(device.exposures, [], `${label}: no borrower saw foreign data`);
  for (const window of snapshot.windows ?? []) {
    if (window.state !== 'ready') continue;
    const handoff = latestHandoff(snapshot, window.physicalId);
    assert.equal(handoff?.toWindowId, window.id, `${label}: ready window owns the latest handoff`);
    assert.ok(handoff?.incoming?.receipt, `${label}: never ready without an incoming receipt`);
  }
  for (const lease of snapshot.leases) {
    if (lease.state !== 'acquired') continue;
    const window = openWindows(snapshot).find((open) => open.leaseIds.includes(lease.id));
    assert.equal(window?.state, 'ready', `${label}: an acquired lease is backed by a ready window`);
  }
  const handoff = latestHandoff(snapshot, DEVICE.physicalId);
  assert.ok(
    !handoff || ['clean', 'quarantined', 'ready'].includes(handoff.state),
    `${label}: no half-finished leg survives recovery (got ${handoff?.state})`,
  );
  if (handoff?.state === 'clean' && openWindows(snapshot).length === 0) {
    assert.ok(device.empty, `${label}: a clean device is empty, never released dirty`);
    assert.ok(handoff.outgoing?.receipt ?? !handoff.incoming?.completedSteps.length);
  }
}

test('LV1-1: the clean A→B handoff never exposes A to B and ends clean', async (t) => {
  const fx = await sharedFixture(t);
  const registry = fx.open();
  await handoffScript(registry);
  const snapshot = await registry.snapshot();
  assertSafe(snapshot, fx.device, 'clean run');
  assert.equal(latestHandoff(snapshot, DEVICE.physicalId)?.state, 'clean');
  assert.deepEqual(
    fx.device.installs.map((install) => install.runId),
    ['run-a', 'run-b'],
  );
  assert.ok(fx.device.empty);
});

test('LV1-1: a gateway crash after every durable write recovers resumed or quarantined, never dirty', async (t) => {
  const counter = await sharedFixture(t);
  const counting = new CrashingStore(counter.storePath);
  await handoffScript(counter.open(counting));
  const writes = counting.writes;
  assert.ok(writes > 20, `the script crosses many step boundaries (${writes})`);
  for (let crashAfter = 1; crashAfter <= writes; crashAfter++) {
    const fx = await sharedFixture(t);
    const crashed = fx.open(new CrashingStore(fx.storePath, crashAfter));
    await assert.rejects(handoffScript(crashed), /simulated gateway crash/);
    const restarted = fx.open();
    await restarted.recover();
    const label = `crash after write ${crashAfter}/${writes}`;
    assertSafe(await restarted.snapshot(), fx.device, label);
    // Every run then walks away; the device ends clean or stays quarantined.
    await restarted.release({ slotId: 'slot-a', ownerRunId: 'run-a' });
    await restarted.abandonClaimWaits('slot-b', 'run-b');
    await restarted.release({ slotId: 'slot-b', ownerRunId: 'run-b' });
    let end = await restarted.snapshot();
    assertSafe(end, fx.device, `${label}, after release`);
    if (latestHandoff(end, DEVICE.physicalId)?.state === 'quarantined') {
      const quarantined = latestHandoff(end, DEVICE.physicalId)!;
      const slotId = (end.windows ?? []).find(
        (window) => window.id === (quarantined.toWindowId ?? quarantined.fromWindowId),
      )!.slotId;
      const outcome = await restarted.retryCleanSharedDevice({
        slotId,
        physicalId: DEVICE.physicalId,
        actor: ADMIN,
        currentGeneration: () => 1,
      });
      assert.equal(outcome, 'clean', `${label}: retry-clean runs the full floor`);
      end = await restarted.snapshot();
    }
    const final = latestHandoff(end, DEVICE.physicalId)?.state;
    assert.ok(final === undefined || final === 'clean', `${label}: ends clean (got ${final})`);
    assert.ok(fx.device.empty, `${label}: device empty at the end`);
  }
});

test('LV1-1 / B8.10a: seeded residue quarantines before the borrower installs', async (t) => {
  const fx = await sharedFixture(t);
  fx.device.residue = true;
  const registry = fx.open();
  const refused = await acquireShared(registry, 'slot-a', 'run-a');
  assert.equal(refused.ok, false);
  assert.match(!refused.ok ? refused.conflict.reason : '', /trusted-preflight: fail/);
  assert.deepEqual(fx.device.installs, [], 'the borrower build never ran');
  const snapshot = await registry.snapshot();
  assert.equal(latestHandoff(snapshot, DEVICE.physicalId)?.state, 'quarantined');
  // The drain stops for the claim: nobody else is admitted either.
  const next = await acquireShared(registry, 'slot-b', 'run-b');
  assert.equal(next.ok, false);
  assert.match(!next.ok ? next.conflict.reason : '', /resource-quarantined/);
  // A non-admin principal cannot clear it.
  await assert.rejects(
    registry.retryCleanSharedDevice({
      slotId: 'slot-a',
      physicalId: DEVICE.physicalId,
      actor: {
        kind: 'principal',
        principal: { ...ADMIN.principal, id: 'someone', roles: [] },
      },
      currentGeneration: () => 1,
    }),
    /authority-refused/,
  );
});

test('LV1-1: an inconclusive outgoing check quarantines and the next borrower is never admitted', async (t) => {
  const fx = await sharedFixture(t);
  const registry = fx.open();
  assert.equal((await acquireShared(registry, 'slot-a', 'run-a')).ok, true);
  assert.equal((await acquireShared(registry, 'slot-b', 'run-b', true)).ok, false);
  fx.device.forced.set('stores-empty', 'inconclusive');
  await registry.release({ slotId: 'slot-a', ownerRunId: 'run-a' });
  const snapshot = await registry.snapshot();
  assert.equal(latestHandoff(snapshot, DEVICE.physicalId)?.state, 'quarantined');
  const waiting = snapshot.leases.find((lease) => lease.owner.runId === 'run-b');
  assert.equal(waiting?.state, 'queued', 'the waiter is not granted a dirty device');
  // retry-clean after the fault is fixed: clean receipt, then the FIFO drain.
  fx.device.forced.delete('stores-empty');
  const outcome = await registry.retryCleanSharedDevice({
    slotId: 'slot-a',
    physicalId: DEVICE.physicalId,
    actor: ADMIN,
    currentGeneration: () => 1,
  });
  assert.equal(outcome, 'clean');
  assert.equal((await acquireShared(registry, 'slot-b', 'run-b')).ok, true);
  assert.deepEqual(fx.device.exposures, []);
});

test('LV1-1: host pressure refuses before admission; a cancelled boot cleans up', async (t) => {
  const fx = await sharedFixture(t);
  const pressured = fx.open(undefined, {
    pressureFor: async () => ({
      kind: 'host-pressure',
      severity: 'critical',
      reason: 'memory pressure',
      queued: false,
    }),
  });
  const refused = await acquireShared(pressured, 'slot-a', 'run-a');
  assert.equal(refused.ok, false);
  const afterPressure = await pressured.snapshot();
  assert.equal((afterPressure.windows ?? []).length, 0, 'no window before pressure admits');
  assert.deepEqual(fx.device.log, [], 'the device was never touched');

  const registry = fx.open();
  fx.device.forced.set('boot', 'fail');
  const cancelled = await acquireShared(registry, 'slot-a', 'run-a');
  assert.equal(cancelled.ok, false);
  const snapshot = await registry.snapshot();
  assert.equal(latestHandoff(snapshot, DEVICE.physicalId)?.state, 'clean');
  assert.ok(fx.device.empty, 'the half-booted install was cleaned before release');
  fx.device.forced.delete('boot');
  assert.equal((await acquireShared(registry, 'slot-b', 'run-b')).ok, true);
  assert.deepEqual(fx.device.exposures, []);
});

test('LV1-5: release drains FIFO, and cancelling the head queued window drains the next', async (t) => {
  const fx = await sharedFixture(t);
  const registry = fx.open();
  assert.equal((await acquireShared(registry, 'slot-a', 'run-a')).ok, true);
  assert.equal((await acquireShared(registry, 'slot-b', 'run-b', true)).ok, false);
  assert.equal((await acquireShared(registry, 'slot-c', 'run-c', true)).ok, false);
  await registry.release({ slotId: 'slot-a', ownerRunId: 'run-a' });
  let snapshot = await registry.snapshot();
  const reservedFor = () =>
    snapshot.leases
      .filter((lease) => lease.state === 'acquiring' && lease.wait)
      .map((lease) => lease.owner.runId);
  assert.deepEqual(reservedFor(), ['run-b'], 'head of the line is reserved first');
  // The head walks away: its reservation is given back and run-c is next.
  await registry.abandonClaimWaits('slot-b', 'run-b');
  snapshot = await registry.snapshot();
  assert.deepEqual(reservedFor(), ['run-c']);
  assert.equal((await acquireShared(registry, 'slot-c', 'run-c')).ok, true);
  assert.deepEqual(
    fx.device.installs.map((install) => install.runId),
    ['run-a', 'run-c'],
  );
  assert.deepEqual(fx.device.exposures, []);
});

test('LV1-5: cancelling a blocked head queue place drains the device to the next waiter', async (t) => {
  const fx = await sharedFixture(t);
  const device = sharedEntry();
  // `dual` needs the shared device AND another fleet claim that run-z holds,
  // so once the device frees, the head of its queue is still blocked.
  const other = {
    id: 'fleet-token',
    access: 'exclusive' as const,
    kind: 'device' as const,
    scope: 'fleet' as const,
  };
  const dual = {
    ...sharedEntry('dual'),
    cost: { class: 'low' as const, resources: [...device.cost.resources, other] },
  };
  const token = { ...sharedEntry('token'), cost: { class: 'low' as const, resources: [other] } };
  const registry = fx.open(undefined, {
    catalogForSlot: async (slotId) => ({
      slotId,
      project: 'pack',
      machine: 'm',
      capabilities: [device, dual, token],
      sharedDevice: { device: DEVICE, policy: POLICY, metroPort: 8081 },
    }),
  });
  const take = (slotId: string, capabilityId: string, runId: string, queueOnConflict = false) =>
    registry.acquire({
      slotId,
      capabilityId,
      ownerRunId: runId,
      proofRequirement: { capabilityId, reason: 'proof', mode: 'state' },
      ...(queueOnConflict ? { queueOnConflict } : {}),
    });
  assert.equal((await take('slot-a', 'sim-app', 'run-a')).ok, true);
  // Both queue on the device; only afterwards does run-z take the token B also needs.
  assert.equal((await take('slot-b', 'dual', 'run-b', true)).ok, false);
  assert.equal((await take('slot-c', 'sim-app', 'run-c', true)).ok, false);
  assert.equal((await take('slot-z', 'token', 'run-z')).ok, true);
  await registry.release({ slotId: 'slot-a', ownerRunId: 'run-a' });
  const reserved = async () =>
    (await registry.snapshot()).leases
      .filter((lease) => lease.state === 'acquiring' && lease.wait)
      .map((lease) => lease.owner.runId);
  assert.deepEqual(await reserved(), [], 'the blocked head holds the line (FIFO)');
  await registry.abandonClaimWaits('slot-b', 'run-b');
  assert.deepEqual(await reserved(), ['run-c'], 'the cancel drained the device to run-c');
  assert.equal((await take('slot-c', 'sim-app', 'run-c')).ok, true);
  assert.deepEqual(fx.device.exposures, []);
});
