// ADR-080 Part B Lean V1 review guards, through the real registry, store and
// handoff engine over the modelled device: no re-target, no cleanup under a
// live borrower, rollback cleans a dependency's window, FIFO against
// newcomers, restore may reacquire, and a resumed leg keeps its policy.
import assert from 'node:assert/strict';
import test from 'node:test';

import type { MachineParkPhase, RuntimeCapabilityIsolationPolicy } from '@farmslot/protocol';

import { RuntimeCapabilityStore } from '../store.js';

import {
  acquireShared,
  CrashingStore,
  DEVICE,
  POLICY,
  sharedEntry,
  sharedFixture,
} from './fixture.test-support.js';
import { isRunParkingForDevices } from './gateway-runtime.js';
import { isolationPolicyDigest } from './isolation.js';
import { heldSharedWindowIds, latestHandoff, openWindows } from './windows.js';

const SIM_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: { simulator: { type: 'string', pattern: '^[A-Za-z0-9._:-]+$' } },
};

test('a $shared lease cannot re-target to another device', async (t) => {
  const fx = await sharedFixture(t);
  const registry = fx.open(undefined, {
    catalogForSlot: async (slotId) => ({
      slotId,
      project: 'pack',
      machine: 'm',
      capabilities: [{ ...sharedEntry(), parameters: SIM_PARAMETERS }],
      sharedDevice: { device: DEVICE, policy: POLICY, metroPort: 8081 },
    }),
  });
  const take = (simulator: string, runId: string) =>
    registry.acquire({
      slotId: 'slot-a',
      capabilityId: 'sim-app',
      ownerRunId: runId,
      parameters: { simulator },
      proofRequirement: { capabilityId: 'sim-app', reason: 'proof', mode: 'state' },
    });
  const moved = await take('SIM-2', 'run-a');
  assert.equal(moved.ok, false);
  assert.match(
    moved.ok ? '' : moved.conflict.reason,
    /cannot be re-targeted to ios-simulator SIM-2/,
  );
  assert.deepEqual(fx.device.installs, [], 'nothing installed on either device');
  assert.deepEqual(fx.device.log, [], 'no provider action ran, not even a release of SIM-2');
  assert.deepEqual((await registry.snapshot()).leases, [], 'no lease was taken');
  assert.equal(openWindows(await registry.snapshot()).length, 0);
  assert.equal((await take('SIM-1', 'run-b')).ok, true, 'the shared device itself is fine');
});

test('a failed provider stop keeps the window: no cleanup under a live borrower, no park', async (t) => {
  const fx = await sharedFixture(t);
  const registry = fx.open();
  assert.equal((await acquireShared(registry, 'slot-a', 'run-a')).ok, true);
  fx.device.forced.set('stop', 'fail');
  await registry.release({ slotId: 'slot-a', ownerRunId: 'run-a' });
  const snapshot = await registry.snapshot();
  assert.equal(snapshot.leases.find((lease) => lease.owner.runId === 'run-a')?.state, 'error');
  assert.ok(!fx.device.log.includes('clear-app-data'), 'no cleanup step ran');
  assert.equal(openWindows(snapshot)[0]?.state, 'ready');
  assert.equal(heldSharedWindowIds(snapshot, 'run-a').length, 1, 'parking still sees the window');
  assert.equal((await acquireShared(registry, 'slot-b', 'run-b', true)).ok, false);

  // The node reconnects and the retried stop succeeds: the window finishes its
  // outgoing leg there, before the queue moves.
  fx.device.forced.delete('stop');
  await registry.retryFailedCleanup(['slot-a']);
  const after = await registry.snapshot();
  assert.equal(openWindows(after).length, 0, 'the retried stop closed the window');
  assert.equal(latestHandoff(after, DEVICE.physicalId)?.state, 'clean');
  assert.deepEqual(heldSharedWindowIds(after, 'run-a'), []);
  assert.equal((await acquireShared(registry, 'slot-b', 'run-b')).ok, true);
  assert.deepEqual(fx.device.exposures, []);
});

test('a preflight refusal never runs the release hook of a provider that never started', async (t) => {
  const fx = await sharedFixture(t);
  const registry = fx.open();
  fx.device.residue = true;
  assert.equal((await acquireShared(registry, 'slot-a', 'run-a')).ok, false);
  assert.ok(!fx.device.log.some((entry) => entry.startsWith('slot-a:')), 'no provider action ran');
  const snapshot = await registry.snapshot();
  assert.equal(latestHandoff(snapshot, DEVICE.physicalId)?.state, 'quarantined');
  assert.ok(snapshot.leases.every((lease) => lease.state === 'released'));
});

test('a quarantined cleanup keeps the run from parking until retry-clean', async (t) => {
  const fx = await sharedFixture(t);
  const registry = fx.open();
  assert.equal((await acquireShared(registry, 'slot-a', 'run-a')).ok, true);
  fx.device.forced.set('apps-absent', 'inconclusive');
  await registry.release({ slotId: 'slot-a', ownerRunId: 'run-a' });
  const snapshot = await registry.snapshot();
  assert.equal(latestHandoff(snapshot, DEVICE.physicalId)?.state, 'quarantined');
  assert.equal(heldSharedWindowIds(snapshot, 'run-a').length, 1);
});

test('rolling back a failed parent closes its shared dependency window and drains', async (t) => {
  const fx = await sharedFixture(t);
  const build = {
    ...sharedEntry('build'),
    dependencies: ['sim-app'],
    cost: { class: 'low' as const, resources: [] },
  };
  const registry = fx.open(undefined, {
    catalogForSlot: async (slotId) => ({
      slotId,
      project: 'pack',
      machine: 'm',
      capabilities: [sharedEntry(), build],
      sharedDevice: {
        device: DEVICE,
        policy: POLICY,
        metroPort: { 'slot-a': 8081, 'slot-b': 8082 }[slotId],
      },
    }),
    runAction: async (slotId, action, _parameters, _declared, ownerRunId) => {
      const name = action.kind === 'slot-action' ? action.actionId : action.action;
      if (name === 'build.acquire') return { ok: false, detail: 'build failed' };
      if (name === 'sim-app.acquire' && ownerRunId) {
        fx.device.install(ownerRunId);
        fx.device.mappings.add(slotId === 'slot-a' ? 8081 : 8082);
      }
      return { ok: true };
    },
  });
  const failed = await registry.acquire({
    slotId: 'slot-a',
    capabilityId: 'build',
    ownerRunId: 'run-a',
    proofRequirement: { capabilityId: 'build', reason: 'proof', mode: 'state' },
  });
  assert.equal(failed.ok, false);
  const snapshot = await registry.snapshot();
  assert.equal(openWindows(snapshot).length, 0, 'the dependency window closed');
  assert.equal(latestHandoff(snapshot, DEVICE.physicalId)?.state, 'clean');
  assert.ok(fx.device.empty, 'the rollback cleaned the device');
  assert.equal((await acquireShared(registry, 'slot-b', 'run-b')).ok, true);
  assert.deepEqual(fx.device.exposures, []);
});

test('a newcomer queues behind a blocked queue head instead of taking the device', async (t) => {
  const fx = await sharedFixture(t);
  const token = {
    id: 'fleet-token',
    access: 'exclusive' as const,
    kind: 'device' as const,
    scope: 'fleet' as const,
  };
  const device = sharedEntry();
  const dual = {
    ...sharedEntry('dual'),
    cost: { class: 'low' as const, resources: [...device.cost.resources, token] },
  };
  const holder = { ...sharedEntry('token'), cost: { class: 'low' as const, resources: [token] } };
  const registry = fx.open(undefined, {
    catalogForSlot: async (slotId) => ({
      slotId,
      project: 'pack',
      machine: 'm',
      capabilities: [device, dual, holder],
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
  assert.equal((await take('slot-b', 'dual', 'run-b', true)).ok, false);
  assert.equal((await take('slot-z', 'token', 'run-z')).ok, true);
  await registry.release({ slotId: 'slot-a', ownerRunId: 'run-a' });
  const late = await take('slot-d', 'sim-app', 'run-d', true);
  assert.equal(late.ok, false, 'the free device is not handed to a newcomer');
  assert.equal(late.ok ? undefined : late.conflict.kind, 'scoped-wait');
  assert.equal(openWindows(await registry.snapshot()).length, 0);
  // run-z frees the token: the head is served first, the newcomer after it.
  await registry.release({ slotId: 'slot-z', ownerRunId: 'run-z' });
  assert.equal((await take('slot-b', 'dual', 'run-b')).ok, true);
  assert.equal((await take('slot-d', 'sim-app', 'run-d')).ok, false);
});

test('a restoring run may reacquire its device; a parking run may not', () => {
  const at = (phase: MachineParkPhase) => isRunParkingForDevices(phase);
  for (const phase of [
    'intent-persisted',
    'runner-stopping',
    'resources-stopping',
    'parked',
  ] as const)
    assert.equal(at(phase), true, phase);
  for (const phase of ['resources-restoring', 'runner-reloading', 'restored', 'failed'] as const)
    assert.equal(at(phase), false, phase);
});

test('an outgoing leg resumed after a policy edit runs a fresh leg under the new policy', async (t) => {
  const counter = await sharedFixture(t);
  const counting = new CrashingStore(counter.storePath);
  assert.equal((await acquireShared(counter.open(counting), 'slot-a', 'run-a')).ok, true);
  const fx = await sharedFixture(t);
  const crashed = fx.open(new CrashingStore(fx.storePath, counting.writes + 4));
  assert.equal((await acquireShared(crashed, 'slot-a', 'run-a')).ok, true);
  await assert.rejects(
    crashed.release({ slotId: 'slot-a', ownerRunId: 'run-a' }),
    /simulated gateway crash/,
  );
  const interrupted = latestHandoff(
    await new RuntimeCapabilityStore(fx.storePath).load(),
    DEVICE.physicalId,
  );
  assert.equal(interrupted?.state, 'outgoing', 'the crash lands inside the outgoing leg');
  assert.equal(interrupted?.outgoing?.binding.policyDigest, isolationPolicyDigest(POLICY));

  const edited: RuntimeCapabilityIsolationPolicy = {
    ...POLICY,
    allowDeviceWipe: true,
    outgoing: [...POLICY.outgoing, { step: 'reset-keychain' }],
  };
  fx.device.log.length = 0;
  const restarted = fx.open(undefined, {
    catalogForSlot: async (slotId) => ({
      slotId,
      project: 'pack',
      machine: 'm',
      capabilities: [sharedEntry()],
      sharedDevice: { device: DEVICE, policy: edited, metroPort: 8081 },
    }),
  });
  await restarted.recover();
  const handoff = latestHandoff(await restarted.snapshot(), DEVICE.physicalId);
  assert.equal(handoff?.state, 'clean');
  assert.notEqual(handoff?.id, interrupted?.id, 'a fresh leg, not the interrupted one');
  assert.equal(handoff?.outgoing?.binding.policyDigest, isolationPolicyDigest(edited));
  assert.equal(handoff?.outgoing?.receipt?.policyDigest, isolationPolicyDigest(edited));
  assert.ok(fx.device.log.includes('reset-keychain'), 'the new step ran');
  assert.ok(fx.device.empty);
});
