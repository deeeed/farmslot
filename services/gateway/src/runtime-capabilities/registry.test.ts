import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { beforeEach, type TestContext } from 'node:test';

import {
  recordingTargetClaimKey,
  resolveRecipeProofRequirements,
  type RuntimeCapabilityAcquireParams,
  type RuntimeCapabilityCatalogEntry,
  type RuntimeCapabilityLifecycleEvent,
  type RuntimeCapabilityProviderActionRef,
} from '@farmslot/protocol';

import { CapabilityResourceChanges } from '../resources/capability-changes.js';
import { GatewayResourceRevisions } from '../resources/revisions.js';

import { deviceTargetExtraVars } from './device-target.js';
import {
  type RuntimeCapabilityClaimGrant,
  runtimeCapabilityProviderDigest,
  RuntimeCapabilityRegistry,
} from './registry.js';
import { RUNTIME_CAPABILITY_TERMINAL_FENCE_TTL_MS, RuntimeCapabilityStore } from './store.js';

const SLOT = 'slot-a';
const FIXTURE_NOW = Date.parse('2026-08-11T00:00:00.000Z');

beforeEach((t) => {
  // The fixture registry, store compaction and restarted registries share one clock.
  assert.ok('mock' in t);
  t.mock.timers.enable({ apis: ['Date'], now: FIXTURE_NOW });
});

test('run eviction checks exact owners across slots and retains deferred provider cleanup', async (t) => {
  const { registry, actions } = await fixture(t, [entry('app')]);
  assert.equal((await acquire(registry, 'app', 'retained-run')).ok, true);
  assert.equal(
    (
      await registry.acquire({
        slotId: 'slot-b',
        capabilityId: 'app',
        ownerRunId: 'sibling-run',
        proofRequirement: { capabilityId: 'app', reason: 'sibling', mode: 'state' },
      })
    ).ok,
    true,
  );
  actions.length = 0;
  await assert.rejects(registry.assertRunReleased('retained-run'), /still owns capability app/);
  await registry.releaseOwnership(SLOT, 'retained-run');
  await assert.rejects(registry.assertRunReleased('retained-run'), /finish provider cleanup/);
  assert.deepEqual(actions, [], 'inspection and logical release do not stop providers');
  await registry.stopWarmProviders(SLOT);
  await registry.assertRunReleased('retained-run');
  await assert.rejects(registry.assertRunReleased('sibling-run'), /on slot slot-b/);
  assert.equal((await registry.status({ slotId: 'slot-b' })).leases[0]?.state, 'acquired');
});

function holdsProviderForTest(lease: { state: string }): boolean {
  return ['acquiring', 'acquired', 'releasing'].includes(lease.state);
}

test('terminal shutdown refuses foreign slot owners, device conflicts and an unavailable guard', async (t) => {
  const { registry } = await fixture(t, [entry('device')], {
    assertTargetAvailable: async (input) =>
      input.slotId === SLOT ? 'SIM-A is held by another slot' : null,
  });
  assert.equal(
    (
      await registry.acquire({
        slotId: 'other-slot',
        capabilityId: 'device',
        ownerRunId: 'live-child',
        proofRequirement: { capabilityId: 'device', reason: 'fixture', mode: 'state' },
      })
    ).ok,
    true,
  );
  let called = false;
  const shutdown = async () => {
    called = true;
  };
  const device = await registry.withSlotResourceShutdown(
    SLOT,
    'finished-run',
    'simulator',
    true,
    shutdown,
  );
  assert.equal(device.ok, false);
  if (!device.ok) assert.match(device.reason, /SIM-A/);
  const foreign = await registry.withSlotResourceShutdown(
    'other-slot',
    'finished-run',
    'metro',
    false,
    shutdown,
  );
  assert.equal(foreign.ok, false);
  if (!foreign.ok) assert.match(foreign.reason, /Another runtime capability owner/);
  const noGuard = (await fixture(t, [])).registry;
  const unavailable = await noGuard.withSlotResourceShutdown(
    SLOT,
    'finished-run',
    'simulator',
    true,
    shutdown,
  );
  assert.equal(unavailable.ok, false);
  if (!unavailable.ok) assert.match(unavailable.reason, /inspection is unavailable/);
  assert.equal(called, false);
});

test(
  'an in-flight device shutdown reaches other slots as a device holder, not a wait',
  { timeout: 5_000 },
  async (t) => {
    const device: RuntimeCapabilityCatalogEntry = {
      ...entry('device'),
      cost: { class: 'low', resources: [{ id: 'sim', kind: 'device', access: 'exclusive' }] },
    };
    const seen: unknown[] = [];
    const { registry } = await fixture(t, [device], {
      assertTargetAvailable: async (input) => {
        seen.push(input.controls);
        return input.controls?.some((control) => control.slotId !== input.slotId)
          ? 'another slot is stopping this device'
          : null;
      },
    });
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const cleanup = registry.withSlotResourceShutdown(
      SLOT,
      'finished-run',
      'ios-sim',
      true,
      async () => {
        enter();
        await released;
      },
    );
    await entered;
    const acquire = () =>
      registry.acquire({
        slotId: 'other-slot',
        capabilityId: 'device',
        ownerRunId: 'next-run',
        proofRequirement: { capabilityId: 'device', reason: 'validation', mode: 'state' },
      });
    try {
      const refused = await acquire();
      assert.equal(refused.ok, false);
      if (!refused.ok) assert.match(refused.conflict.reason, /stopping this device/);
    } finally {
      release();
    }
    await cleanup;
    assert.equal((await acquire()).ok, true);
    const control = { slotId: SLOT, ownerRunId: 'finished-run', resourceId: 'ios-sim' };
    assert.deepEqual(seen, [[], [control], []]);
  },
);

// F330: mini-mme-3's stuck teardown held every slot's boots, teardowns and acquires.
test("a stuck runtime control holds only its own slot's queue", { timeout: 5_000 }, async (t) => {
  const { registry } = await fixture(t, [entry('app')]);
  let release!: () => void;
  const stuck = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = registry.withSlotResourceShutdown(SLOT, 'stuck-run', 'server', false, () => stuck);
  let waited = false;
  let secondRan = false;
  const second = registry.withSlotResourceShutdown(
    SLOT,
    'stuck-run',
    'browser',
    false,
    async () => {
      secondRan = true;
    },
    () => {
      waited = true;
    },
  );
  try {
    assert.deepEqual(
      await registry.withSlotResourceShutdown(
        'slot-b',
        'other-run',
        'server',
        false,
        async () => 'ok',
      ),
      { ok: true, value: 'ok' },
    );
    const acquired = await registry.acquire({
      slotId: 'slot-b',
      capabilityId: 'app',
      ownerRunId: 'other-run',
      proofRequirement: { capabilityId: 'app', reason: 'validation', mode: 'state' },
    });
    assert.equal(acquired.ok, true);
    assert.equal(waited, true, "the stuck slot's next control waits its turn");
    assert.equal(secondRan, false);
  } finally {
    release();
  }
  assert.deepEqual(await first, { ok: true, value: undefined });
  assert.deepEqual(await second, { ok: true, value: undefined });
  assert.equal(secondRan, true);
});

test('retiring run ownership preserves foreign leases and defers provider shutdown explicitly', async (t) => {
  const { registry, actions } = await fixture(t, [entry('shared', 'shared')]);
  assert.equal((await acquire(registry, 'shared', 'ending-run')).ok, true);
  assert.equal((await acquire(registry, 'shared', 'foreign-run')).ok, true);
  actions.length = 0;
  const result = await registry.releaseOwnership(SLOT, 'ending-run');
  assert.equal(result.ok, true);
  assert.equal(actions.length, 0);
  assert.equal(result.released.length, 1);
  assert.ok(result.released[0].providerCleanupDeferred);
  const current = await registry.status({ slotId: SLOT });
  assert.equal(
    current.leases.find((lease) => lease.owner.runId === 'foreign-run')?.state,
    'acquired',
  );
  const blocked = await registry.stopWarmProviders(SLOT);
  assert.ok(blocked.stillHeld.length);
  await registry.releaseOwnership(SLOT, 'foreign-run');
  const refused = await acquire(registry, 'shared', 'next-run');
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.match(refused.conflict.reason, /Provider cleanup is deferred/);
  const stopped = await registry.stopWarmProviders(SLOT);
  assert.equal(stopped.failures.length, 0);
  assert.equal(actions.filter((action) => action === 'shared.release').length, 1);
  assert.equal((await acquire(registry, 'shared', 'next-run')).ok, true);
});

test('foreign occupancy defers providers that were already warm', async (t) => {
  let now = Date.parse('2026-08-11T00:00:00Z');
  const { registry, actions } = await fixture(t, [{ ...entry('app'), keepWarmMs: 1000 }], {
    now: () => new Date(now),
  });
  assert.equal((await acquire(registry, 'app', 'ending-run')).ok, true);
  await registry.release({ slotId: SLOT, ownerRunId: 'ending-run' });
  actions.length = 0;
  await registry.releaseOwnership(SLOT, 'ending-run');
  now += 2000;
  await registry.cleanupExpiredWarmProviders();
  assert.equal(actions.length, 0);
  const lease = (await registry.status({ slotId: SLOT })).leases[0];
  assert.equal(lease.keepWarmUntil, undefined);
  assert.ok(lease.providerCleanupDeferred);
});

test('ordinary foreign release preserves a deferred provider and its dependencies', async (t) => {
  const { registry, actions } = await fixture(t, [
    entry('dep', 'shared'),
    entry('app', 'shared', ['dep']),
  ]);
  assert.equal((await acquire(registry, 'app', 'ending-run')).ok, true);
  assert.equal((await acquire(registry, 'app', 'foreign-run')).ok, true);
  await registry.releaseOwnership(SLOT, 'ending-run');
  actions.length = 0;
  await registry.release({ slotId: SLOT, ownerRunId: 'foreign-run', keepWarm: false });
  assert.equal(actions.length, 0);
  const retained = (await registry.status({ slotId: SLOT })).leases.filter(
    (lease) => lease.providerCleanupDeferred,
  );
  assert.equal(retained.length, 2);
});

test('deferred providers keep exclusive claims on the same slot', async (t) => {
  const claim = { id: 'capture-helper', access: 'exclusive' as const, scope: 'slot' as const };
  const { registry, actions } = await fixture(t, [
    claimEntry('app', claim),
    claimEntry('other', claim),
  ]);
  assert.equal((await acquire(registry, 'app', 'ending-run')).ok, true);
  await registry.releaseOwnership(SLOT, 'ending-run');
  actions.length = 0;
  assert.equal((await acquire(registry, 'other', 'next-run')).ok, false);
  assert.equal(actions.length, 0);
});

test('deferred provider refusal precedes newly configured dependency startup', async (t) => {
  const app = entry('app');
  const { registry, actions } = await fixture(t, [app, entry('new-dep')]);
  assert.equal((await acquire(registry, 'app', 'ending-run')).ok, true);
  await registry.releaseOwnership(SLOT, 'ending-run');
  app.dependencies = ['new-dep'];
  actions.length = 0;
  assert.equal((await acquire(registry, 'app', 'next-run')).ok, false);
  assert.equal(actions.length, 0);
});

test('shared provider cleanup unions dependency records and protects them after failure', async (t) => {
  let failParent = true;
  const { registry, actions } = await fixture(
    t,
    [entry('dep', 'shared'), entry('app', 'shared', ['dep'])],
    {
      runAction: async (_slot, action) =>
        action.kind === 'slot-action' && action.actionId === 'app.release' && failParent
          ? { ok: false, detail: 'parent still running' }
          : { ok: true },
    },
  );
  for (const owner of ['first', 'second'])
    assert.equal((await acquire(registry, 'app', owner)).ok, true);
  for (const owner of ['first', 'second']) await registry.releaseOwnership(SLOT, owner);
  actions.length = 0;
  const failed = await registry.stopWarmProviders(SLOT);
  assert.equal(failed.failures.length, 2);
  assert.deepEqual(actions, ['app.release']);
  assert.equal(failed.deferred.length, 2);
  // Normal release retries failed provider cleanup. Its deferred dependencies
  // remain protected until the parent is genuinely gone.
  failParent = false;
  for (const owner of ['first', 'second'])
    await registry.release({ slotId: SLOT, ownerRunId: owner, keepWarm: false });
  actions.length = 0;
  const stopped = await registry.stopWarmProviders(SLOT);
  assert.equal(stopped.failures.length, 0);
  assert.deepEqual(actions, ['app.release', 'dep.release']);
});

test('a surviving shared holder can reuse healthy providers while cleanup is deferred', async (t) => {
  const { registry, actions } = await fixture(t, [
    entry('dep', 'shared'),
    entry('app', 'shared', ['dep']),
  ]);
  for (const owner of ['ending-run', 'survivor'])
    assert.equal((await acquire(registry, 'app', owner)).ok, true);
  await registry.releaseOwnership(SLOT, 'ending-run');
  actions.length = 0;
  assert.equal((await acquire(registry, 'app', 'survivor')).ok, true);
  const result = await registry.acquire({
    slotId: SLOT,
    capabilityId: 'app',
    ownerRunId: 'survivor',
    proofRequirement: { capabilityId: 'app', reason: 'recheck', mode: 'state' },
    revalidateHealth: true,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(actions, ['app.health', 'dep.health']);
  assert.equal((await acquire(registry, 'app', 'new-owner')).ok, false);
});

function entry(
  id: string,
  sharePolicy: RuntimeCapabilityCatalogEntry['sharePolicy'] = 'exclusive',
  dependencies: string[] = [],
): RuntimeCapabilityCatalogEntry {
  const action = (name: string): RuntimeCapabilityProviderActionRef => ({
    kind: 'slot-action',
    actionId: `${id}.${name}`,
  });
  return {
    id,
    project: 'test-project',
    label: id,
    version: '1',
    dependencies,
    sharePolicy,
    cost: { class: 'low', resources: [] },
    actions: {
      acquire: action('acquire'),
      health: action('health'),
      release: action('release'),
    },
    releaseEffects: [`release ${id}`],
    provenance: {
      project: 'test-project',
      providerId: id,
      version: '1',
      digest: `digest-${id}`,
    },
    availability: { state: 'available' },
  };
}

async function fixture(
  t: TestContext,
  capabilities: RuntimeCapabilityCatalogEntry[],
  options: {
    onCommit?: ConstructorParameters<typeof RuntimeCapabilityRegistry>[0]['onCommit'];
    catalogForSlot?: ConstructorParameters<typeof RuntimeCapabilityRegistry>[0]['catalogForSlot'];
    pressureFor?: ConstructorParameters<typeof RuntimeCapabilityRegistry>[0]['pressureFor'];
    familyForRun?: ConstructorParameters<typeof RuntimeCapabilityRegistry>[0]['familyForRun'];
    runAction?: ConstructorParameters<typeof RuntimeCapabilityRegistry>[0]['runAction'];
    onEvent?: (event: RuntimeCapabilityLifecycleEvent) => void;
    storeFactory?: (storePath: string) => RuntimeCapabilityStore;
    isTerminalOwner?: ConstructorParameters<typeof RuntimeCapabilityRegistry>[0]['isTerminalOwner'];
    isLiveOwner?: ConstructorParameters<typeof RuntimeCapabilityRegistry>[0]['isLiveOwner'];
    recoveryStartedAtForRun?: ConstructorParameters<
      typeof RuntimeCapabilityRegistry
    >[0]['recoveryStartedAtForRun'];
    /** Machine each slot runs on, so `machine`-scoped claims can be exercised. */
    machineFor?: (slotId: string) => string | undefined;
    recordingCapability?: string;
    recordingOwnerMatches?: ConstructorParameters<
      typeof RuntimeCapabilityRegistry
    >[0]['recordingOwnerMatches'];
    onClaimGranted?: ConstructorParameters<typeof RuntimeCapabilityRegistry>[0]['onClaimGranted'];
    assertTargetAvailable?: ConstructorParameters<
      typeof RuntimeCapabilityRegistry
    >[0]['assertTargetAvailable'];
    now?: () => Date;
    captureProviderProcesses?: ConstructorParameters<
      typeof RuntimeCapabilityRegistry
    >[0]['captureProviderProcesses'];
    checkProviderCleanup?: ConstructorParameters<
      typeof RuntimeCapabilityRegistry
    >[0]['checkProviderCleanup'];
    providerProcessesGone?: ConstructorParameters<
      typeof RuntimeCapabilityRegistry
    >[0]['providerProcessesGone'];
  } = {},
) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'runtime-capability-registry-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const actions: string[] = [];
  /** Every provider action with the acquire parameters it was run for. */
  const actionCalls: Array<{
    action: string;
    parameters: Record<string, unknown>;
    declaredParameters: string[];
  }> = [];
  let nextLease = 0;
  const storePath = path.join(directory, 'leases.json');
  const store = options.storeFactory?.(storePath) ?? new RuntimeCapabilityStore(storePath);
  const registry = new RuntimeCapabilityRegistry({
    store,
    recordingOwnerMatches: options.recordingOwnerMatches ?? (() => true),
    onCommit: options.onCommit,
    captureProviderProcesses: options.captureProviderProcesses,
    checkProviderCleanup: options.checkProviderCleanup,
    providerProcessesGone: options.providerProcessesGone,
    catalogForSlot:
      options.catalogForSlot ??
      (async (slotId) => ({
        slotId,
        project: 'test-project',
        ...(options.recordingCapability
          ? { recordingCapability: options.recordingCapability }
          : {}),
        ...(options.machineFor?.(slotId) ? { machine: options.machineFor(slotId)! } : {}),
        capabilities,
      })),
    runAction: async (_slotId, action, parameters, declaredParameters) => {
      const name =
        action.kind === 'resource'
          ? `${action.resourceId}.${action.action}`
          : action.kind === 'slot-action'
            ? action.actionId
            : action.kind;
      actions.push(name);
      actionCalls.push({ action: name, parameters, declaredParameters: [...declaredParameters] });
      return options.runAction
        ? options.runAction(_slotId, action, parameters, declaredParameters)
        : { ok: true };
    },
    ...(options.pressureFor ? { pressureFor: options.pressureFor } : {}),
    ...(options.familyForRun ? { familyForRun: options.familyForRun } : {}),
    ...(options.onEvent ? { onEvent: options.onEvent } : {}),
    ...(options.isTerminalOwner ? { isTerminalOwner: options.isTerminalOwner } : {}),
    ...(options.isLiveOwner ? { isLiveOwner: options.isLiveOwner } : {}),
    ...(options.recoveryStartedAtForRun
      ? { recoveryStartedAtForRun: options.recoveryStartedAtForRun }
      : {}),
    ...(options.assertTargetAvailable
      ? { assertTargetAvailable: options.assertTargetAvailable }
      : {}),
    ...(options.onClaimGranted ? { onClaimGranted: options.onClaimGranted } : {}),
    leaseId: () => `lease-${++nextLease}`,
    now: options.now ?? (() => new Date(FIXTURE_NOW)),
  });
  return { registry, actions, actionCalls, store, storePath };
}

function acquire(
  registry: RuntimeCapabilityRegistry,
  capabilityId: string,
  ownerRunId: string,
  ownerFamilyId?: string,
) {
  return registry.acquire({
    slotId: SLOT,
    capabilityId,
    ownerRunId,
    ...(ownerFamilyId ? { ownerFamilyId } : {}),
    proofRequirement: {
      capabilityId,
      reason: `prove ${capabilityId}`,
      mode: 'state',
    },
  });
}

test('capability observations advance only after durable state and keep no-op releases quiet', async (t) => {
  const revisions = new GatewayResourceRevisions();
  t.after(() => revisions.dispose());
  const changes = new CapabilityResourceChanges(revisions);
  let file = '';
  let commits = 0;
  const { registry } = await fixture(t, [entry('observed')], {
    storeFactory: (location) => {
      file = location;
      return new RuntimeCapabilityStore(location);
    },
    onCommit(snapshot) {
      const persisted = JSON.parse(readFileSync(file, 'utf8'));
      assert.deepEqual(persisted.leases, JSON.parse(JSON.stringify(snapshot.leases)));
      changes.committed(snapshot);
      commits++;
    },
  });
  const key = { family: 'capabilities' } as const;
  assert.equal((await acquire(registry, 'observed', 'observer-owner')).ok, true);
  assert(commits > 0);
  assert(revisions.revision(key) > 0);
  assert(revisions.revision({ family: 'capabilities', slotId: SLOT }) > 0);
  assert(revisions.revision({ family: 'capability', capabilityId: 'observed' }) > 0);
  assert.equal((await registry.status({ slotId: SLOT })).leases[0].state, 'acquired');
  const beforeRelease = revisions.revision(key);
  await registry.release({ slotId: SLOT, ownerRunId: 'observer-owner', keepWarm: false });
  assert(revisions.revision(key) > beforeRelease);
  const afterRelease = revisions.revision(key);
  await registry.release({ slotId: SLOT, ownerRunId: 'observer-owner', keepWarm: false });
  assert.equal(revisions.revision(key), afterRelease);
  const slotBefore = revisions.revision({ family: 'capabilities', slotId: SLOT });
  assert.equal(
    (
      await registry.acquire({
        slotId: 'other-slot',
        capabilityId: 'observed',
        ownerRunId: 'other-owner',
        proofRequirement: {
          capabilityId: 'observed',
          reason: 'Other slot observation',
          mode: 'state',
        },
      })
    ).ok,
    true,
  );
  assert.equal(
    revisions.revision({ family: 'capabilities', slotId: SLOT }),
    slotBefore,
    'A foreign slot commit changes the aggregate queue without advancing unchanged slot facts',
  );
});

test('a failed capability store write cannot publish a committed observation', async (t) => {
  let commits = 0;
  class FailedStore extends RuntimeCapabilityStore {
    override async replace(): Promise<void> {
      throw new Error('capability write refused');
    }
  }
  const { registry } = await fixture(t, [entry('uncommitted')], {
    storeFactory: (location) => new FailedStore(location),
    onCommit() {
      commits++;
    },
  });
  await assert.rejects(
    acquire(registry, 'uncommitted', 'uncommitted-owner'),
    /capability write refused/,
  );
  assert.equal(commits, 0);
});

function batchRequests(ids: string[], ownerRunId = 'run-a'): RuntimeCapabilityAcquireParams[] {
  return ids.map((capabilityId) => ({
    slotId: SLOT,
    capabilityId,
    ownerRunId,
    proofRequirement: { capabilityId, reason: `prove ${capabilityId}`, mode: 'state' },
    revalidateHealth: true,
  }));
}

test('posture batch rolls back new roots and dependencies while preserving pre-held and foreign leases', async (t) => {
  const { registry, actions } = await fixture(
    t,
    [
      entry('held'),
      entry('foreign'),
      entry('dependency'),
      entry('parent', 'exclusive', ['held', 'dependency']),
      entry('unavailable'),
    ],
    {
      runAction: async (_slot, action) => ({
        ok: !(action.kind === 'slot-action' && action.actionId === 'unavailable.acquire'),
        detail: 'injected provider start failure',
      }),
    },
  );
  assert.equal((await acquire(registry, 'held', 'run-a')).ok, true);
  assert.equal((await acquire(registry, 'foreign', 'foreign-run')).ok, true);
  actions.length = 0;
  const result = await registry.acquireBatch(batchRequests(['parent', 'unavailable']));
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.completed, 1);
    assert.equal(result.cleanupFailures.length, 0);
  }
  assert.deepEqual(
    actions.filter((action) => action.endsWith('.release')),
    ['unavailable.release', 'parent.release', 'dependency.release'],
  );
  const leases = (await registry.status({ slotId: SLOT })).leases;
  assert.equal(leases.find((lease) => lease.capabilityId === 'held')?.state, 'acquired');
  assert.equal(leases.find((lease) => lease.owner.runId === 'foreign-run')?.state, 'acquired');
  assert.equal(leases.find((lease) => lease.capabilityId === 'parent')?.state, 'released');
  assert.equal(leases.find((lease) => lease.capabilityId === 'dependency')?.state, 'released');
});

test('batch rollback retains failed cleanup identity and never reports its provider stopped', async (t) => {
  const { registry } = await fixture(t, [entry('started'), entry('unavailable')], {
    runAction: async (_slot, action) => ({
      ok: !(
        action.kind === 'slot-action' &&
        ['unavailable.acquire', 'started.release'].includes(action.actionId)
      ),
      detail: 'injected failure',
    }),
  });
  const result = await registry.acquireBatch(batchRequests(['started', 'unavailable']));
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.cleanupFailures.length, 1);
    assert.equal(result.cleanupFailures[0]?.capabilityId, 'started');
    const lease = (await registry.status({ slotId: SLOT })).leases.find(
      (item) => item.id === result.cleanupFailures[0]?.leaseId,
    );
    assert.equal(lease?.state, 'error');
    assert.match(lease?.cleanupFailure ?? '', /injected failure/);
  }
});

test('an acquisition queued during batch rollback survives outside that operation', async (t) => {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { registry } = await fixture(
    t,
    [entry('started'), entry('unavailable'), entry('independent')],
    {
      runAction: async (_slot, action) => {
        if (action.kind === 'slot-action' && action.actionId === 'started.acquire') {
          enter();
          await held;
        }
        return {
          ok: !(action.kind === 'slot-action' && action.actionId === 'unavailable.acquire'),
        };
      },
    },
  );
  const batch = registry.acquireBatch(batchRequests(['started', 'unavailable']));
  await entered;
  const independent = acquire(registry, 'independent', 'run-a');
  release();
  assert.equal((await batch).ok, false);
  assert.equal((await independent).ok, true);
  const leases = (await registry.status({ slotId: SLOT })).leases;
  assert.equal(leases.find((lease) => lease.capabilityId === 'started')?.state, 'released');
  assert.equal(leases.find((lease) => lease.capabilityId === 'independent')?.state, 'acquired');
});

test('acquire is idempotent and exclusive conflicts expose owner and reason', async (t) => {
  const { registry, actions } = await fixture(t, [entry('browser')]);
  const first = await acquire(registry, 'browser', 'run-a');
  assert.equal(first.ok, true);
  if (!first.ok) return;

  const repeated = await acquire(registry, 'browser', 'run-a');
  assert.equal(repeated.ok, true);
  if (!repeated.ok) return;
  assert.equal(repeated.idempotent, true);
  assert.equal(repeated.lease.id, first.lease.id);
  assert.equal(actions.filter((action) => action === 'browser.acquire').length, 1);

  const conflict = await acquire(registry, 'browser', 'run-b');
  assert.equal(conflict.ok, false);
  if (conflict.ok) return;
  assert.equal(conflict.conflict.kind, 'lease-conflict');
  if (conflict.conflict.kind !== 'lease-conflict') return;
  assert.equal(conflict.conflict.owner.runId, 'run-a');
  assert.match(conflict.conflict.reason, /owned by run-a/);
});

test('explicit dependency requirements survive successful idempotent acquisition', async (t) => {
  for (const revalidateHealth of [false, true]) {
    const { registry } = await fixture(t, [entry('client', 'exclusive', ['sim']), entry('sim')]);
    assert.equal((await acquire(registry, 'client', 'run-a')).ok, true);
    const before = (await registry.status({ slotId: SLOT })).proofPlans['run-a']!;
    assert.deepEqual(
      before.requirements.map((item) => item.capabilityId),
      ['client'],
    );
    const request: RuntimeCapabilityAcquireParams = {
      slotId: SLOT,
      capabilityId: 'sim',
      ownerRunId: 'run-a',
      proofRequirement: { capabilityId: 'sim', mode: 'mixed', reason: 'Observe simulator state' },
      revalidateHealth,
    };
    const explicit = await registry.acquire(request);
    assert.equal(explicit.ok, true);
    if (!explicit.ok) return;
    assert.equal(explicit.idempotent, true);
    const plan = (await registry.status({ slotId: SLOT })).proofPlans['run-a']!;
    assert.deepEqual(plan.requirements, [...before.requirements, request.proofRequirement]);
    assert.deepEqual(
      resolveRecipeProofRequirements({
        required: { resources: ['client', 'sim'], proofRequirements: [] },
        owner: { ownerRunId: 'run-a', slotId: SLOT },
        plan,
      }).missingRequirements,
      [],
    );

    assert.equal(
      (
        await registry.acquire({
          ...request,
          proofRequirement: { ...request.proofRequirement, reason: 'A later default' },
        })
      ).ok,
      true,
    );
    assert.deepEqual((await registry.status({ slotId: SLOT })).proofPlans['run-a'], plan);
    const changed = await registry.acquire({ ...request, parameters: { target: 'different' } });
    assert.equal(changed.ok, false);
    assert.deepEqual((await registry.status({ slotId: SLOT })).proofPlans['run-a'], plan);
  }
});

test('acquire validates typed parameters before running provider actions', async (t) => {
  const parameterized = {
    ...entry('browser'),
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['viewport'],
      properties: { viewport: { type: 'string', enum: ['desktop', 'mobile'] } },
    },
  };
  const { registry, actions } = await fixture(t, [parameterized]);

  const invalid = await registry.acquire({
    slotId: SLOT,
    capabilityId: 'browser',
    ownerRunId: 'run-a',
    parameters: { viewport: 'television' },
    proofRequirement: {
      capabilityId: 'browser',
      reason: 'visual proof',
      mode: 'visual',
    },
  });
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.equal(invalid.conflict.kind, 'invalid-request');
  assert.equal(actions.length, 0);

  const valid = await registry.acquire({
    slotId: SLOT,
    capabilityId: 'browser',
    ownerRunId: 'run-a',
    parameters: { viewport: 'desktop' },
    proofRequirement: {
      capabilityId: 'browser',
      reason: 'visual proof',
      mode: 'visual',
    },
  });
  assert.equal(valid.ok, true);
});

test('exclusive resource claims conflict across different capability ids', async (t) => {
  const first = {
    ...entry('browser-a'),
    cost: {
      class: 'high' as const,
      resources: [{ id: 'cdp-port', access: 'exclusive' as const, kind: 'port' as const }],
    },
  };
  const second = {
    ...entry('browser-b'),
    cost: {
      class: 'high' as const,
      resources: [{ id: 'cdp-port', access: 'shared' as const, kind: 'port' as const }],
    },
  };
  const { registry } = await fixture(t, [first, second]);
  await acquire(registry, 'browser-a', 'run-a');

  const result = await acquire(registry, 'browser-b', 'run-b');
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.conflict.kind, 'lease-conflict');
  assert.match(result.conflict.reason, /Resource 'cdp-port'.*browser-a.*run-a/);
});

test('shared providers reference-count holders and release only after the final lease', async (t) => {
  const { registry, actions } = await fixture(t, [entry('gateway', 'shared')]);
  const first = await acquire(registry, 'gateway', 'run-a');
  const second = await acquire(registry, 'gateway', 'run-b');
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  if (!first.ok || !second.ok) return;
  assert.equal(actions.filter((action) => action === 'gateway.acquire').length, 1);

  const status = await registry.status({ slotId: SLOT });
  assert.deepEqual(
    status.leases
      .filter((lease) => lease.state === 'acquired')
      .map((lease) => lease.referenceCount),
    [2, 2],
  );

  const sharedRelease = await registry.release({
    slotId: SLOT,
    ownerRunId: 'run-a',
    leaseId: first.lease.id,
  });
  assert.deepEqual(sharedRelease.effects, []);
  assert.equal(actions.includes('gateway.release'), false);
  const retained = await registry.status({ slotId: SLOT, ownerRunId: 'run-b' });
  assert.equal(retained.leases.find((lease) => lease.id === second.lease.id)?.referenceCount, 1);

  await registry.release({ slotId: SLOT, ownerRunId: 'run-b', leaseId: second.lease.id });
  assert.equal(actions.filter((action) => action === 'gateway.release').length, 1);
});

test('family cleanup releases every sibling lease while slot cleanup includes orphan owners', async (t) => {
  const { registry, actions } = await fixture(t, [entry('gateway', 'shared')]);
  assert.equal((await acquire(registry, 'gateway', 'run-a', 'family-a')).ok, true);
  assert.equal((await acquire(registry, 'gateway', 'run-b', 'family-a')).ok, true);
  assert.equal((await acquire(registry, 'gateway', 'run-c', 'family-b')).ok, true);
  assert.equal((await acquire(registry, 'gateway', 'orphan-run')).ok, true);
  actions.length = 0;

  const familyRelease = await registry.releaseFamily(SLOT, 'family-a');
  assert.equal(familyRelease.ok, true);
  assert.deepEqual(
    familyRelease.released.map((lease) => lease.owner.runId),
    ['run-a', 'run-b'],
  );
  assert.equal(actions.includes('gateway.release'), false);

  const activeAfterFamily = (await registry.status({ slotId: SLOT })).leases.filter(
    (lease) => lease.state === 'acquired',
  );
  assert.deepEqual(
    activeAfterFamily.map((lease) => lease.owner.runId),
    ['run-c', 'orphan-run'],
  );

  const slotRelease = await registry.releaseSlot(SLOT);
  assert.equal(slotRelease.ok, true);
  assert.deepEqual(
    slotRelease.released.map((lease) => lease.owner.runId),
    ['run-c', 'orphan-run'],
  );
  assert.equal(actions.filter((action) => action === 'gateway.release').length, 1);
});

test('run and family cleanup includes a familyless current-run lease and explicit family owners', async (t) => {
  const { registry } = await fixture(t, [entry('gateway', 'shared')]);
  assert.equal((await acquire(registry, 'gateway', 'current-run')).ok, true);
  assert.equal((await acquire(registry, 'gateway', 'current-family-run', 'family-a')).ok, true);
  assert.equal((await acquire(registry, 'gateway', 'sibling-run', 'family-a')).ok, true);
  assert.equal((await acquire(registry, 'gateway', 'unrelated-run', 'family-b')).ok, true);

  const result = await registry.releaseRunAndFamily(SLOT, 'current-run', 'family-a');
  assert.equal(result.ok, true);
  assert.deepEqual(
    result.released.map((lease) => lease.owner.runId),
    ['current-run', 'current-family-run', 'sibling-run'],
  );
  assert.deepEqual(
    (await registry.status({ slotId: SLOT })).leases
      .filter((lease) => lease.state === 'acquired')
      .map((lease) => lease.owner.runId),
    ['unrelated-run'],
  );
});

test('release orders owning capabilities before dependencies even when all owner leases are roots', async (t) => {
  const { registry, actions } = await fixture(t, [
    entry('dependency', 'shared'),
    entry('parent', 'exclusive', ['dependency']),
  ]);
  const acquired = await acquire(registry, 'parent', 'run-a');
  assert.equal(acquired.ok, true);
  actions.length = 0;

  const retainedDependency = await registry.release({
    slotId: SLOT,
    ownerRunId: 'run-a',
    capabilityId: 'dependency',
  });
  assert.deepEqual(retainedDependency.effects, []);
  assert.deepEqual(
    retainedDependency.retained.map((lease) => lease.capabilityId),
    ['dependency'],
  );

  const released = await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });
  assert.equal(released.ok, true);
  assert.deepEqual(
    actions.filter((action) => action.endsWith('.release')),
    ['parent.release', 'dependency.release'],
  );
  assert.deepEqual(
    released.released.map((lease) => lease.capabilityId),
    ['parent', 'dependency'],
  );
});

test('release orders every selected parent before their shared dependency', async (t) => {
  const { registry, actions } = await fixture(t, [
    entry('dependency', 'shared'),
    entry('parent-a', 'exclusive', ['dependency']),
    entry('parent-b', 'exclusive', ['dependency']),
  ]);
  assert.equal((await acquire(registry, 'parent-a', 'run-a')).ok, true);
  assert.equal((await acquire(registry, 'parent-b', 'run-a')).ok, true);
  actions.length = 0;

  const released = await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });
  assert.equal(released.ok, true);
  assert.deepEqual(
    actions.filter((action) => action.endsWith('.release')),
    ['parent-a.release', 'parent-b.release', 'dependency.release'],
  );
  assert.deepEqual(
    released.released.map((lease) => lease.capabilityId),
    ['parent-a', 'parent-b', 'dependency'],
  );
});

test('lifecycle events publish only after acquired and released snapshots are durable', async (t) => {
  class DelayedStore extends RuntimeCapabilityStore {
    override async replace(snapshot: Parameters<RuntimeCapabilityStore['replace']>[0]) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      await super.replace(snapshot);
    }
  }

  let registry!: RuntimeCapabilityRegistry;
  const observedStates: Array<Promise<{ kind: string; state: string | undefined }>> = [];
  const result = await fixture(t, [entry('browser')], {
    storeFactory: (storePath) => new DelayedStore(storePath),
    onEvent: (event) => {
      if (event.kind !== 'acquired' && event.kind !== 'released') return;
      observedStates.push(
        registry.status({ slotId: SLOT }).then((status) => ({
          kind: event.kind,
          state: status.leases.find((lease) => lease.id === event.leaseId)?.state,
        })),
      );
    },
  });
  registry = result.registry;

  assert.equal((await acquire(registry, 'browser', 'run-a')).ok, true);
  assert.equal((await registry.release({ slotId: SLOT, ownerRunId: 'run-a' })).ok, true);
  assert.deepEqual(await Promise.all(observedStates), [
    { kind: 'acquired', state: 'acquired' },
    { kind: 'released', state: 'released' },
  ]);
});

test('failed parent acquire rolls back the provider and newly acquired dependencies', async (t) => {
  const { registry, actions } = await fixture(
    t,
    [entry('dependency', 'shared'), entry('parent', 'exclusive', ['dependency'])],
    {
      runAction: async (_slot, action) => ({
        ok: !(action.kind === 'slot-action' && action.actionId === 'parent.acquire'),
        detail:
          action.kind === 'slot-action' && action.actionId === 'parent.acquire'
            ? 'parent start failed'
            : undefined,
      }),
    },
  );

  const result = await acquire(registry, 'parent', 'run-a');
  assert.equal(result.ok, false);
  assert.deepEqual(
    actions.filter((action) => action.endsWith('.release')),
    ['parent.release', 'dependency.release'],
  );
  assert.deepEqual(
    (await registry.status({ slotId: SLOT })).leases.map((lease) => lease.state),
    ['released', 'released'],
  );
});

test('failed parent health rolls back the provider and newly acquired dependencies', async (t) => {
  const { registry, actions } = await fixture(
    t,
    [entry('dependency', 'shared'), entry('parent', 'exclusive', ['dependency'])],
    {
      runAction: async (_slot, action) => ({
        ok: !(action.kind === 'slot-action' && action.actionId === 'parent.health'),
        detail:
          action.kind === 'slot-action' && action.actionId === 'parent.health'
            ? 'parent is unhealthy'
            : undefined,
      }),
    },
  );

  const result = await acquire(registry, 'parent', 'run-a');
  assert.equal(result.ok, false);
  assert.deepEqual(
    actions.filter((action) => action.endsWith('.release')),
    ['parent.release', 'dependency.release'],
  );
  assert.deepEqual(
    (await registry.status({ slotId: SLOT })).leases.map((lease) => lease.state),
    ['released', 'released'],
  );
});

test('a thrown provider action records cleanup failure without claiming release', async (t) => {
  const { registry } = await fixture(t, [entry('browser')], {
    runAction: async (_slot, action) => {
      if (action.kind !== 'slot-action') return { ok: true };
      if (action.actionId === 'browser.acquire') throw new Error('spawn exploded');
      if (action.actionId === 'browser.release') return { ok: false, detail: 'stop refused' };
      return { ok: true };
    },
  });

  const result = await acquire(registry, 'browser', 'run-a');
  assert.equal(result.ok, false);
  const status = await registry.status({ slotId: SLOT });
  assert.equal(status.leases[0]?.state, 'error');
  assert.equal(status.leases[0]?.cleanupFailure, 'stop refused');
  assert(status.events.some((event) => event.kind === 'cleanup-failed'));
  assert.equal(
    status.events.some((event) => event.kind === 'released'),
    false,
  );
});

test('unresolved cleanup blocks acquisition and can be retried by the lease owner', async (t) => {
  let releaseFails = true;
  const { registry } = await fixture(t, [entry('browser')], {
    runAction: async (_slot, action) => {
      if (action.kind !== 'slot-action') return { ok: true };
      if (action.actionId === 'browser.release' && releaseFails) {
        return { ok: false, detail: 'profile still locked' };
      }
      return { ok: true };
    },
  });
  const acquired = await acquire(registry, 'browser', 'run-a');
  assert.equal(acquired.ok, true);
  const failedRelease = await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });
  assert.equal(failedRelease.ok, false);
  assert.deepEqual(failedRelease.effects, []);

  const blocked = await acquire(registry, 'browser', 'run-b');
  assert.equal(blocked.ok, false);
  if (!blocked.ok) {
    assert.equal(blocked.conflict.kind, 'lease-conflict');
    assert.match(blocked.conflict.reason, /unresolved cleanup.*profile still locked/);
  }

  releaseFails = false;
  const retried = await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });
  assert.equal(retried.ok, true);
  assert.deepEqual(retried.effects, ['release browser']);
  assert.equal(retried.released[0]?.state, 'released');
  assert.equal((await acquire(registry, 'browser', 'run-b')).ok, true);
});

test('a queued pressure rejection retries the same lease without cancelling another owner', async (t) => {
  let pressured = true;
  const { registry, actions } = await fixture(
    t,
    [entry('dependency', 'shared'), entry('browser', 'exclusive', ['dependency'])],
    {
      pressureFor: async () =>
        pressured
          ? {
              kind: 'host-pressure',
              severity: 'critical',
              reason: 'memory pressure',
              queued: true,
            }
          : null,
    },
  );
  const queued = await registry.acquire({
    slotId: SLOT,
    capabilityId: 'browser',
    ownerRunId: 'run-a',
    parameters: { attempt: 'queued' },
    queueOnPressure: true,
    proofRequirement: { capabilityId: 'browser', reason: 'visual proof', mode: 'visual' },
  });
  assert.equal(queued.ok, false);
  const queuedStatus = await registry.status({ slotId: SLOT });
  assert.equal(queuedStatus.leases[0]?.state, 'queued');
  assert.deepEqual(queuedStatus.pressure, {
    kind: 'host-pressure',
    severity: 'critical',
    reason: 'memory pressure',
    queued: true,
  });
  assert.equal(actions.length, 0);

  pressured = false;
  const retried = await registry.acquire({
    slotId: SLOT,
    capabilityId: 'browser',
    ownerRunId: 'run-a',
    parameters: { attempt: 'retried' },
    proofRequirement: { capabilityId: 'browser', reason: 'visual proof', mode: 'visual' },
  });
  assert.equal(retried.ok, true);
  if (!retried.ok) return;
  assert.equal(retried.lease.id, 'lease-1');
  assert.equal(retried.lease.state, 'acquired');
  assert.deepEqual(retried.lease.parameters, { attempt: 'retried' });
  assert.deepEqual(retried.lease.dependencyLeaseIds, ['lease-2']);
  assert.equal((await registry.status({ slotId: SLOT })).pressure, undefined);
  assert.equal(actions.filter((action) => action === 'browser.acquire').length, 1);

  actions.length = 0;
  const released = await registry.release({
    slotId: SLOT,
    ownerRunId: 'run-a',
    capabilityId: 'browser',
    leaseId: retried.lease.id,
  });
  assert.equal(released.ok, true);
  assert.deepEqual(
    actions.filter((action) => action.endsWith('.release')),
    ['browser.release', 'dependency.release'],
  );
  assert.deepEqual(
    released.released.map((lease) => lease.capabilityId),
    ['browser', 'dependency'],
  );
});

test('force release retries cleanup with the current provider after provenance changes', async (t) => {
  const browser = entry('browser');
  const { registry, actions } = await fixture(t, [browser]);
  await acquire(registry, 'browser', 'run-a');
  browser.provenance.digest = 'digest-browser-v2';

  const refused = await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });
  assert.equal(refused.ok, false);
  assert.match(refused.failures[0]?.reason ?? '', /provenance changed/);
  assert.equal(actions.includes('browser.release'), false);

  const forced = await registry.release({ slotId: SLOT, ownerRunId: 'run-a', force: true });
  assert.equal(forced.ok, true);
  assert.equal(forced.released[0]?.state, 'released');
  assert.equal(actions.filter((action) => action === 'browser.release').length, 1);
});

test('an errored shared sibling does not suppress final provider release', async (t) => {
  const gateway = entry('gateway', 'shared');
  const originalDigest = gateway.provenance.digest;
  const { registry, actions } = await fixture(t, [gateway]);
  await acquire(registry, 'gateway', 'run-a');
  await acquire(registry, 'gateway', 'run-b');

  gateway.provenance.digest = 'digest-gateway-v2';
  const failed = await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });
  assert.equal(failed.ok, false);
  gateway.provenance.digest = originalDigest;

  const released = await registry.release({ slotId: SLOT, ownerRunId: 'run-b' });
  assert.equal(released.ok, true);
  assert.deepEqual(released.effects, ['release gateway']);
  assert.equal(actions.filter((action) => action === 'gateway.release').length, 1);
});

test('a queued sibling does not suppress provider release by the acquired holder', async (t) => {
  let pressured = false;
  const { registry, actions } = await fixture(t, [entry('browser')], {
    pressureFor: async () =>
      pressured
        ? {
            kind: 'host-pressure',
            severity: 'critical',
            reason: 'memory pressure',
            queued: true,
          }
        : null,
  });
  await acquire(registry, 'browser', 'run-a');
  pressured = true;
  const queued = await registry.acquire({
    slotId: SLOT,
    capabilityId: 'browser',
    ownerRunId: 'run-b',
    queueOnPressure: true,
    proofRequirement: { capabilityId: 'browser', reason: 'visual proof', mode: 'visual' },
  });
  assert.equal(queued.ok, false);

  const released = await registry.release({
    slotId: SLOT,
    ownerRunId: 'run-a',
  });
  assert.equal(released.ok, true);
  assert.deepEqual(released.effects, ['release browser']);
  assert.equal(actions.filter((action) => action === 'browser.release').length, 1);
});

test('a queued sibling does not suppress provider release during acquisition rollback', async (t) => {
  let pressured = true;
  const { registry, actions } = await fixture(t, [entry('browser', 'shared')], {
    pressureFor: async () =>
      pressured
        ? {
            kind: 'host-pressure',
            severity: 'critical',
            reason: 'memory pressure',
            queued: true,
          }
        : null,
    runAction: async (_slot, action) => ({
      ok: !(action.kind === 'slot-action' && action.actionId === 'browser.acquire'),
      detail:
        action.kind === 'slot-action' && action.actionId === 'browser.acquire'
          ? 'browser start failed'
          : undefined,
    }),
  });
  const queued = await registry.acquire({
    slotId: SLOT,
    capabilityId: 'browser',
    ownerRunId: 'run-a',
    queueOnPressure: true,
    proofRequirement: { capabilityId: 'browser', reason: 'visual proof', mode: 'visual' },
  });
  assert.equal(queued.ok, false);
  pressured = false;

  const failed = await acquire(registry, 'browser', 'run-b');
  assert.equal(failed.ok, false);
  assert.equal(actions.filter((action) => action === 'browser.release').length, 1);
});

test('releasing a queued lease does not keep an unstarted provider warm', async (t) => {
  const warmBrowser = { ...entry('browser'), keepWarmMs: 600_000 };
  const { registry, actions } = await fixture(t, [warmBrowser], {
    pressureFor: async () => ({
      kind: 'host-pressure',
      severity: 'critical',
      reason: 'memory pressure',
      queued: true,
    }),
  });
  const queued = await registry.acquire({
    slotId: SLOT,
    capabilityId: 'browser',
    ownerRunId: 'run-a',
    queueOnPressure: true,
    proofRequirement: { capabilityId: 'browser', reason: 'visual proof', mode: 'visual' },
  });
  assert.equal(queued.ok, false);

  const released = await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });
  assert.equal(released.ok, true);
  assert.deepEqual(released.effects, []);
  assert.equal(released.released[0]?.keepWarmUntil, undefined);
  assert.equal(actions.length, 0);
});

test('keep-warm release has an explicit deadline and cleanup runs once after expiry', async (t) => {
  let nowMs = Date.parse('2026-08-11T00:00:00.000Z');
  const warmBrowser = { ...entry('browser'), keepWarmMs: 1_000 };
  const { registry, actions } = await fixture(t, [warmBrowser], {
    now: () => new Date(nowMs),
  });
  await acquire(registry, 'browser', 'run-a');
  const warmRelease = await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });
  assert.deepEqual(warmRelease.effects, []);
  assert.equal(actions.filter((action) => action === 'browser.release').length, 0);
  assert.equal(
    (await registry.status({ slotId: SLOT })).leases[0]?.keepWarmUntil,
    '2026-08-11T00:00:01.000Z',
  );

  nowMs += 1_001;
  await registry.cleanupExpiredWarmProviders();
  await registry.cleanupExpiredWarmProviders();
  assert.equal(actions.filter((action) => action === 'browser.release').length, 1);
});

test('a queued sibling does not suppress expired keep-warm provider cleanup', async (t) => {
  let nowMs = Date.parse('2026-08-11T00:00:00.000Z');
  let pressured = false;
  const warmBrowser = { ...entry('browser'), keepWarmMs: 1_000 };
  const { registry, actions } = await fixture(t, [warmBrowser], {
    now: () => new Date(nowMs),
    pressureFor: async () =>
      pressured
        ? {
            kind: 'host-pressure',
            severity: 'critical',
            reason: 'memory pressure',
            queued: true,
          }
        : null,
  });
  await acquire(registry, 'browser', 'run-a');
  await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });
  pressured = true;
  const queued = await registry.acquire({
    slotId: SLOT,
    capabilityId: 'browser',
    ownerRunId: 'run-b',
    queueOnPressure: true,
    proofRequirement: { capabilityId: 'browser', reason: 'visual proof', mode: 'visual' },
  });
  assert.equal(queued.ok, false);

  nowMs += 1_001;
  await registry.cleanupExpiredWarmProviders();
  assert.equal(actions.filter((action) => action === 'browser.release').length, 1);
});

test('revalidateHealth cleans up a dead retained provider and reacquires it', async (t) => {
  let healthy = true;
  const { registry, actions } = await fixture(t, [entry('browser')], {
    runAction: async (_slotId, action) =>
      action.kind === 'slot-action' && action.actionId === 'browser.health' && !healthy
        ? { ok: false, detail: 'browser is not responding' }
        : { ok: true },
  });
  assert.equal((await acquire(registry, 'browser', 'run-a')).ok, true);

  // The provider dies while the run waits, then validation prepares.
  healthy = false;
  actions.length = 0;
  const stale = await registry.acquire({
    slotId: SLOT,
    capabilityId: 'browser',
    ownerRunId: 'run-a',
    proofRequirement: { capabilityId: 'browser', reason: 'validation', mode: 'visual' },
    revalidateHealth: true,
  });
  // Health failed, so the retained provider was released before anything reused it.
  assert.ok(actions.includes('browser.release'), actions.join(', '));
  assert.equal(stale.ok, false);

  // Once the provider is healthy again the same request acquires it fresh.
  healthy = true;
  actions.length = 0;
  const fresh = await registry.acquire({
    slotId: SLOT,
    capabilityId: 'browser',
    ownerRunId: 'run-a',
    proofRequirement: { capabilityId: 'browser', reason: 'validation', mode: 'visual' },
    revalidateHealth: true,
  });
  assert.equal(fresh.ok, true);
  if (!fresh.ok) return;
  assert.equal(fresh.idempotent, false, 'a cleaned-up lease must not be reused as idempotent');
  assert.ok(actions.includes('browser.acquire'));
});

test('revalidateHealth reuses a retained provider that is still healthy', async (t) => {
  const { registry, actions } = await fixture(t, [entry('browser')]);
  assert.equal((await acquire(registry, 'browser', 'run-a')).ok, true);
  actions.length = 0;
  const again = await registry.acquire({
    slotId: SLOT,
    capabilityId: 'browser',
    ownerRunId: 'run-a',
    proofRequirement: { capabilityId: 'browser', reason: 'validation', mode: 'visual' },
    revalidateHealth: true,
  });
  assert.equal(again.ok, true);
  if (!again.ok) return;
  assert.equal(again.idempotent, true);
  // Proof that health really ran, and that nothing was torn down.
  assert.deepEqual(actions, ['browser.health']);
});

test('acquire without revalidateHealth keeps the cheap idempotent path', async (t) => {
  const { registry, actions } = await fixture(t, [entry('browser')]);
  assert.equal((await acquire(registry, 'browser', 'run-a')).ok, true);
  actions.length = 0;
  const again = await acquire(registry, 'browser', 'run-a');
  assert.equal(again.ok, true);
  assert.deepEqual(actions, [], 'worker acquires must not pay for an extra health check');
});

test('stopWarmProviders ends a keep-warm window before its deadline', async (t) => {
  const warm = { ...entry('metro'), keepWarmMs: 600_000 };
  const { registry, actions } = await fixture(t, [warm]);
  assert.equal((await acquire(registry, 'metro', 'run-a')).ok, true);
  await registry.release({ slotId: SLOT, ownerRunId: 'run-a', capabilityId: 'metro' });
  // Released but still warm: no release action ran.
  assert.ok(!actions.includes('metro.release'));

  actions.length = 0;
  await registry.stopWarmProviders(SLOT, ['metro']);
  assert.deepEqual(actions, ['metro.release']);
  const status = await registry.status({ slotId: SLOT });
  assert.equal(
    status.leases.every((lease) => lease.keepWarmUntil === undefined),
    true,
  );
});

test('stopWarmProviders ends warm windows in dependency order', async (t) => {
  const warmApp = { ...entry('app', 'exclusive', ['metro']), keepWarmMs: 600_000 };
  const warmMetro = { ...entry('metro'), keepWarmMs: 600_000 };
  const { registry, actions } = await fixture(t, [warmApp, warmMetro]);
  assert.equal((await acquire(registry, 'app', 'run-a')).ok, true);
  await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });

  actions.length = 0;
  await registry.stopWarmProviders(SLOT);
  const releases = actions.filter((action) => action.endsWith('.release'));
  // The dependency was created first, so insertion order would stop metro out
  // from under app.
  assert.deepEqual(releases, ['app.release', 'metro.release']);
});

test('revalidateHealth on a healthy parent still proves its dependencies', async (t) => {
  let metroHealthy = true;
  const { registry, actions } = await fixture(
    t,
    [entry('app', 'exclusive', ['metro']), entry('metro')],
    {
      runAction: async (_slotId, action) =>
        action.kind === 'slot-action' && action.actionId === 'metro.health' && !metroHealthy
          ? { ok: false, detail: 'metro is not responding' }
          : { ok: true },
    },
  );
  assert.equal((await acquire(registry, 'app', 'run-a')).ok, true);

  // The parent is still fine; the thing it runs on died.
  metroHealthy = false;
  actions.length = 0;
  const blocked = await registry.acquire({
    slotId: SLOT,
    capabilityId: 'app',
    ownerRunId: 'run-a',
    proofRequirement: { capabilityId: 'app', reason: 'validation', mode: 'state' },
    revalidateHealth: true,
  });
  assert.equal(blocked.ok, false, 'a dead dependency must not pass preparation');
  assert.ok(actions.includes('metro.health'), actions.join(', '));
  assert.ok(actions.includes('metro.release'), actions.join(', '));

  metroHealthy = true;
  const recovered = await registry.acquire({
    slotId: SLOT,
    capabilityId: 'app',
    ownerRunId: 'run-a',
    proofRequirement: { capabilityId: 'app', reason: 'validation', mode: 'state' },
    revalidateHealth: true,
  });
  assert.equal(recovered.ok, true);
  if (!recovered.ok) return;
  assert.ok(
    recovered.dependencyLeases.some((lease) => lease.capabilityId === 'metro'),
    'the revalidated dependency is reported back to the caller',
  );
});

test('releaseForPosture honors each lease disposition and leaves a retained dependency alone', async (t) => {
  const { registry, actions } = await fixture(t, [
    entry('app', 'exclusive', ['metro']),
    entry('metro'),
  ]);
  const acquired = await acquire(registry, 'app', 'run-a');
  assert.equal(acquired.ok, true);
  if (!acquired.ok) return;
  const metroLease = acquired.dependencyLeases.find((lease) => lease.capabilityId === 'metro')!;
  assert.ok(metroLease);
  actions.length = 0;

  // Policy: stop the parent, keep the dependency acquired.
  const result = await registry.releaseForPosture(SLOT, [
    { leaseId: acquired.lease.id, keepWarm: false },
  ]);
  assert.equal(result.ok, true);
  assert.deepEqual(
    actions.filter((action) => action.endsWith('.release')),
    ['app.release'],
    'the dependency must not be released because its parent was',
  );
  const status = await registry.status({ slotId: SLOT });
  const metro = status.leases.find((lease) => lease.id === metroLease.id);
  assert.equal(metro?.state, 'acquired', 'a dependency the policy retains stays acquired');
});

test('a revalidated replacement dependency is relinked so a parent release cannot leak it', async (t) => {
  let metroHealthy = true;
  const { registry, actions } = await fixture(
    t,
    [entry('app', 'exclusive', ['metro']), entry('metro')],
    {
      runAction: async (_slotId, action) =>
        action.kind === 'slot-action' && action.actionId === 'metro.health' && !metroHealthy
          ? { ok: false, detail: 'metro is not responding' }
          : { ok: true },
    },
  );
  const first = await acquire(registry, 'app', 'run-a');
  assert.equal(first.ok, true);
  if (!first.ok) return;
  const originalMetro = first.dependencyLeases.find((lease) => lease.capabilityId === 'metro')!;

  // The dependency dies and is replaced under a still-healthy parent.
  metroHealthy = false;
  const blocked = await registry.acquire({
    slotId: SLOT,
    capabilityId: 'app',
    ownerRunId: 'run-a',
    proofRequirement: { capabilityId: 'app', reason: 'validation', mode: 'state' },
    revalidateHealth: true,
  });
  assert.equal(blocked.ok, false);
  metroHealthy = true;
  const recovered = await registry.acquire({
    slotId: SLOT,
    capabilityId: 'app',
    ownerRunId: 'run-a',
    proofRequirement: { capabilityId: 'app', reason: 'validation', mode: 'state' },
    revalidateHealth: true,
  });
  assert.equal(recovered.ok, true);
  if (!recovered.ok) return;
  const replacement = recovered.dependencyLeases.find((lease) => lease.capabilityId === 'metro')!;
  assert.notEqual(replacement.id, originalMetro.id, 'the dependency really was replaced');

  actions.length = 0;
  await registry.release({ slotId: SLOT, ownerRunId: 'run-a', capabilityId: 'app' });
  const status = await registry.status({ slotId: SLOT });
  const leaked = status.leases.filter(
    (lease) => lease.capabilityId === 'metro' && holdsProviderForTest(lease),
  );
  assert.deepEqual(leaked, [], 'the replacement dependency must not survive the parent release');
  assert.ok(actions.includes('metro.release'), actions.join(', '));
});

test('a warm sweep defers a dependency while its dependent is still warm', async (t) => {
  let clock = new Date('2026-08-11T00:00:00.000Z');
  const warmApp = { ...entry('app', 'exclusive', ['metro']), keepWarmMs: 600_000 };
  const warmMetro = { ...entry('metro'), keepWarmMs: 60_000 };
  const { registry, actions } = await fixture(t, [warmApp, warmMetro], { now: () => clock });
  assert.equal((await acquire(registry, 'app', 'run-a')).ok, true);
  await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });

  // The dependency's shorter window expires first.
  clock = new Date('2026-08-11T00:05:00.000Z');
  actions.length = 0;
  await registry.cleanupExpiredWarmProviders([SLOT]);
  assert.deepEqual([...actions], [], 'metro is still holding up a warm app');

  // Once the dependent's window ends, both go, dependent first.
  clock = new Date('2026-08-11T00:20:00.000Z');
  actions.length = 0;
  await registry.cleanupExpiredWarmProviders([SLOT]);
  assert.deepEqual(
    actions.filter((action) => action.endsWith('.release')),
    ['app.release', 'metro.release'],
  );
});

test('terminal cleanup releases a lease that only reaches acquired after it started', async (t) => {
  // Reproduces the live incident: an acquire was in flight when a cancelled run
  // ran terminal cleanup, and the leases that completed afterwards stayed
  // acquired, holding a simulator and Metro for a run that no longer existed.
  let releaseSlowAcquire = (): void => {};
  const slowAcquire = new Promise<void>((resolve) => {
    releaseSlowAcquire = resolve;
  });
  let gateArmed = true;
  let signalAcquireStarted = (): void => {};
  const acquireStarted = new Promise<void>((resolve) => {
    signalAcquireStarted = resolve;
  });
  const { registry, actions } = await fixture(
    t,
    [entry('ios-simulator', 'exclusive', ['companion-metro']), entry('companion-metro')],
    {
      runAction: async (_slotId, action) => {
        if (
          gateArmed &&
          action.kind === 'slot-action' &&
          action.actionId === 'ios-simulator.acquire'
        ) {
          gateArmed = false;
          signalAcquireStarted();
          await slowAcquire;
        }
        return { ok: true };
      },
    },
  );

  const acquiring = acquire(registry, 'ios-simulator', 'run-a', 'fam-a');
  // Let the acquire reach its slow provider action.
  await acquireStarted;

  // Terminal cleanup starts while the acquire is still running.
  const terminal = registry.releaseRunTerminal(SLOT, 'run-a', 'fam-a');
  releaseSlowAcquire();
  const [acquired, result] = await Promise.all([acquiring, terminal]);
  assert.equal(acquired.ok, true);
  assert.equal(result.ok, true);

  const status = await registry.status({ slotId: SLOT });
  const stillHeld = status.leases.filter((lease) => holdsProviderForTest(lease));
  assert.deepEqual(stillHeld, [], 'no lease may survive its run terminal cleanup');
  assert.ok(actions.includes('ios-simulator.release'), actions.join(', '));
  assert.ok(actions.includes('companion-metro.release'), actions.join(', '));
});

test('a run that already had terminal cleanup cannot acquire again', async (t) => {
  const { registry, actions } = await fixture(t, [entry('browser')]);
  assert.equal((await acquire(registry, 'browser', 'run-a')).ok, true);
  await registry.releaseRunTerminal(SLOT, 'run-a', 'fam-a');
  actions.length = 0;

  const late = await acquire(registry, 'browser', 'run-a');
  assert.equal(late.ok, false, 'a terminal run must not be handed a provider');
  if (late.ok) return;
  assert.match(late.conflict.reason, /terminal capability cleanup/);
  assert.deepEqual(actions, [], 'nothing may be booted for a terminal run');
  const status = await registry.status({ slotId: SLOT });
  assert.deepEqual(
    status.leases.filter((lease) => holdsProviderForTest(lease)),
    [],
  );

  // Another run is unaffected by the fence.
  const other = await acquire(registry, 'browser', 'run-b');
  assert.equal(other.ok, true);
});

test('family terminal cleanup leaves a live sibling holding its own capability', async (t) => {
  // A comparison run closing took the whole family's providers with it, so an
  // active sibling lost the proof permit it was still recording with.
  const { registry, actions } = await fixture(t, [entry('browser'), entry('permit')], {
    isLiveOwner: (runId) => runId === 'run-live',
  });
  assert.equal((await acquire(registry, 'browser', 'run-closing', 'fam-a')).ok, true);
  assert.equal((await acquire(registry, 'permit', 'run-live', 'fam-a')).ok, true);
  actions.length = 0;

  await registry.releaseRunTerminal(SLOT, 'run-closing', 'fam-a');

  const status = await registry.status({ slotId: SLOT });
  const live = status.leases.find((lease) => lease.owner.runId === 'run-live');
  assert.equal(live?.state, 'acquired', "a live sibling's lease must survive a sibling's cleanup");
  assert.deepEqual(
    actions,
    ['browser.release'],
    "only the terminal run's own provider may be stopped",
  );
});

test('a live sibling can still acquire after a family terminal cleanup, across a restart', async (t) => {
  const { registry, store } = await fixture(t, [entry('browser'), entry('permit')], {
    isLiveOwner: (runId) => runId === 'run-live',
  });
  assert.equal((await acquire(registry, 'browser', 'run-closing', 'fam-a')).ok, true);
  await registry.releaseRunTerminal(SLOT, 'run-closing', 'fam-a');

  const sibling = await acquire(registry, 'permit', 'run-live', 'fam-a');
  assert.equal(
    sibling.ok,
    true,
    'a run that is still active must not be refused by a family fence',
  );

  // The durable entry outlives the process; a restart must read it the same way.
  const restarted = new RuntimeCapabilityRegistry({
    store: new RuntimeCapabilityStore(store.path),
    catalogForSlot: async (slotId) => ({
      slotId,
      project: 'test-project',
      capabilities: [entry('browser'), entry('permit')],
    }),
    runAction: async () => ({ ok: true }),
    isLiveOwner: (runId) => runId === 'run-live',
    now: () => new Date(FIXTURE_NOW),
  });
  assert.equal(
    (await acquire(restarted, 'browser', 'run-live', 'fam-a')).ok,
    true,
    'the fence already on disk must stop refusing a live sibling without a hand edit',
  );
});

test('the family fence still refuses a sibling the run store does not vouch for', async (t) => {
  // Fail closed: only an owner the run store can name as live is admitted. An
  // evicted, archived or terminal sibling is exactly the case the fence exists
  // for, and an unwired predicate must change nothing.
  const { registry, actions } = await fixture(t, [entry('browser'), entry('permit')], {
    isLiveOwner: (runId) => runId === 'run-live',
  });
  assert.equal((await acquire(registry, 'browser', 'run-closing', 'fam-a')).ok, true);
  await registry.releaseRunTerminal(SLOT, 'run-closing', 'fam-a');
  actions.length = 0;

  const unknown = await acquire(registry, 'permit', 'run-archived', 'fam-a');
  assert.equal(unknown.ok, false, 'an owner with no live run record stays fenced');
  if (!unknown.ok) assert.match(unknown.conflict.reason, /terminal capability cleanup/);
  const itself = await acquire(registry, 'permit', 'run-closing', 'fam-a');
  assert.equal(itself.ok, false, 'the terminal run itself stays fenced at owner scope');
  assert.deepEqual(actions, [], 'nothing may be booted for a fenced owner');
});

test('a family whose members are all terminal still releases and fences every owner', async (t) => {
  const { registry, actions } = await fixture(t, [entry('browser'), entry('permit')], {
    isLiveOwner: () => false,
  });
  assert.equal((await acquire(registry, 'browser', 'run-closing', 'fam-a')).ok, true);
  assert.equal((await acquire(registry, 'permit', 'run-sibling', 'fam-a')).ok, true);
  actions.length = 0;

  await registry.releaseRunTerminal(SLOT, 'run-closing', 'fam-a');

  const status = await registry.status({ slotId: SLOT });
  assert.deepEqual(
    status.leases.filter((lease) => holdsProviderForTest(lease)),
    [],
    'a family with nothing live in it is cleaned whole',
  );
  assert.deepEqual([...actions].sort(), ['browser.release', 'permit.release']);
  assert.equal((await acquire(registry, 'permit', 'run-sibling', 'fam-a')).ok, false);
});

test('a slot teardown still clears the slot whole, live owner or not', async (t) => {
  // r2 (Grok) showed the close path sweeps the slot right after the reconcile,
  // and r2 (Codex) showed why the sweep must not make an exception: the same
  // teardown detaches every other run, and a detached run's own cleanup has no
  // slot to clean, so a spared lease and its provider are stranded.
  const { registry } = await fixture(t, [entry('browser'), entry('permit')], {
    isLiveOwner: (runId) => runId === 'run-live',
  });
  assert.equal((await acquire(registry, 'browser', 'run-closing', 'fam-a')).ok, true);
  assert.equal((await acquire(registry, 'permit', 'run-live', 'fam-a')).ok, true);

  await registry.releaseRunTerminal(SLOT, 'run-closing', 'fam-a');
  assert.equal(
    (await registry.status({ slotId: SLOT })).leases.find(
      (lease) => lease.owner.runId === 'run-live',
    )?.state,
    'acquired',
    'the run-scoped cleanup still spares the live sibling',
  );

  await registry.releaseSlot(SLOT);
  assert.deepEqual(
    (await registry.status({ slotId: SLOT })).leases.filter((lease) => holdsProviderForTest(lease)),
    [],
    'a slot teardown leaves nothing holding a provider behind it',
  );
});

test('a sibling paused while cleanup awaits its provider keeps the lease it was spared', async (t) => {
  // r2 (Codex): liveness was read again after the awaited release, so a pause
  // landing in that window fenced an owner this pass had deliberately spared.
  let livePaused = false;
  const { registry, store } = await fixture(
    t,
    [entry('browser'), entry('permit'), entry('editor')],
    {
      isLiveOwner: (runId) => runId === 'run-live' && !livePaused,
      runAction: async (_slot, action) => {
        if (action.kind === 'slot-action' && action.actionId === 'browser.release') {
          livePaused = true; // The operator pauses the sibling mid-release.
        }
        return { ok: true };
      },
    },
  );
  assert.equal((await acquire(registry, 'browser', 'run-closing', 'fam-a')).ok, true);
  assert.equal((await acquire(registry, 'permit', 'run-live', 'fam-a')).ok, true);

  await registry.releaseRunTerminal(SLOT, 'run-closing', 'fam-a');

  assert.equal(
    (await registry.status({ slotId: SLOT })).leases.find(
      (lease) => lease.owner.runId === 'run-live',
    )?.state,
    'acquired',
    'one liveness answer per pass: the spared lease stays spared',
  );
  // The fence entry itself is what discriminates: re-reading liveness in the
  // read-back loop writes one for the paused sibling, and an acquire cannot see
  // the difference because a sweep-written entry yields to liveness anyway.
  // An unrelated run acquiring an unrelated capability is the ordinary write
  // that flushes the fences to disk.
  assert.equal((await acquire(registry, 'editor', 'run-other')).ok, true);
  assert.deepEqual(
    store.snapshot().terminalOwnerEntries?.filter((fence) => fence.id === 'run-live'),
    [],
    'no fence may be written for an owner this pass deliberately spared',
  );
  livePaused = false;
  assert.equal(
    (await acquire(registry, 'browser', 'run-live', 'fam-a')).ok,
    true,
    'and it can still acquire once it resumes',
  );
});

test("an owner's own cleanup fence outlives a posture overwrite", async (t) => {
  // r2 (Codex): posture is replaceable. Applying terminal then active clears
  // hasHadTerminalCleanup, so liveness alone would retire a fence the run's own
  // cleanup wrote — the one thing only a durable replay may retire.
  let live = false;
  const { registry, store } = await fixture(t, [entry('browser')], {
    isLiveOwner: () => live,
  });
  assert.equal((await acquire(registry, 'browser', 'run-a', 'fam-a')).ok, true);
  await registry.releaseRunTerminal(SLOT, 'run-a', 'fam-a');

  live = true; // terminal posture overwritten by a later active one
  assert.equal(
    (await acquire(registry, 'browser', 'run-a', 'fam-a')).ok,
    false,
    'a run that had its OWN cleanup stays fenced until it is durably replayed',
  );
  assert.ok(
    store
      .snapshot()
      .terminalOwnerEntries?.some((fence) => fence.id === 'run-a' && fence.viaFamily === false),
    'its entry records explicitly that the run itself was cleaned',
  );

  // Both orders, and a restart in between: own cleanup outranks a later sweep,
  // and a sweep entry never downgrades an own-cleanup one.
  const restarted = new RuntimeCapabilityRegistry({
    store: new RuntimeCapabilityStore(store.path),
    catalogForSlot: async (slotId) => ({
      slotId,
      project: 'test-project',
      capabilities: [entry('browser')],
    }),
    runAction: async () => ({ ok: true }),
    isLiveOwner: () => true,
    now: () => new Date(FIXTURE_NOW),
  });
  assert.equal(
    (await acquire(restarted, 'browser', 'run-a', 'fam-a')).ok,
    false,
    'the explicit provenance survives a restart over the same store',
  );
  await restarted.releaseRunTerminal(SLOT, 'run-b', 'fam-a');
  assert.equal(
    (await acquire(restarted, 'browser', 'run-a', 'fam-a')).ok,
    false,
    "a later sibling sweep cannot downgrade the run's own cleanup fence",
  );
});

test("family terminal cleanup does not follow dependencies into a live sibling's lease", async (t) => {
  // The terminal run's lease DEPENDS on the sibling's, so the skip has to
  // survive dependency expansion, not just the root selection.
  const { registry, actions, store } = await fixture(
    t,
    [entry('browser', 'exclusive', ['permit']), entry('permit', 'shared')],
    { isLiveOwner: (runId) => runId === 'run-live' },
  );
  assert.equal((await acquire(registry, 'permit', 'run-live', 'fam-a')).ok, true);
  assert.equal((await acquire(registry, 'browser', 'run-closing', 'fam-a')).ok, true);
  const dependent = store
    .snapshot()
    .leases.find(
      (lease) => lease.owner.runId === 'run-closing' && lease.capabilityId === 'browser',
    );
  assert.ok(dependent?.dependencyLeaseIds.length, 'the fixture must build a real dependency edge');
  actions.length = 0;

  await registry.releaseRunTerminal(SLOT, 'run-closing', 'fam-a');

  const status = await registry.status({ slotId: SLOT });
  assert.equal(
    status.leases.find(
      (lease) => lease.owner.runId === 'run-live' && lease.capabilityId === 'permit',
    )?.state,
    'acquired',
  );
  assert.ok(!actions.includes('permit.release'), actions.join(', '));
});

test('an owner fence a sibling cleanup wrote stops refusing a run that never ended', async (t) => {
  // State the OLD cleanup produced: it fenced every owner holding a family
  // lease, live ones included, and those entries are already on disk. The
  // family entry is not what refuses here — the owner entry is, and it is
  // checked first.
  const { registry, store } = await fixture(t, [entry('browser'), entry('permit')]);
  assert.equal((await acquire(registry, 'browser', 'run-closing', 'fam-a')).ok, true);
  assert.equal((await acquire(registry, 'permit', 'run-live', 'fam-a')).ok, true);
  await registry.releaseRunTerminal(SLOT, 'run-closing', 'fam-a');
  // Fences reach disk on the next write, which is the ordinary traffic that
  // follows a close — here an unrelated run acquiring.
  assert.equal((await acquire(registry, 'browser', 'run-other')).ok, true);
  assert.ok(
    store.snapshot().terminalOwnerEntries?.some((entry) => entry.id === 'run-live'),
    'the fixture must reproduce the poisoned owner entry',
  );

  const upgraded = new RuntimeCapabilityRegistry({
    store: new RuntimeCapabilityStore(store.path),
    catalogForSlot: async (slotId) => ({
      slotId,
      project: 'test-project',
      capabilities: [entry('browser'), entry('permit')],
    }),
    runAction: async () => ({ ok: true }),
    isLiveOwner: (runId) => runId === 'run-live',
    now: () => new Date(FIXTURE_NOW),
  });
  assert.equal(
    (await acquire(upgraded, 'permit', 'run-live', 'fam-a')).ok,
    true,
    'an owner entry the run store contradicts must stop refusing after the upgrade',
  );
  assert.equal(
    (await acquire(upgraded, 'browser', 'run-closing', 'fam-a')).ok,
    false,
    'the run that actually ended keeps its own fence',
  );
});

test('a durable same-run replay retires prior cleanup after an empty supported release', async (t) => {
  let now = new Date('2026-08-11T00:00:00Z');
  let recoveredAt: number | undefined;
  let terminal = false;
  const recoveryStartedAtForRun = (id: string) => (id === 'run-a' ? recoveredAt : undefined);
  const { registry, store, actions } = await fixture(t, [entry('browser')], {
    now: () => now,
    isTerminalOwner: () => terminal,
    recoveryStartedAtForRun,
  });
  await registry.releaseRunTerminal(SLOT, 'run-a', 'fam-a');
  assert.equal((await acquire(registry, 'browser', 'run-a', 'fam-a')).ok, false);
  now = new Date(now.getTime() + 1000);
  recoveredAt = now.getTime();
  const release = await registry.release({
    slotId: SLOT,
    ownerRunId: 'run-a',
    capabilityId: 'browser',
    keepWarm: false,
  });
  assert.equal(release.ok, true);
  assert.deepEqual(release.released, []);
  assert.deepEqual(store.snapshot().terminalOwnerEntries, []);
  assert.deepEqual(actions, []);

  const restarted = new RuntimeCapabilityRegistry({
    store: new RuntimeCapabilityStore(store.path),
    catalogForSlot: async (slotId) => ({
      slotId,
      project: 'test-project',
      capabilities: [entry('browser')],
    }),
    runAction: async () => ({ ok: true }),
    isTerminalOwner: () => terminal,
    recoveryStartedAtForRun,
    now: () => now,
  });
  assert.equal((await acquire(restarted, 'browser', 'run-sibling', 'fam-a')).ok, false);
  assert.equal((await acquire(restarted, 'browser', 'run-a', 'fam-a')).ok, true);
  now = new Date(now.getTime() + 1000);
  terminal = true;
  await restarted.releaseRunTerminal(SLOT, 'run-a', 'fam-a');
  terminal = false;
  assert.equal(
    (await acquire(restarted, 'browser', 'run-a', 'fam-a')).ok,
    false,
    'cleanup after replay must re-arm the fence even before terminal status lands',
  );
});

test('release cannot retire a terminal or unknown owner fence, or bypass failed cleanup', async (t) => {
  let terminal = false;
  let recoveredAt: number | undefined;
  let failCleanup = true;
  const { registry, store } = await fixture(t, [entry('browser')], {
    isTerminalOwner: () => terminal,
    recoveryStartedAtForRun: () => recoveredAt,
    runAction: async (_slot, action) =>
      action.kind === 'slot-action' && action.actionId === 'browser.release' && failCleanup
        ? { ok: false, detail: 'provider ownership unconfirmed' }
        : { ok: true },
  });
  assert.equal((await acquire(registry, 'browser', 'run-a')).ok, true);
  await registry.releaseRunTerminal(SLOT, 'run-a');
  const release = () => registry.release({ slotId: SLOT, ownerRunId: 'run-a', keepWarm: false });
  await release();
  assert.equal(store.snapshot().terminalOwnerEntries?.length, 1, 'missing replay is not recovery');
  recoveredAt = Date.parse('2026-08-11T00:00:01Z');
  terminal = true;
  await release();
  assert.equal((await acquire(registry, 'browser', 'run-a')).ok, false);
  assert.equal(store.snapshot().terminalOwnerEntries?.length, 1);
  terminal = false;
  const refused = await acquire(registry, 'browser', 'run-a');
  assert.equal(refused.ok, false, 'replay must not override unresolved provider cleanup');
  failCleanup = false;
  assert.equal((await release()).ok, true);
  assert.equal((await acquire(registry, 'browser', 'run-a')).ok, true);
});

test('an expired fence retires from memory on the same write that retires it on disk', async (t) => {
  // Compaction retired the entry from the FILE while this process kept
  // refusing on the copy in its own maps, so a fence past its TTL only
  // actually expired at the next restart. Memory and disk retire together.
  let now = new Date('2026-08-11T00:00:00.000Z');
  const { registry, store } = await fixture(t, [entry('browser'), entry('editor')], {
    now: () => now,
  });
  assert.equal((await acquire(registry, 'browser', 'run-a', 'fam-a')).ok, true);
  await registry.releaseRunTerminal(SLOT, 'run-a', 'fam-a');
  assert.equal(
    (await acquire(registry, 'browser', 'run-a')).ok,
    false,
    'a fresh fence still refuses',
  );

  now = new Date(now.getTime() + RUNTIME_CAPABILITY_TERMINAL_FENCE_TTL_MS + 60_000);
  // Any write compacts. A second run acquiring an unrelated capability is the
  // ordinary traffic that gets one, with nothing to do with run-a's fence.
  assert.equal((await acquire(registry, 'editor', 'run-b')).ok, true);

  assert.deepEqual(
    store.snapshot().terminalOwnerEntries,
    [],
    'the expired entry is gone from disk',
  );
  assert.equal(
    (await acquire(registry, 'browser', 'run-a')).ok,
    true,
    'a fence past its TTL must stop refusing in THIS process, not only after a restart',
  );
  assert.equal(
    (await acquire(registry, 'editor', 'run-sibling', 'fam-a')).ok,
    false,
    'the expired family fence must not take a live exclusive lease with it',
  );
});

test('the terminal fence survives a gateway restart over the same store', async (t) => {
  const { registry, store } = await fixture(t, [entry('browser')]);
  assert.equal((await acquire(registry, 'browser', 'run-a', 'fam-a')).ok, true);
  await registry.releaseRunTerminal(SLOT, 'run-a', 'fam-a');

  // A brand new registry over the SAME durable store — the restart. Its own
  // sets start empty, so anything it refuses it refuses from the store.
  const restarted = new RuntimeCapabilityRegistry({
    store: new RuntimeCapabilityStore(store.path),
    catalogForSlot: async (slotId) => ({
      slotId,
      project: 'test-project',
      capabilities: [entry('browser')],
    }),
    runAction: async () => ({ ok: true }),
    leaseId: () => 'lease-after-restart',
  });

  const late = await acquire(restarted, 'browser', 'run-a');
  assert.equal(late.ok, false, 'a restart must not lift the terminal fence');
  if (late.ok) return;
  assert.match(late.conflict.reason, /terminal capability cleanup/);

  // The family half survives too, so a sibling cannot reacquire on the way out.
  const sibling = await acquire(restarted, 'browser', 'run-sibling', 'fam-a');
  assert.equal(sibling.ok, false);

  // A run in neither fence is still served.
  assert.equal((await acquire(restarted, 'browser', 'run-unrelated')).ok, true);
});

test('an owner evicted past the fence bound is still refused through the run store', async (t) => {
  const terminalRuns = new Set<string>();
  const { registry, store } = await fixture(t, [entry('browser')], {
    isTerminalOwner: (ownerRunId) => terminalRuns.has(ownerRunId),
  });
  assert.equal((await acquire(registry, 'browser', 'run-a')).ok, true);
  terminalRuns.add('run-a');
  await registry.releaseRunTerminal(SLOT, 'run-a');

  // Evict it the way churn past the bound would: the durable list no longer
  // names this owner, so only the run-store predicate can still refuse it.
  const snapshot = store.copyForWrite();
  snapshot.terminalOwners = [];
  await store.replace(snapshot);
  const restarted = new RuntimeCapabilityRegistry({
    store: new RuntimeCapabilityStore(store.path),
    catalogForSlot: async (slotId) => ({
      slotId,
      project: 'test-project',
      capabilities: [entry('browser')],
    }),
    runAction: async () => ({ ok: true }),
    isTerminalOwner: (ownerRunId) => terminalRuns.has(ownerRunId),
    leaseId: () => 'lease-after-eviction',
  });

  const late = await acquire(restarted, 'browser', 'run-a');
  assert.equal(late.ok, false, 'eviction must fall through to the run store, not open the fence');
  if (late.ok) return;
  assert.match(late.conflict.reason, /terminal capability cleanup/);

  // The predicate fences only the terminal run; its non-terminal sibling runs.
  assert.equal((await acquire(restarted, 'browser', 'run-b')).ok, true);
});

test('a live child of a terminal family is NOT fenced by its parent finishing', async (t) => {
  // The regression an "is any member terminal" predicate caused. A CI-watch
  // chain's follow-up run shares its parent's family, so the parent reaching
  // `done` refused its own live child at PREPARE. Only an actual family-scope
  // cleanup may fence a family.
  const { registry } = await fixture(t, [entry('browser')], {
    familyForRun: () => 'fam-a',
    // The parent is terminal in the run store; the child is not.
    isTerminalOwner: (ownerRunId) => ownerRunId === 'run-parent',
  });

  const child = await acquire(registry, 'browser', 'run-child', 'fam-a');
  assert.equal(child.ok, true, 'a live chained child must still acquire');
});

test('a family-scope cleanup fences the family, and survives eviction and restart', async (t) => {
  const { registry, store } = await fixture(t, [entry('browser')], {
    familyForRun: (ownerRunId) => (ownerRunId === 'run-outsider' ? 'fam-b' : 'fam-a'),
  });
  assert.equal((await acquire(registry, 'browser', 'run-a', 'fam-a')).ok, true);
  await registry.releaseRunTerminal(SLOT, 'run-a', 'fam-a');

  // A brand new registry over the same store, with NO run-store predicates at
  // all: whatever it refuses, it refuses from the durable entries alone.
  const restarted = new RuntimeCapabilityRegistry({
    store: new RuntimeCapabilityStore(store.path),
    catalogForSlot: async (slotId) => ({
      slotId,
      project: 'test-project',
      capabilities: [entry('browser')],
    }),
    runAction: async () => ({ ok: true }),
    familyForRun: (ownerRunId) => (ownerRunId === 'run-outsider' ? 'fam-b' : 'fam-a'),
    leaseId: () => 'lease-sibling',
  });

  const sibling = await acquire(restarted, 'browser', 'run-sibling', 'fam-a');
  assert.equal(sibling.ok, false, 'the family cleanup fences the family');
  if (sibling.ok) return;
  // The refusal says what is actually true: the FAMILY was cleaned, not this run.
  assert.match(sibling.conflict.reason, /Family 'fam-a' has already had its terminal/);
  assert.doesNotMatch(sibling.conflict.reason, /Run 'run-sibling' has already had/);

  // A run in another family is untouched.
  assert.equal((await acquire(restarted, 'browser', 'run-outsider', 'fam-b')).ok, true);
});

test('an archived terminal owner is still refused, with no live record to read', async (t) => {
  // Archiving deletes the run record, so every live-record fallback goes blind.
  // The durable entries are what keep authority, and they retire by age rather
  // than by count so the oldest owners — the ones archiving has already
  // removed — are exactly the ones still covered.
  const { registry, store } = await fixture(t, [entry('browser')]);
  assert.equal((await acquire(registry, 'browser', 'run-archived')).ok, true);
  await registry.releaseRunTerminal(SLOT, 'run-archived');

  const restarted = new RuntimeCapabilityRegistry({
    store: new RuntimeCapabilityStore(store.path),
    catalogForSlot: async (slotId) => ({
      slotId,
      project: 'test-project',
      capabilities: [entry('browser')],
    }),
    runAction: async () => ({ ok: true }),
    // The run is archived: the store cannot answer for it at all.
    isTerminalOwner: () => false,
    leaseId: () => 'lease-archived',
  });

  const late = await acquire(restarted, 'browser', 'run-archived');
  assert.equal(late.ok, false, 'an archived terminal owner must not reacquire');
  if (late.ok) return;
  assert.match(late.conflict.reason, /terminal capability cleanup/);
});

test('a queued lease of a fenced owner is dropped instead of blocking the capability', async (t) => {
  const { registry, store, actions } = await fixture(t, [entry('browser')]);
  assert.equal((await acquire(registry, 'browser', 'run-a', 'fam-a')).ok, true);
  // A second owner queues behind the exclusive holder, then the holder's family
  // goes terminal — the queue slot outlives the run that wanted it.
  const snapshot = store.copyForWrite();
  snapshot.leases.push({
    ...structuredClone(snapshot.leases[0]!),
    id: 'lease-queued',
    state: 'queued',
    owner: { runId: 'run-a', familyId: 'fam-a' },
  });
  snapshot.terminalOwners = ['run-a'];
  snapshot.terminalFamilies = ['fam-a'];
  await store.replace(snapshot);
  actions.length = 0;

  const restarted = new RuntimeCapabilityRegistry({
    store: new RuntimeCapabilityStore(store.path),
    catalogForSlot: async (slotId) => ({
      slotId,
      project: 'test-project',
      capabilities: [entry('browser')],
    }),
    runAction: async () => ({ ok: true }),
    leaseId: () => 'lease-after-queue',
  });
  await restarted.recover();

  const status = await restarted.status({ slotId: SLOT });
  const queued = status.leases.find((lease) => lease.id === 'lease-queued');
  // `blocksAcquisition` counts a queued lease, so leaving it queued blocks every
  // other run on this capability forever: its owner is gone and will never
  // retry admission.
  assert.equal(queued?.state, 'released');
  assert.equal(
    actions.some((action) => action === 'browser.release'),
    false,
    'a queued lease holds no provider, so nothing may be stopped for it',
  );
  const rejected = status.events.find(
    (event) => event.kind === 'recovery-rejected' && event.leaseId === 'lease-queued',
  );
  assert.match(rejected?.detail ?? '', /queue slot dropped/);
});

test('terminal cleanup bypasses keep-warm for every lease the run owns', async (t) => {
  const warm = { ...entry('metro'), keepWarmMs: 600_000 };
  const { registry, actions } = await fixture(t, [warm]);
  assert.equal((await acquire(registry, 'metro', 'run-a', 'fam-a')).ok, true);
  actions.length = 0;
  await registry.releaseRunTerminal(SLOT, 'run-a', 'fam-a');
  assert.deepEqual(
    actions.filter((action) => action.endsWith('.release')),
    ['metro.release'],
  );
  const status = await registry.status({ slotId: SLOT });
  assert.equal(
    status.leases.every((lease) => lease.keepWarmUntil === undefined),
    true,
  );
});

test('a dependency is retained when its parent failed to release', async (t) => {
  const { registry, actions } = await fixture(
    t,
    [entry('app', 'exclusive', ['metro']), entry('metro')],
    {
      runAction: async (_slotId, action) =>
        action.kind === 'slot-action' && action.actionId === 'app.release'
          ? { ok: false, detail: 'app shutdown exited 1' }
          : { ok: true },
    },
  );
  assert.equal((await acquire(registry, 'app', 'run-a', 'fam-a')).ok, true);
  actions.length = 0;

  const result = await registry.releaseRunTerminal(SLOT, 'run-a', 'fam-a');
  assert.equal(result.ok, false);
  assert.equal(result.failures[0]?.capabilityId, 'app');
  // The parent is demonstrably still up, so its dependency must stay up too.
  assert.ok(
    !actions.includes('metro.release'),
    `metro was stopped under a parent that failed to release: ${actions.join(', ')}`,
  );
  assert.deepEqual(
    result.retained.map((lease) => lease.capabilityId),
    ['metro'],
  );
  const status = await registry.status({ slotId: SLOT });
  const metro = status.leases.find((lease) => lease.capabilityId === 'metro');
  assert.equal(metro?.state, 'acquired');
});

test('a failed parent protects its whole dependency chain', async (t) => {
  // A -> B -> C, with B acquired on its own first. The idempotent reuse of B
  // reports no dependency leases, so A records only B and the chain has to be
  // walked link by link: a failed A retains B, and a retained B must retain C.
  const { registry, actions } = await fixture(
    t,
    [entry('a', 'exclusive', ['b']), entry('b', 'exclusive', ['c']), entry('c')],
    {
      runAction: async (_slotId, action) =>
        action.kind === 'slot-action' && action.actionId === 'a.release'
          ? { ok: false, detail: 'a shutdown exited 1' }
          : { ok: true },
    },
  );
  assert.equal((await acquire(registry, 'b', 'run-a', 'fam-a')).ok, true);
  assert.equal((await acquire(registry, 'a', 'run-a', 'fam-a')).ok, true);
  const graph = await registry.status({ slotId: SLOT });
  const parent = graph.leases.find((lease) => lease.capabilityId === 'a')!;
  const grandchild = graph.leases.find((lease) => lease.capabilityId === 'c')!;
  assert.ok(
    !parent.dependencyLeaseIds.includes(grandchild.id),
    'this test is only meaningful when the parent does not list the grandchild',
  );
  actions.length = 0;

  const result = await registry.releaseRunTerminal(SLOT, 'run-a', 'fam-a');
  assert.equal(result.ok, false);
  const releases = actions.filter((action) => action.endsWith('.release'));
  assert.deepEqual(releases, ['a.release'], `chain was broken: ${actions.join(', ')}`);
  assert.deepEqual(result.retained.map((lease) => lease.capabilityId).sort(), ['b', 'c']);
  const status = await registry.status({ slotId: SLOT });
  for (const capabilityId of ['b', 'c']) {
    const lease = status.leases.find((candidate) => candidate.capabilityId === capabilityId);
    assert.equal(lease?.state, 'acquired', `${capabilityId} must stay acquired`);
  }
});

test('family terminal cleanup fences the siblings it cleaned', async (t) => {
  const { registry, actions } = await fixture(t, [entry('browser', 'shared')]);
  assert.equal((await acquire(registry, 'browser', 'run-a', 'fam-a')).ok, true);
  assert.equal((await acquire(registry, 'browser', 'sibling-run', 'fam-a')).ok, true);

  await registry.releaseRunTerminal(SLOT, 'run-a', 'fam-a');
  actions.length = 0;

  // The family is done with the slot; a sibling must not pick a provider back up.
  const sibling = await acquire(registry, 'browser', 'sibling-run', 'fam-a');
  assert.equal(sibling.ok, false, 'a fenced family member must not reacquire');
  if (sibling.ok) return;
  assert.match(sibling.conflict.reason, /terminal capability cleanup/);
  // A member that never held a lease is fenced by family too.
  const untouched = await acquire(registry, 'browser', 'late-sibling', 'fam-a');
  assert.equal(untouched.ok, false);
  assert.deepEqual(actions, [], 'nothing may be booted for a terminal family');

  // An unrelated family is unaffected.
  const other = await acquire(registry, 'browser', 'run-b', 'fam-b');
  assert.equal(other.ok, true);
});

test('a sibling whose cleanup failed is still fenced', async (t) => {
  // The initiating run is fenced up front, so the gap is a *sibling*: its lease
  // appears in neither `released` nor `retained` when cleanup fails, and with no
  // run record to derive a family from, the run-id fence is the only guard left.
  const { registry } = await fixture(t, [entry('browser', 'shared')], {
    runAction: async (_slotId, action) =>
      action.kind === 'slot-action' && action.actionId === 'browser.release'
        ? { ok: false, detail: 'browser shutdown exited 1' }
        : { ok: true },
    familyForRun: () => undefined,
  });
  assert.equal((await acquire(registry, 'browser', 'run-a', 'fam-a')).ok, true);
  assert.equal((await acquire(registry, 'browser', 'sibling-run', 'fam-a')).ok, true);

  const result = await registry.releaseRunTerminal(SLOT, 'run-a', 'fam-a');
  assert.equal(result.ok, false);
  const accounted = [...result.released, ...result.retained].map((lease) => lease.owner.runId);
  assert.ok(
    !accounted.includes('sibling-run'),
    'this test is only meaningful when the failed sibling is absent from the result',
  );

  const again = await registry.acquire({
    slotId: SLOT,
    capabilityId: 'browser',
    ownerRunId: 'sibling-run',
    proofRequirement: { capabilityId: 'browser', reason: 'retry', mode: 'state' },
  });
  assert.equal(again.ok, false, 'a sibling whose cleanup failed must not reacquire');
  if (again.ok) return;
  assert.match(again.conflict.reason, /terminal capability cleanup/);
});

test('the family fence cannot be dodged by omitting ownerFamilyId', async (t) => {
  const families = new Map([
    ['run-a', 'fam-a'],
    ['sibling-run', 'fam-a'],
    ['run-b', 'fam-b'],
  ]);
  const { registry } = await fixture(t, [entry('browser', 'shared')], {
    familyForRun: (ownerRunId) => families.get(ownerRunId),
  });
  assert.equal((await acquire(registry, 'browser', 'run-a', 'fam-a')).ok, true);
  await registry.releaseRunTerminal(SLOT, 'run-a', 'fam-a');

  // The wire param is optional; the registry falls back to the run record.
  const dodged = await registry.acquire({
    slotId: SLOT,
    capabilityId: 'browser',
    ownerRunId: 'sibling-run',
    proofRequirement: { capabilityId: 'browser', reason: 'sneak', mode: 'state' },
  });
  assert.equal(dodged.ok, false, 'omitting ownerFamilyId must not bypass the fence');
  if (dodged.ok) return;
  assert.match(dodged.conflict.reason, /terminal capability cleanup/);

  // A run in another family is still free to acquire without the param.
  const other = await registry.acquire({
    slotId: SLOT,
    capabilityId: 'browser',
    ownerRunId: 'run-b',
    proofRequirement: { capabilityId: 'browser', reason: 'unrelated', mode: 'state' },
  });
  assert.equal(other.ok, true);
});

test('a lease carries the run record family even when the caller omits it', async (t) => {
  const families = new Map([
    ['run-a', 'fam-a'],
    ['sibling-run', 'fam-a'],
  ]);
  const { registry, actions } = await fixture(t, [entry('browser', 'shared')], {
    familyForRun: (ownerRunId) => families.get(ownerRunId),
  });
  // Neither acquire names a family on the wire.
  const first = await registry.acquire({
    slotId: SLOT,
    capabilityId: 'browser',
    ownerRunId: 'run-a',
    proofRequirement: { capabilityId: 'browser', reason: 'work', mode: 'state' },
  });
  assert.equal(first.ok, true);
  const sibling = await registry.acquire({
    slotId: SLOT,
    capabilityId: 'browser',
    ownerRunId: 'sibling-run',
    proofRequirement: { capabilityId: 'browser', reason: 'work', mode: 'state' },
  });
  assert.equal(sibling.ok, true);

  const before = await registry.status({ slotId: SLOT });
  for (const lease of before.leases) {
    assert.equal(lease.owner.familyId, 'fam-a', `${lease.owner.runId} lost its family`);
  }

  // Family cleanup must therefore find both.
  actions.length = 0;
  const result = await registry.releaseRunTerminal(SLOT, 'run-a', 'fam-a');
  assert.equal(result.ok, true);
  assert.deepEqual(result.released.map((lease) => lease.owner.runId).sort(), [
    'run-a',
    'sibling-run',
  ]);
  const after = await registry.status({ slotId: SLOT });
  assert.deepEqual(
    after.leases.filter((lease) => holdsProviderForTest(lease)),
    [],
  );
  assert.ok(actions.includes('browser.release'));
});

test('a caller-supplied family that contradicts the run record is rejected', async (t) => {
  const { registry, actions } = await fixture(t, [entry('browser')], {
    familyForRun: (ownerRunId) => (ownerRunId === 'run-a' ? 'fam-a' : undefined),
  });
  const mismatched = await registry.acquire({
    slotId: SLOT,
    capabilityId: 'browser',
    ownerRunId: 'run-a',
    ownerFamilyId: 'fam-someone-else',
    proofRequirement: { capabilityId: 'browser', reason: 'work', mode: 'state' },
  });
  assert.equal(mismatched.ok, false);
  if (mismatched.ok) return;
  assert.equal(mismatched.conflict.kind, 'invalid-request');
  assert.match(mismatched.conflict.reason, /does not match the family of run 'run-a'/);
  // Nothing was created and no provider was booted.
  const status = await registry.status({ slotId: SLOT });
  assert.deepEqual(status.leases, []);
  assert.deepEqual(actions, []);

  // The matching family is accepted.
  const matched = await registry.acquire({
    slotId: SLOT,
    capabilityId: 'browser',
    ownerRunId: 'run-a',
    ownerFamilyId: 'fam-a',
    proofRequirement: { capabilityId: 'browser', reason: 'work', mode: 'state' },
  });
  assert.equal(matched.ok, true);
});

test('stopWarmProviders reports the provider it stopped', async (t) => {
  const warm = { ...entry('metro'), keepWarmMs: 600_000 };
  const { registry, actions } = await fixture(t, [warm]);
  assert.equal((await acquire(registry, 'metro', 'run-a')).ok, true);
  await registry.release({ slotId: SLOT, ownerRunId: 'run-a', capabilityId: 'metro' });
  actions.length = 0;

  const summary = await registry.stopWarmProviders(SLOT, ['metro']);
  assert.deepEqual(actions, ['metro.release']);
  assert.deepEqual(
    summary.released.map((lease) => lease.capabilityId),
    ['metro'],
  );
  assert.deepEqual(summary.deferred, []);
  assert.deepEqual(summary.failures, []);
  assert.deepEqual(summary.effects, ['release metro']);
});

test('stopWarmProviders defers a warm provider a warm dependent still needs', async (t) => {
  let clock = new Date('2026-08-11T00:00:00.000Z');
  const warmApp = { ...entry('app', 'exclusive', ['metro']), keepWarmMs: 600_000 };
  const warmMetro = { ...entry('metro'), keepWarmMs: 600_000 };
  const { registry, actions } = await fixture(t, [warmApp, warmMetro], { now: () => clock });
  assert.equal((await acquire(registry, 'app', 'run-a')).ok, true);
  await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });
  actions.length = 0;
  clock = new Date('2026-08-11T00:01:00.000Z');

  // Asking for the dependency alone must not pull the floor out from under the
  // dependent that is still warm.
  const summary = await registry.stopWarmProviders(SLOT, ['metro']);
  assert.deepEqual([...actions], []);
  assert.deepEqual(summary.released, []);
  assert.deepEqual(
    summary.deferred.map((lease) => lease.capabilityId),
    ['metro'],
  );
});

test('stopWarmProviders reports a cleanup failure instead of claiming stopped', async (t) => {
  const warm = { ...entry('metro'), keepWarmMs: 600_000 };
  const { registry } = await fixture(t, [warm], {
    runAction: async (_slotId, action) =>
      action.kind === 'slot-action' && action.actionId === 'metro.release'
        ? { ok: false, detail: 'metro shutdown exited 1' }
        : { ok: true },
  });
  assert.equal((await acquire(registry, 'metro', 'run-a')).ok, true);
  await registry.release({ slotId: SLOT, ownerRunId: 'run-a', capabilityId: 'metro' });

  const summary = await registry.stopWarmProviders(SLOT, ['metro']);
  assert.deepEqual(summary.released, []);
  assert.deepEqual(summary.failures, [
    { leaseId: 'lease-1', capabilityId: 'metro', reason: 'metro shutdown exited 1' },
  ]);
  const status = await registry.status({ slotId: SLOT });
  assert.equal(status.leases[0]?.cleanupFailure, 'metro shutdown exited 1');
});

test('explicit warm cleanup retries and clears a settled failure', async (t) => {
  let blocked = true;
  const { registry } = await fixture(t, [{ ...entry('app'), keepWarmMs: 60000 }], {
    runAction: async (_slotId, action) =>
      action.kind === 'slot-action' && action.actionId === 'app.release' && blocked
        ? { ok: false, detail: 'Ownership is unconfirmed' }
        : { ok: true },
  });
  assert.equal((await acquire(registry, 'app', 'owner')).ok, true);
  await registry.release({ slotId: SLOT, ownerRunId: 'owner', keepWarm: true });
  assert.equal((await registry.stopWarmProviders(SLOT, ['app'])).failures.length, 1);
  blocked = false;
  assert.equal((await registry.stopWarmProviders(SLOT, ['app'])).released.length, 1);
  const lease = (await registry.status({ slotId: SLOT })).leases[0];
  assert.equal(lease.state, 'released');
  assert.equal(lease.cleanupFailure, undefined);
  assert.equal(lease.providerCleanupDeferred, undefined);
  assert.equal((await acquire(registry, 'app', 'next-owner')).ok, true);
});

test('warm cleanup uses the current provider instance after a cold release and restart', async (t) => {
  let generation = 0;
  const { registry } = await fixture(t, [{ ...entry('app'), keepWarmMs: 60000 }], {
    captureProviderProcesses: async () => [
      { pid: ++generation, group: generation, identity: `birth-${generation}` },
    ],
    checkProviderCleanup: async (_slotId, _entry, frames) => {
      assert.equal(
        frames?.[0]?.pid,
        generation,
        'Only the current provider instance may be cleaned up',
      );
      return null;
    },
  });
  assert.equal((await acquire(registry, 'app', 'first')).ok, true);
  await registry.release({ slotId: SLOT, ownerRunId: 'first', keepWarm: false });
  assert.equal((await acquire(registry, 'app', 'second')).ok, true);
  await registry.release({ slotId: SLOT, ownerRunId: 'second', keepWarm: true });
  assert.equal((await registry.stopWarmProviders(SLOT, ['app'])).failures.length, 0);
});

test('a release hook that finds its provider already stopped releases the lease', async (t) => {
  const frame = { pid: 52393, group: 52393, identity: 'born', resourceId: 'browser' };
  let gone: boolean | Error = false;
  const checked: unknown[] = [];
  const { registry, actions } = await fixture(t, [entry('web')], {
    captureProviderProcesses: async () => [frame],
    runAction: async (_slotId, action) =>
      action.kind === 'slot-action' && action.actionId === 'web.release'
        ? { ok: false, detail: 'No running browser found' }
        : { ok: true },
    providerProcessesGone: async (_slotId, _entry, frames) => {
      checked.push(frames);
      if (gone instanceof Error) throw gone;
      return gone;
    },
  });
  assert.equal((await acquire(registry, 'web', 'owner')).ok, true);
  // While the provider may still run, or the probe can't tell (a spawn failure), the refusal
  // stays a durable failure that blocks the slot.
  for (const uncertain of [false, new Error('Provider process identity capture failed')]) {
    gone = uncertain;
    const refused = await registry.release({ slotId: SLOT, ownerRunId: 'owner', keepWarm: false });
    assert.equal(refused.ok, false);
    const lease = (await registry.status({ slotId: SLOT })).leases[0];
    assert.equal(lease.state, 'error');
    assert.match(lease.cleanupFailure ?? '', /No running browser found/);
    assert.equal((await acquire(registry, 'web', 'next')).ok, false);
  }

  gone = true;
  const released = await registry.release({ slotId: SLOT, ownerRunId: 'owner', keepWarm: false });
  assert.equal(released.ok, true);
  assert.deepEqual(released.effects, ['release web']);
  const lease = (await registry.status({ slotId: SLOT })).leases.find(
    (entry) => entry.owner.runId === 'owner',
  )!;
  assert.equal(lease.state, 'released');
  assert.equal(lease.cleanupFailure, undefined);
  assert.deepEqual(checked, [[frame], [frame], [frame]]);
  assert.deepEqual(
    actions.filter((action) => action === 'web.release'),
    ['web.release', 'web.release', 'web.release'],
  );
  assert.equal((await acquire(registry, 'web', 'next')).ok, true);
});

test('identity capture failure settles acquisition and records uncertain cleanup', async (t) => {
  const frame = { pid: 123, group: 123, identity: 'born' };
  let cleanupBlocked = true;
  const { registry, actions } = await fixture(
    t,
    [entry('leaf'), entry('dep', 'exclusive', ['leaf']), entry('app', 'exclusive', ['dep'])],
    {
      captureProviderProcesses: async (_slotId, entry) => {
        if (entry.id === 'app') throw new Error('Node disconnected');
        return [];
      },
      runAction: async (_slotId, action) =>
        action.kind === 'slot-action' && action.actionId === 'app.acquire'
          ? { ok: true, providerProcesses: [frame] }
          : { ok: true },
      checkProviderCleanup: async (_slotId, entry, frames) => {
        if (entry.id === 'app') {
          assert.deepEqual(frames, [frame]);
          return cleanupBlocked ? 'Node unavailable' : null;
        }
        return null;
      },
    },
  );
  const result = await acquire(registry, 'app', 'owner');
  assert.equal(result.ok, false);
  const leases = (await registry.status({ slotId: SLOT })).leases;
  const app = leases.find((lease) => lease.capabilityId === 'app');
  assert.equal(app?.state, 'error');
  assert.match(app?.cleanupFailure ?? '', /Node unavailable/);
  assert.equal(leases.find((lease) => lease.capabilityId === 'dep')?.state, 'acquired');
  assert.equal(leases.find((lease) => lease.capabilityId === 'leaf')?.state, 'acquired');
  assert.deepEqual(
    actions.filter((action) => action.endsWith('.release')),
    [],
  );
  assert.ok(
    leases.every((lease) => lease.state !== 'acquiring'),
    'No acquisition may remain unsettled',
  );
  cleanupBlocked = false;
  assert.equal(
    (await registry.release({ slotId: SLOT, ownerRunId: 'owner', keepWarm: false })).ok,
    true,
  );
  assert.deepEqual(
    actions.filter((action) => action.endsWith('.release')),
    ['app.release', 'dep.release', 'leaf.release'],
  );
  assert.ok(
    (await registry.status({ slotId: SLOT })).leases.every((lease) => lease.state === 'released'),
  );
});

test('a failed warm cleanup keeps the dependency it still holds', async (t) => {
  const warmApp = { ...entry('app', 'exclusive', ['metro']), keepWarmMs: 600_000 };
  const warmMetro = { ...entry('metro'), keepWarmMs: 600_000 };
  const { registry, actions } = await fixture(t, [warmApp, warmMetro], {
    runAction: async (_slotId, action) =>
      action.kind === 'slot-action' && action.actionId === 'app.release'
        ? { ok: false, detail: 'app shutdown exited 1' }
        : { ok: true },
  });
  assert.equal((await acquire(registry, 'app', 'run-a')).ok, true);
  await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });
  actions.length = 0;

  // Both are warm and both are asked to stop. app fails, so metro must stay.
  const summary = await registry.stopWarmProviders(SLOT, ['app', 'metro']);
  assert.deepEqual(
    actions.filter((action) => action.endsWith('.release')),
    ['app.release'],
    `metro was stopped under a parent that failed to stop: ${actions.join(', ')}`,
  );
  assert.deepEqual(
    summary.failures.map((failure) => failure.capabilityId),
    ['app'],
  );
  assert.deepEqual(
    summary.deferred.map((lease) => lease.capabilityId),
    ['metro'],
  );
  assert.deepEqual(summary.released, []);
});

test('an expired warm provider is adopted after a health check, not duplicated', async (t) => {
  let clock = new Date('2026-08-11T00:00:00.000Z');
  const warm = { ...entry('metro'), keepWarmMs: 60_000 };
  const { registry, actions } = await fixture(t, [warm], { now: () => clock });
  assert.equal((await acquire(registry, 'metro', 'run-a')).ok, true);
  await registry.release({ slotId: SLOT, ownerRunId: 'run-a', capabilityId: 'metro' });

  // Past the deadline, before the sweeper ran: the provider may still be alive.
  clock = new Date('2026-08-11T00:05:00.000Z');
  actions.length = 0;
  const again = await acquire(registry, 'metro', 'run-b');
  assert.equal(again.ok, true);
  assert.ok(actions.includes('metro.health'), `no health check ran: ${actions.join(', ')}`);
  assert.ok(
    !actions.includes('metro.acquire'),
    `a healthy expired-warm provider was started again: ${actions.join(', ')}`,
  );
});

test('an expired warm provider that is dead is cleaned up before a fresh acquire', async (t) => {
  let clock = new Date('2026-08-11T00:00:00.000Z');
  let healthy = true;
  const warm = { ...entry('metro'), keepWarmMs: 60_000 };
  const { registry, actions } = await fixture(t, [warm], {
    now: () => clock,
    runAction: async (_slotId, action) =>
      action.kind === 'slot-action' && action.actionId === 'metro.health' && !healthy
        ? { ok: false, detail: 'metro is not responding' }
        : { ok: true },
  });
  assert.equal((await acquire(registry, 'metro', 'run-a')).ok, true);
  await registry.release({ slotId: SLOT, ownerRunId: 'run-a', capabilityId: 'metro' });

  clock = new Date('2026-08-11T00:05:00.000Z');
  healthy = false;
  actions.length = 0;
  const again = await acquire(registry, 'metro', 'run-b');
  // Health fails, so the stale provider is torn down before a new one starts.
  assert.ok(actions.includes('metro.release'), actions.join(', '));
  assert.equal(again.ok, false, 'the dead provider is reported, not silently replaced');
});

test('a stale warm provider is stopped through its own definition when that definition is still in the catalog', async (t) => {
  // The project duplicated the provider under a new id during a migration, so
  // the digest the warm lease carries still resolves — to `metro-legacy`.
  const current = { ...entry('metro'), keepWarmMs: 600_000 };
  const legacy = { ...entry('metro-legacy'), keepWarmMs: 600_000 };
  const { registry, actions } = await fixture(t, [current, legacy]);
  assert.equal((await acquire(registry, 'metro', 'run-a')).ok, true);
  await registry.release({ slotId: SLOT, ownerRunId: 'run-a', capabilityId: 'metro' });

  // Redefine `metro`; its old definition survives under the legacy id.
  legacy.provenance = { ...legacy.provenance, digest: current.provenance.digest };
  current.provenance = { ...current.provenance, digest: 'digest-metro-v2' };
  current.version = '2';
  actions.length = 0;

  const again = await acquire(registry, 'metro', 'run-b');
  assert.equal(again.ok, true);
  // The old provider is stopped through its own release action, not the new one's.
  assert.ok(
    actions.includes('metro-legacy.release'),
    `the old definition's release did not run: ${actions.join(', ')}`,
  );
  assert.ok(actions.includes('metro.acquire'), `no fresh acquire ran: ${actions.join(', ')}`);
  assert.ok(
    actions.indexOf('metro-legacy.release') < actions.indexOf('metro.acquire'),
    `cleanup must precede the fresh acquire: ${actions.join(', ')}`,
  );
});

test('a stale warm provider whose definition is gone fails closed instead of guessing', async (t) => {
  const warm = { ...entry('metro'), keepWarmMs: 600_000 };
  const { registry, actions } = await fixture(t, [warm]);
  assert.equal((await acquire(registry, 'metro', 'run-a')).ok, true);
  await registry.release({ slotId: SLOT, ownerRunId: 'run-a', capabilityId: 'metro' });
  const before = await registry.status({ slotId: SLOT });
  const staleLeaseId = before.leases[0]!.id;
  assert.ok(before.leases[0]?.keepWarmUntil, 'precondition: the lease is warm');

  // The definition that started it is replaced outright and is not in the catalog.
  warm.provenance = { ...warm.provenance, digest: 'digest-metro-v2' };
  warm.version = '2';
  actions.length = 0;

  const again = await acquire(registry, 'metro', 'run-b');
  assert.equal(again.ok, false, 'the acquire must not report success');
  if (again.ok) return;
  assert.equal(again.conflict.kind, 'unavailable');
  assert.match(again.conflict.reason, /no longer in the .* catalog/);
  assert.match(again.conflict.reason, new RegExp(`lease ${staleLeaseId}`));

  // Nothing was guessed from the new definition, and no second provider started.
  assert.deepEqual(
    actions.filter((action) => action.endsWith('.release') || action.endsWith('.acquire')),
    [],
    `an action was run against a definition that did not start the provider: ${actions.join(', ')}`,
  );
  const after = await registry.status({ slotId: SLOT });
  const stale = after.leases.find((l) => l.id === staleLeaseId);
  assert.equal(stale?.state, 'error');
  assert.match(stale?.cleanupFailure ?? '', /Stop the provider, then retry/);
  assert.deepEqual(
    after.leases.filter((l) => holdsProviderForTest(l)),
    [],
    'no second provider may be running',
  );
});

test('affected-resource metadata reaches capability status and is part of the provenance digest', async (t) => {
  const declared = entry('gateway');
  declared.affectedResources = [
    { resourceId: 'dev-server', ownership: 'slot-lifecycle', releaseEffect: 'retain' },
  ];
  const { registry } = await fixture(t, [declared]);

  const status = await registry.status({ slotId: SLOT });
  assert.deepEqual(
    status.catalog.find((capability) => capability.id === 'gateway')?.affectedResources,
    [{ resourceId: 'dev-server', ownership: 'slot-lifecycle', releaseEffect: 'retain' }],
    'machine parking reads this off capability.status, so it must survive the catalog copy',
  );

  // The field changes what a release does, so it belongs in the digest even
  // though that invalidates every live lease once on the deploy that adds it.
  const { id, project, provenance, availability, ...withMetadata } = declared;
  void id;
  void project;
  void provenance;
  void availability;
  const { affectedResources, ...withoutMetadata } = withMetadata;
  void affectedResources;
  assert.notEqual(
    runtimeCapabilityProviderDigest(withMetadata),
    runtimeCapabilityProviderDigest(withoutMetadata),
  );
  assert.notEqual(
    runtimeCapabilityProviderDigest(withMetadata),
    runtimeCapabilityProviderDigest({
      ...withMetadata,
      affectedResources: [
        { resourceId: 'dev-server', ownership: 'slot-lifecycle', releaseEffect: 'stop' },
      ],
    }),
    'flipping retain to stop must not be adoptable under the same digest',
  );
});

// ── ADR-054 item 3: device re-targeting ───────────────────────────────────────

function acquireWithParameters(
  registry: RuntimeCapabilityRegistry,
  capabilityId: string,
  ownerRunId: string,
  parameters: Record<string, unknown>,
) {
  return registry.acquire({
    slotId: SLOT,
    capabilityId,
    ownerRunId,
    parameters,
    proofRequirement: { capabilityId, reason: `prove ${capabilityId}`, mode: 'state' },
  });
}

const DEVICE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: { simulator: { type: 'string', pattern: '^[A-Za-z0-9._:-]+$' } },
};

test('a provider action is run with the acquiring lease parameters', async (t) => {
  const device = { ...entry('sim'), parameters: DEVICE_SCHEMA };
  const { registry, actionCalls } = await fixture(t, [device]);

  const acquired = await acquireWithParameters(registry, 'sim', 'run-a', { simulator: 'SIM-2' });
  assert.equal(acquired.ok, true);
  assert.deepEqual(
    actionCalls
      .filter((call) => call.action.startsWith('sim.'))
      .map(({ action, parameters }) => ({ action, parameters })),
    [
      { action: 'sim.acquire', parameters: { simulator: 'SIM-2' } },
      { action: 'sim.health', parameters: { simulator: 'SIM-2' } },
    ],
  );
});

test('release runs against the device its own lease acquired', async (t) => {
  const device = { ...entry('sim'), parameters: DEVICE_SCHEMA };
  const { registry, actionCalls } = await fixture(t, [device]);
  await acquireWithParameters(registry, 'sim', 'run-a', { simulator: 'SIM-2' });

  await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });
  assert.deepEqual(
    actionCalls
      .filter((call) => call.action === 'sim.release')
      .map(({ action, parameters }) => ({ action, parameters })),
    [{ action: 'sim.release', parameters: { simulator: 'SIM-2' } }],
  );
});

test('a device identity outside the shell-safe charset is refused by the provider layer', async (t) => {
  // The registry itself is charset-agnostic: the refusal is the production
  // `runAction`, which is what turns a parameter into a hook template variable.
  const device = { ...entry('sim'), parameters: { type: 'object' } };
  const { registry } = await fixture(t, [device], {
    runAction: async (_slotId, _action, parameters) => {
      const resolved = deviceTargetExtraVars(parameters);
      return resolved.ok ? { ok: true } : { ok: false, detail: resolved.reason };
    },
  });

  const refused = await acquireWithParameters(registry, 'sim', 'run-a', {
    simulator: '$(whoami)',
  });
  assert.equal(refused.ok, false);
  if (refused.ok) return;
  assert.equal(refused.conflict.kind, 'unavailable');
  assert.match(refused.conflict.reason, /must be a string matching/);
});

test('a target another slot holds is refused before the provider boots anything', async (t) => {
  const device = { ...entry('sim'), parameters: DEVICE_SCHEMA };
  const seen: Array<{ slotId: string; parameters: Record<string, unknown> }> = [];
  const { registry, actions } = await fixture(t, [device], {
    assertTargetAvailable: async (input) => {
      seen.push({ slotId: input.slotId, parameters: input.parameters });
      return input.parameters.simulator === 'SIM-TAKEN'
        ? "Device 'SIM-TAKEN' is the ios-simulator of slot 'slot-b'"
        : null;
    },
  });

  const refused = await acquireWithParameters(registry, 'sim', 'run-a', {
    simulator: 'SIM-TAKEN',
  });
  assert.equal(refused.ok, false);
  if (refused.ok) return;
  assert.equal(refused.conflict.kind, 'invalid-request');
  assert.match(refused.conflict.reason, /slot 'slot-b'/);
  assert.deepEqual(actions, [], 'no provider action may run for a refused target');

  const allowed = await acquireWithParameters(registry, 'sim', 'run-a', { simulator: 'SIM-FREE' });
  assert.equal(allowed.ok, true);
  assert.deepEqual(
    seen.map((call) => call.parameters.simulator),
    ['SIM-TAKEN', 'SIM-FREE'],
  );
});

test('a capability that claims no device never pays for the target guard', async (t) => {
  let called = 0;
  const { registry } = await fixture(t, [entry('browser')], {
    assertTargetAvailable: async () => {
      called += 1;
      return null;
    },
  });
  assert.equal((await acquire(registry, 'browser', 'run-a')).ok, true);
  assert.equal(called, 0);
});

test('an ordinary acquire for the slot own device is guarded too', async (t) => {
  // The device an acquire with no parameters resolves to is the slot's
  // configured one, and another slot may have re-targeted onto exactly that
  // device. Checking only acquires that NAME a device left the common case —
  // any ordinary validation — able to boot a device a second time.
  const device = { ...entry('sim'), parameters: DEVICE_SCHEMA };
  device.cost = {
    class: 'high',
    resources: [{ id: 'ios-simulator', access: 'exclusive', kind: 'device' }],
  };
  const seen: Array<Record<string, unknown>> = [];
  const { registry } = await fixture(t, [device], {
    assertTargetAvailable: async (input) => {
      seen.push(input.parameters);
      return "Device 'fs-4' is the ios-simulator of slot 'slot-b'";
    },
  });

  const refused = await acquire(registry, 'sim', 'run-a');
  assert.equal(refused.ok, false, 'a bare acquire onto a taken device must be refused');
  if (refused.ok) return;
  assert.equal(refused.conflict.kind, 'invalid-request');
  assert.match(refused.conflict.reason, /slot 'slot-b'/);
  assert.deepEqual(seen, [{}], 'the guard resolves the slot device itself from empty parameters');
});

test('a warm provider on another device is stopped with its own identity, not the requested one', async (t) => {
  const device = { ...entry('sim'), parameters: DEVICE_SCHEMA, keepWarmMs: 600_000 };
  const { registry, actionCalls } = await fixture(t, [device]);
  await acquireWithParameters(registry, 'sim', 'run-a', { simulator: 'SIM-1' });
  await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });
  const warm = (await registry.status({ slotId: SLOT })).leases[0];
  assert.equal(warm?.keepWarmUntil, '2026-08-11T00:10:00.000Z');
  actionCalls.length = 0;

  const retargeted = await acquireWithParameters(registry, 'sim', 'run-b', {
    simulator: 'SIM-2',
  });
  assert.equal(retargeted.ok, true);
  // The warm provider is never health-probed with the new identity, and its
  // shutdown names SIM-1. Probing with SIM-2 would report the warm provider
  // healthy or dead for the wrong device.
  assert.deepEqual(
    actionCalls.map(({ action, parameters }) => ({ action, parameters })),
    [
      { action: 'sim.release', parameters: { simulator: 'SIM-1' } },
      { action: 'sim.acquire', parameters: { simulator: 'SIM-2' } },
      { action: 'sim.health', parameters: { simulator: 'SIM-2' } },
    ],
  );
});

test('a warm provider on the SAME device is still adopted without rebooting it', async (t) => {
  const device = { ...entry('sim'), parameters: DEVICE_SCHEMA, keepWarmMs: 600_000 };
  const { registry, actionCalls } = await fixture(t, [device]);
  await acquireWithParameters(registry, 'sim', 'run-a', { simulator: 'SIM-1' });
  await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });
  actionCalls.length = 0;

  const reused = await acquireWithParameters(registry, 'sim', 'run-b', { simulator: 'SIM-1' });
  assert.equal(reused.ok, true);
  assert.equal(
    actionCalls.filter((call) => call.action === 'sim.acquire').length,
    0,
    'a healthy warm provider on the same device must be adopted, not rebooted',
  );
});

test('a same-owner lease on a different device is refused rather than silently reused', async (t) => {
  const device = { ...entry('sim'), parameters: DEVICE_SCHEMA };
  const { registry } = await fixture(t, [device]);
  await acquireWithParameters(registry, 'sim', 'run-a', { simulator: 'SIM-1' });

  const refused = await acquireWithParameters(registry, 'sim', 'run-a', { simulator: 'SIM-2' });
  assert.equal(refused.ok, false);
  if (refused.ok) return;
  assert.equal(refused.conflict.kind, 'invalid-request');
  assert.match(refused.conflict.reason, /different parameters/);
});

test('the cross-slot guard sees a warm provider, which runs under no active lease', async (t) => {
  const device = { ...entry('sim'), parameters: DEVICE_SCHEMA, keepWarmMs: 600_000 };
  const seen: Array<{ slotId: string; capabilityId: string; state: string }[]> = [];
  const { registry } = await fixture(t, [device], {
    assertTargetAvailable: async (input) => {
      seen.push(
        input.activeLeases.map((lease) => ({
          slotId: lease.slotId,
          capabilityId: lease.capabilityId,
          state: lease.state,
        })),
      );
      return null;
    },
  });
  await acquireWithParameters(registry, 'sim', 'run-a', { simulator: 'SIM-1' });
  await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });
  const warm = (await registry.status({ slotId: SLOT })).leases[0];
  assert.equal(warm?.state, 'released');
  assert.equal(warm?.keepWarmUntil, '2026-08-11T00:10:00.000Z');
  seen.length = 0;

  await acquireWithParameters(registry, 'sim', 'run-b', { simulator: 'SIM-9' });
  // Keep-warm is the one state where a device is running with no active lease.
  // A guard that could not see it would let a second slot adopt the device, and
  // the warm sweeper would then stop it under that slot's live run.
  assert.deepEqual(seen[0], [{ slotId: SLOT, capabilityId: 'sim', state: 'released' }]);
});

test('a released lease with no keep-warm window is not offered to the guard', async (t) => {
  const device = { ...entry('sim'), parameters: DEVICE_SCHEMA };
  const seen: Array<Array<{ state: string }>> = [];
  const { registry } = await fixture(t, [device], {
    assertTargetAvailable: async (input) => {
      seen.push(input.activeLeases.map((lease) => ({ state: lease.state })));
      return null;
    },
  });
  await acquireWithParameters(registry, 'sim', 'run-a', { simulator: 'SIM-1' });
  await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });
  seen.length = 0;

  await acquireWithParameters(registry, 'sim', 'run-b', { simulator: 'SIM-9' });
  assert.deepEqual(seen[0], [], 'a released provider that was stopped holds no device');
});

test('a device reached as a dependency is acquired with the device the plan names', async (t) => {
  // The shipped shape: companion-native-client-ios depends on ios-simulator.
  // Reconcilers walk capabilities in id order, so the client is reached first
  // and used to pin its dependency to the slot's configured device — after
  // which the requirement that actually named a target was refused.
  const device = { ...entry('sim'), parameters: DEVICE_SCHEMA };
  const client = { ...entry('client', 'exclusive', ['sim']) };
  const { registry, actionCalls } = await fixture(t, [device, client]);

  const acquired = await registry.acquire({
    slotId: SLOT,
    capabilityId: 'client',
    ownerRunId: 'run-a',
    proofRequirement: { capabilityId: 'client', reason: 'prove client', mode: 'state' },
    dependencyParameters: { sim: { simulator: 'SIM-2' } },
  });
  assert.equal(acquired.ok, true);
  if (!acquired.ok) return;
  assert.deepEqual(
    acquired.dependencyLeases.find((lease) => lease.capabilityId === 'sim')?.parameters,
    { simulator: 'SIM-2' },
  );
  assert.deepEqual(
    actionCalls.filter((call) => call.action === 'sim.acquire').map(({ parameters }) => parameters),
    [{ simulator: 'SIM-2' }],
  );

  // The requirement that names the device now agrees with the lease its parent
  // created, so the re-target completes instead of refusing itself.
  const direct = await acquireWithParameters(registry, 'sim', 'run-a', { simulator: 'SIM-2' });
  assert.equal(direct.ok, true);
});

test('the stored proof plan supplies dependency parameters when the caller passes none', async (t) => {
  const device = { ...entry('sim'), parameters: DEVICE_SCHEMA };
  const client = { ...entry('client', 'exclusive', ['sim']) };
  const { registry, actionCalls } = await fixture(t, [device, client]);
  // Recorded by the device's own top-level acquire.
  await acquireWithParameters(registry, 'sim', 'run-a', { simulator: 'SIM-2' });
  await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });
  actionCalls.length = 0;

  await registry.acquire({
    slotId: SLOT,
    capabilityId: 'client',
    ownerRunId: 'run-a',
    proofRequirement: { capabilityId: 'client', reason: 'prove client', mode: 'state' },
  });
  assert.deepEqual(
    actionCalls.filter((call) => call.action === 'sim.acquire').map(({ parameters }) => parameters),
    [{ simulator: 'SIM-2' }],
  );
});

test('a refusal caused by a dependency lease names that dependency', async (t) => {
  const device = { ...entry('sim'), parameters: DEVICE_SCHEMA };
  const client = { ...entry('client', 'exclusive', ['sim']) };
  const { registry } = await fixture(t, [device, client]);
  await registry.acquire({
    slotId: SLOT,
    capabilityId: 'client',
    ownerRunId: 'run-a',
    proofRequirement: { capabilityId: 'client', reason: 'prove client', mode: 'state' },
    dependencyParameters: { sim: { simulator: 'SIM-1' } },
  });

  const refused = await acquireWithParameters(registry, 'sim', 'run-a', { simulator: 'SIM-2' });
  assert.equal(refused.ok, false);
  if (refused.ok) return;
  // "different parameters" alone pointed the operator at the wrong requirement.
  assert.match(refused.conflict.reason, /held as a dependency of client/);
  assert.match(refused.conflict.reason, /SIM-1/);
});

test('the stored proof plan records the device an acquire actually used', async (t) => {
  // The plan is the default requirement set for the next validation-prepare, so
  // a plan that forgot the device would quietly send the run back to the slot's
  // configured one — or be refused for disagreeing with the lease it holds.
  const device = { ...entry('sim'), parameters: DEVICE_SCHEMA };
  const { registry } = await fixture(t, [device]);
  await acquireWithParameters(registry, 'sim', 'run-a', { simulator: 'SIM-2' });

  const status = await registry.status({ slotId: SLOT });
  assert.deepEqual(status.proofPlans['run-a']?.requirements, [
    {
      capabilityId: 'sim',
      reason: 'prove sim',
      mode: 'state',
      parameters: { simulator: 'SIM-2' },
    },
  ]);
});

test('the guard is told whether the capability claims a device, never left to re-read it', async (t) => {
  // Re-deriving it from a catalog read meant a config file mid-write could make
  // the guard skip itself for exactly the acquires it exists to check.
  const device = { ...entry('sim'), parameters: DEVICE_SCHEMA };
  device.cost = {
    class: 'high',
    resources: [{ id: 'ios-simulator', access: 'exclusive', kind: 'device' }],
  };
  const seen: Array<{ capabilityId: string; claimsDevice: boolean }> = [];
  const { registry } = await fixture(t, [device, entry('browser')], {
    assertTargetAvailable: async (input) => {
      seen.push({ capabilityId: input.capabilityId, claimsDevice: input.claimsDevice });
      return null;
    },
  });
  assert.equal((await acquire(registry, 'sim', 'run-a')).ok, true);
  assert.equal((await acquire(registry, 'browser', 'run-b')).ok, true);
  assert.deepEqual(seen, [{ capabilityId: 'sim', claimsDevice: true }]);
});

const SLOT_B = 'slot-b';
const SLOT_C = 'slot-c';

/** A provider whose only cost is one scoped claim on a shared resource. */
function claimEntry(
  id: string,
  claim: { id: string; access: 'exclusive' | 'shared'; scope?: 'slot' | 'machine' | 'fleet' },
): RuntimeCapabilityCatalogEntry {
  const base = entry(id);
  return {
    ...base,
    cost: { class: 'low', resources: [{ kind: 'device', ...claim }] },
  };
}

function acquireOn(
  registry: RuntimeCapabilityRegistry,
  slotId: string,
  capabilityId: string,
  ownerRunId: string,
  extra: { queueOnConflict?: boolean; invocationId?: string } = {},
) {
  return registry.acquire({
    slotId,
    capabilityId,
    ownerRunId,
    proofRequirement: { capabilityId, reason: `prove ${capabilityId}`, mode: 'state' },
    ...extra,
  });
}

test('a bounded shared fleet claim queues the third proof and reserves only one freed permit', async (t) => {
  const provider = entry('testnet-proof');
  const claim = {
    id: 'shared-testnet',
    access: 'shared' as const,
    scope: 'fleet' as const,
    capacity: 2,
  };
  provider.cost.resources = [claim];
  const grants: RuntimeCapabilityClaimGrant[] = [];
  const { registry } = await fixture(t, [provider], {
    machineFor: (slot) => `host-${slot}`,
    onClaimGranted: (grant) => {
      grants.push(grant);
    },
  });
  const first = await acquireOn(registry, SLOT, provider.id, 'run-a');
  const second = await acquireOn(registry, SLOT_B, provider.id, 'run-b');
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  const third = await acquireOn(registry, SLOT_C, provider.id, 'run-c', { queueOnConflict: true });
  assert.equal(third.ok, false);
  if (third.ok) return;
  assert.equal(third.conflict.kind, 'scoped-wait');
  const fourth = await acquireOn(registry, 'slot-d', provider.id, 'run-d', {
    queueOnConflict: true,
  });
  assert.equal(fourth.ok, false);
  await registry.release({ slotId: SLOT, ownerRunId: 'run-a', keepWarm: false });
  assert.deepEqual(
    grants.map((grant) => grant.owner.runId),
    ['run-c'],
  );
  const state = await registry.status({ slotId: SLOT_C });
  assert.equal(state.leases.find((lease) => lease.owner.runId === 'run-c')?.state, 'acquiring');
  const waiting = await registry.status({ slotId: 'slot-d' });
  assert.equal(waiting.claimWaiters?.find((waiter) => waiter.owner.runId === 'run-d')?.position, 1);
  const completed = await acquireOn(registry, SLOT_C, provider.id, 'run-c', {
    queueOnConflict: true,
  });
  assert.equal(completed.ok, true);
  assert.equal(
    (await acquireOn(registry, 'slot-e', provider.id, 'run-e', { queueOnConflict: true })).ok,
    false,
  );
});

test('a waiter that leaves lets the next one take a permit freed while it was blocked', async (t) => {
  const permit = { id: 'budget', access: 'shared' as const, scope: 'fleet' as const, capacity: 2 };
  const token = { id: 'token', access: 'exclusive' as const, scope: 'fleet' as const };
  const [proof, both, only] = [entry('proof'), entry('both'), entry('only')];
  proof.cost.resources = [permit];
  both.cost.resources = [permit, token];
  only.cost.resources = [token];
  const { registry } = await fixture(t, [proof, both, only]);
  const queue = { queueOnConflict: true };
  assert.equal((await acquireOn(registry, SLOT, 'proof', 'run-a')).ok, true);
  assert.equal((await acquireOn(registry, SLOT_B, 'proof', 'run-b')).ok, true);
  assert.equal((await acquireOn(registry, SLOT_C, 'both', 'run-c', queue)).ok, false);
  assert.equal((await acquireOn(registry, 'slot-d', 'proof', 'run-d', queue)).ok, false);
  assert.equal((await acquireOn(registry, 'slot-e', 'only', 'run-e')).ok, true);
  const waiterState = async () => (await registry.status({ slotId: 'slot-d' })).leases[0]?.state;
  await registry.release({ slotId: SLOT_B, ownerRunId: 'run-b', keepWarm: false });
  assert.equal(await waiterState(), 'queued', 'run-c is first and still needs the token');
  await registry.releaseRunTerminal(SLOT_C, 'run-c');
  assert.equal(await waiterState(), 'acquiring', 'run-a holds one permit, run-d gets the other');
});

test('a bounded shared provider counts separate owners on one slot', async (t) => {
  const provider = entry('shared-proof', 'shared');
  provider.cost.resources = [{ id: 'budget', access: 'shared', scope: 'fleet', capacity: 2 }];
  const { registry } = await fixture(t, [provider]);
  assert.equal((await acquire(registry, provider.id, 'a')).ok, true);
  assert.equal((await acquire(registry, provider.id, 'b')).ok, true);
  assert.equal(
    (await acquire(registry, provider.id, 'a')).ok,
    true,
    'idempotent acquire consumes no extra permit',
  );
  assert.equal((await acquire(registry, provider.id, 'c')).ok, false);
});

test('bounded shared proof permits allow family siblings to wait for independent release', async (t) => {
  const provider = entry('proof');
  provider.cost.resources = [{ id: 'budget', access: 'shared', scope: 'fleet', capacity: 2 }];
  const grants: string[] = [];
  const { registry } = await fixture(t, [provider], {
    familyForRun: () => 'family',
    recordingCapability: provider.id,
    onClaimGranted: (grant) => {
      grants.push(grant.owner.runId);
    },
  });
  await acquireOn(registry, SLOT, provider.id, 'a', { invocationId: 'proof-a' });
  await acquireOn(registry, SLOT_B, provider.id, 'b', { invocationId: 'proof-b' });
  const queued = await acquireOn(registry, SLOT_C, provider.id, 'c', {
    queueOnConflict: true,
    invocationId: 'proof-c',
  });
  assert.equal(queued.ok, false);
  if (queued.ok) return;
  assert.equal(queued.conflict.kind, 'scoped-wait');
  await registry.release({ slotId: SLOT, ownerRunId: 'a', keepWarm: false });
  assert.deepEqual(grants, ['c']);
});

test('bounded capacity survives restart and cancelled queue places consume nothing', async (t) => {
  const provider = entry('proof');
  provider.cost.resources = [{ id: 'budget', access: 'shared', scope: 'fleet', capacity: 2 }];
  const original = await fixture(t, [provider]);
  await acquireOn(original.registry, SLOT, provider.id, 'a');
  await acquireOn(original.registry, SLOT_B, provider.id, 'b');
  await acquireOn(original.registry, SLOT_C, provider.id, 'c', { queueOnConflict: true });
  const grants: string[] = [];
  let next = 0;
  const restarted = new RuntimeCapabilityRegistry({
    store: new RuntimeCapabilityStore(original.storePath),
    catalogForSlot: async (slotId) => ({
      slotId,
      project: 'test-project',
      capabilities: [provider],
    }),
    runAction: async () => ({ ok: true }),
    onClaimGranted: (grant) => {
      grants.push(grant.owner.runId);
    },
    leaseId: () => `restart-${++next}`,
  });
  assert.equal((await restarted.status({ slotId: SLOT })).leases[0]?.claims?.[0]?.capacity, 2);
  const queued = await acquireOn(restarted, 'slot-d', provider.id, 'd', { queueOnConflict: true });
  assert.equal(queued.ok, false);
  await restarted.release({ slotId: SLOT_C, ownerRunId: 'c', keepWarm: false });
  assert.deepEqual(grants, []);
  await restarted.release({ slotId: SLOT_B, ownerRunId: 'b', keepWarm: false });
  assert.deepEqual(grants, ['d']);
});

test('recording leases retain their requirement without entering the run resource plan', async (t) => {
  const browser = entry('browser');
  const recording = entry('recorded-proof');
  const { registry } = await fixture(t, [browser, recording], {
    recordingCapability: recording.id,
  });
  await acquire(registry, browser.id, 'run-a');
  const result = await acquireOn(registry, SLOT, recording.id, 'run-a', {
    invocationId: 'recording-a',
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.lease.purpose, 'recording');
  assert.equal(result.lease.proofRequirement?.capabilityId, recording.id);
  assert.deepEqual(
    (await registry.status({ slotId: SLOT })).proofPlans['run-a']?.requirements.map(
      (requirement) => requirement.capabilityId,
    ),
    ['browser'],
  );
  await registry.release({
    slotId: SLOT,
    ownerRunId: 'run-a',
    leaseId: result.lease.id,
    keepWarm: false,
  });
  assert.deepEqual(
    (await registry.status({ slotId: SLOT })).proofPlans['run-a']?.requirements.map(
      (requirement) => requirement.capabilityId,
    ),
    ['browser'],
  );
});

test('separate recorded commands on one run consume separate permits and queue independently', async (t) => {
  const provider = entry('recording');
  provider.cost.resources = [{ id: 'budget', access: 'shared', scope: 'fleet', capacity: 2 }];
  const grants: RuntimeCapabilityClaimGrant[] = [];
  const { registry } = await fixture(t, [provider], {
    recordingCapability: provider.id,
    onClaimGranted: (grant) => {
      grants.push(grant);
    },
  });
  const take = (invocationId: string) =>
    acquireOn(registry, SLOT, provider.id, 'same-run', { invocationId, queueOnConflict: true });
  const first = await take('a');
  const second = await take('b');
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  const third = await take('c');
  const fourth = await take('d');
  assert.equal(third.ok, false);
  assert.equal(fourth.ok, false);
  if (third.ok || fourth.ok) return;
  assert.equal(third.conflict.kind, 'scoped-wait');
  assert.equal(fourth.conflict.kind, 'scoped-wait');
  await registry.release({
    slotId: SLOT,
    ownerRunId: 'same-run',
    invocationId: 'a',
    keepWarm: false,
  });
  assert.equal(grants.length, 1);
  assert.equal(grants[0]?.purpose, 'recording');
  const state = await registry.status({ slotId: SLOT });
  assert.equal(state.leases.find((lease) => lease.invocationId === 'b')?.state, 'acquired');
  assert.equal(state.leases.find((lease) => lease.invocationId === 'c')?.state, 'acquiring');
  assert.equal(state.leases.find((lease) => lease.invocationId === 'd')?.state, 'queued');
  assert.equal((await take('c')).ok, true);
  assert.equal((await registry.status({ slotId: SLOT })).proofPlans['same-run'], undefined);
});

test('a fleet-scoped exclusive claim conflicts across slots and a slot-scoped one does not', async (t) => {
  const { registry } = await fixture(t, [
    claimEntry('recording', { id: 'capture-helper', access: 'exclusive', scope: 'fleet' }),
    claimEntry('local-only', { id: 'scratch-port', access: 'exclusive', scope: 'slot' }),
  ]);

  const held = await acquireOn(registry, SLOT, 'recording', 'run-a');
  assert.equal(held.ok, true);
  if (!held.ok) return;
  assert.deepEqual(held.lease.claims, [
    { id: 'capture-helper', access: 'exclusive', scope: 'fleet' },
  ]);

  const foreign = await acquireOn(registry, SLOT_B, 'recording', 'run-b');
  assert.equal(foreign.ok, false);
  if (foreign.ok) return;
  assert.equal(foreign.conflict.kind, 'lease-conflict');
  assert.match(foreign.conflict.reason, /claimed at fleet scope/);
  assert.match(foreign.conflict.reason, /slot-a/);
  assert.match(foreign.conflict.reason, /run-a/);

  const slotScoped = await acquireOn(registry, SLOT, 'local-only', 'run-c');
  assert.equal(slotScoped.ok, true);
  const elsewhere = await acquireOn(registry, SLOT_B, 'local-only', 'run-d');
  assert.equal(elsewhere.ok, true, 'a slot-scoped claim never reaches another slot');
});

test('a machine-scoped claim conflicts on its own machine only', async (t) => {
  const { registry } = await fixture(
    t,
    [claimEntry('android', { id: 'usb-hub', access: 'exclusive', scope: 'machine' })],
    { machineFor: (slotId) => (slotId === SLOT_C ? 'other-mac' : 'macwork') },
  );

  assert.equal((await acquireOn(registry, SLOT, 'android', 'run-a')).ok, true);
  const sameMachine = await acquireOn(registry, SLOT_B, 'android', 'run-b');
  assert.equal(sameMachine.ok, false);
  if (sameMachine.ok) return;
  assert.match(sameMachine.conflict.reason, /claimed at machine scope/);
  assert.equal(
    (await acquireOn(registry, SLOT_C, 'android', 'run-c')).ok,
    true,
    'a device name identifies a device on one machine only',
  );
});

test('queueOnConflict takes a FIFO place in line and reports the blocking owner', async (t) => {
  let clock = Date.parse('2026-08-11T00:00:00.000Z');
  const { registry } = await fixture(
    t,
    [claimEntry('recording', { id: 'capture-helper', access: 'exclusive', scope: 'fleet' })],
    { now: () => new Date((clock += 1000)) },
  );
  assert.equal((await acquireOn(registry, SLOT, 'recording', 'run-a')).ok, true);

  const first = await acquireOn(registry, SLOT_B, 'recording', 'run-b', { queueOnConflict: true });
  assert.equal(first.ok, false);
  if (first.ok) return;
  assert.equal(first.conflict.kind, 'scoped-wait');
  if (first.conflict.kind !== 'scoped-wait') return;
  assert.equal(first.conflict.claimId, 'capture-helper');
  assert.equal(first.conflict.scope, 'fleet');
  assert.equal(first.conflict.owner.runId, 'run-a');
  assert.equal(first.conflict.position, 1);

  const second = await acquireOn(registry, SLOT_C, 'recording', 'run-c', { queueOnConflict: true });
  assert.equal(second.ok, false);
  if (second.ok) return;
  assert.equal(second.conflict.kind, 'scoped-wait');
  if (second.conflict.kind !== 'scoped-wait') return;
  assert.equal(second.conflict.position, 2);

  // Asking again keeps the original place rather than going to the back.
  const repeat = await acquireOn(registry, SLOT_B, 'recording', 'run-b', { queueOnConflict: true });
  assert.equal(repeat.ok, false);
  if (repeat.ok) return;
  assert.equal(repeat.conflict.kind, 'scoped-wait');
  if (repeat.conflict.kind !== 'scoped-wait') return;
  assert.equal(repeat.conflict.position, 1);
  assert.equal(repeat.conflict.queuedLeaseId, first.conflict.queuedLeaseId);

  const status = await registry.status({ slotId: SLOT_C });
  assert.deepEqual(
    status.claimWaiters?.map((waiter) => [waiter.position, waiter.owner.runId]),
    [
      [1, 'run-b'],
      [2, 'run-c'],
    ],
  );
  assert.equal(status.claimWaiters?.[1]?.blockingOwner.runId, 'run-a');
});

test('releasing the holder reserves the claim for the head waiter and grants it', async (t) => {
  let clock = Date.parse('2026-08-11T00:00:00.000Z');
  const events: RuntimeCapabilityLifecycleEvent[] = [];
  const grants: Array<{ runId: string; claimId: string; leaseId: string }> = [];
  const { registry, actions } = await fixture(
    t,
    [claimEntry('recording', { id: 'capture-helper', access: 'exclusive', scope: 'fleet' })],
    {
      now: () => new Date((clock += 1000)),
      onEvent: (event) => events.push(event),
      onClaimGranted: (grant) =>
        grants.push({
          runId: grant.owner.runId,
          claimId: grant.claimId,
          leaseId: grant.leaseId,
        }),
    },
  );
  assert.equal((await acquireOn(registry, SLOT, 'recording', 'run-a')).ok, true);
  const queuedB = await acquireOn(registry, SLOT_B, 'recording', 'run-b', {
    queueOnConflict: true,
  });
  assert.equal(
    (await acquireOn(registry, SLOT_C, 'recording', 'run-c', { queueOnConflict: true })).ok,
    false,
  );
  assert.equal(queuedB.ok, false);
  if (queuedB.ok) return;
  assert.equal(queuedB.conflict.kind, 'scoped-wait');
  if (queuedB.conflict.kind !== 'scoped-wait') return;

  await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });

  // A RESERVATION, not a boot: the claim is held for run-b and the wait record
  // is still attached, which is what makes it survivable across a restart.
  const reserved = (await registry.status({ slotId: SLOT_B })).leases;
  assert.equal(reserved[0]?.id, queuedB.conflict.queuedLeaseId);
  assert.equal(reserved[0]?.state, 'acquiring');
  assert.equal(reserved[0]?.wait?.claimId, 'capture-helper');
  assert.equal(
    actions.filter((action) => action === 'recording.acquire').length,
    1,
    'the drain runs no provider action; only the original holder ever booted one',
  );
  assert.deepEqual(grants, [
    { runId: 'run-b', claimId: 'capture-helper', leaseId: queuedB.conflict.queuedLeaseId },
  ]);

  const stillQueued = (await registry.status({ slotId: SLOT_C })).leases;
  assert.equal(stillQueued[0]?.state, 'queued', 'only the head waiter is reserved');

  const releasedAt = events.findIndex(
    (event) => event.kind === 'released' && event.owner?.runId === 'run-a',
  );
  const promotedAt = events.findIndex(
    (event) => event.kind === 'acquiring' && event.owner?.runId === 'run-b',
  );
  assert.ok(releasedAt >= 0 && releasedAt < promotedAt, 'the release precedes the reservation');

  // What the run engine does with the grant: re-run the owner's preparation.
  // It reuses the reserved lease rather than taking a new one.
  const completed = await acquireOn(registry, SLOT_B, 'recording', 'run-b');
  assert.equal(completed.ok, true);
  if (!completed.ok) return;
  assert.equal(completed.lease.id, queuedB.conflict.queuedLeaseId);
  assert.equal(completed.lease.state, 'acquired');
  assert.equal(completed.lease.wait, undefined, 'a granted lease is no longer waiting');
});

test('the drain skips a waiter whose owner already had terminal cleanup', async (t) => {
  let clock = Date.parse('2026-08-11T00:00:00.000Z');
  const events: RuntimeCapabilityLifecycleEvent[] = [];
  const terminal = new Set<string>();
  const { registry } = await fixture(
    t,
    [claimEntry('recording', { id: 'capture-helper', access: 'exclusive', scope: 'fleet' })],
    {
      now: () => new Date((clock += 1000)),
      onEvent: (event) => events.push(event),
      isTerminalOwner: (ownerRunId) => terminal.has(ownerRunId),
    },
  );
  assert.equal((await acquireOn(registry, SLOT, 'recording', 'run-a')).ok, true);
  const doomed = await acquireOn(registry, SLOT_B, 'recording', 'run-b', { queueOnConflict: true });
  const next = await acquireOn(registry, SLOT_C, 'recording', 'run-c', { queueOnConflict: true });
  assert.equal(doomed.ok, false);
  assert.equal(next.ok, false);
  if (doomed.ok || next.ok) return;
  assert.equal(doomed.conflict.kind, 'scoped-wait');
  assert.equal(next.conflict.kind, 'scoped-wait');
  if (doomed.conflict.kind !== 'scoped-wait' || next.conflict.kind !== 'scoped-wait') return;
  const doomedLeaseId = doomed.conflict.queuedLeaseId;
  const nextLeaseId = next.conflict.queuedLeaseId;

  // run-b reaches a terminal status while it waits, with its queue place still
  // on the record. Handing it the claim would leak the provider: nothing is
  // left to release it.
  terminal.add('run-b');
  await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });

  const droppedLease = (await registry.status({ slotId: SLOT_B })).leases.find(
    (lease) => lease.id === doomedLeaseId,
  );
  assert.equal(droppedLease?.state, 'released');
  const served = (await registry.status({ slotId: SLOT_C })).leases.find(
    (lease) => lease.id === nextLeaseId,
  );
  assert.equal(served?.state, 'acquiring', 'the next live waiter is reserved instead');
  assert.ok(events.some((event) => event.kind === 'released' && event.leaseId === doomedLeaseId));
});

test('releasing a whole slot does not promote a waiter on that same slot', async (t) => {
  let clock = Date.parse('2026-08-11T00:00:00.000Z');
  const { registry } = await fixture(
    t,
    [
      claimEntry('recording', { id: 'capture-helper', access: 'exclusive', scope: 'fleet' }),
      claimEntry('camera', { id: 'capture-helper', access: 'exclusive', scope: 'fleet' }),
    ],
    { now: () => new Date((clock += 1000)) },
  );
  // The holder is elsewhere; the WAITER lives on the slot about to be torn down.
  assert.equal((await acquireOn(registry, SLOT_B, 'recording', 'run-a')).ok, true);
  const queued = await acquireOn(registry, SLOT, 'camera', 'run-b', { queueOnConflict: true });
  assert.equal(queued.ok, false);
  if (queued.ok) return;
  assert.equal(queued.conflict.kind, 'scoped-wait');
  if (queued.conflict.kind !== 'scoped-wait') return;

  // Tearing down the waiter's own slot must release its queue place, never
  // reserve a claim for a run whose slot is being taken apart around it.
  await registry.releaseSlot(SLOT);

  const leases = (await registry.status({ slotId: SLOT })).leases;
  assert.deepEqual(
    leases.map((lease) => lease.state),
    ['released'],
    'a slot teardown releases its own waiter instead of reserving a claim for it',
  );
  assert.equal(leases[0]?.wait, undefined, 'a released lease never stays a waiter');
});

test('a same-slot conflict is refused immediately and never queues', async (t) => {
  const { registry } = await fixture(t, [
    claimEntry('recording', { id: 'capture-helper', access: 'exclusive', scope: 'fleet' }),
    claimEntry('camera', { id: 'capture-helper', access: 'exclusive', scope: 'fleet' }),
  ]);
  assert.equal((await acquireOn(registry, SLOT, 'recording', 'run-a')).ok, true);

  // Another run, same slot: the spec is explicit that same-slot arbitration is
  // unchanged, and there is no second slot for this run to wait on.
  const sameSlot = await acquireOn(registry, SLOT, 'camera', 'run-b', { queueOnConflict: true });
  assert.equal(sameSlot.ok, false);
  if (sameSlot.ok) return;
  assert.equal(sameSlot.conflict.kind, 'lease-conflict');

  // And a run never queues behind ITSELF: run-a holding `recording` needing
  // `camera` would otherwise wait for a lease only run-a could release.
  const itself = await acquireOn(registry, SLOT_B, 'camera', 'run-a', { queueOnConflict: true });
  assert.equal(itself.ok, false);
  if (itself.ok) return;
  assert.equal(itself.conflict.kind, 'lease-conflict');
  assert.equal(
    (await registry.status({ slotId: SLOT_B })).leases.filter((lease) => lease.state === 'queued')
      .length,
    0,
    'no queue place is taken for a self-conflict',
  );
});

test('a keep-warm provider still holds its fleet claim until the sweeper stops it', async (t) => {
  let clock = Date.parse('2026-08-11T00:00:00.000Z');
  const grants: string[] = [];
  const warmRecording = {
    ...claimEntry('recording', { id: 'capture-helper', access: 'exclusive', scope: 'fleet' }),
    keepWarmMs: 600_000,
  };
  const { registry } = await fixture(t, [warmRecording], {
    now: () => new Date((clock += 1000)),
    onClaimGranted: (grant) => grants.push(grant.owner.runId),
  });
  assert.equal((await acquireOn(registry, SLOT, 'recording', 'run-a')).ok, true);
  const queued = await acquireOn(registry, SLOT_B, 'recording', 'run-b', {
    queueOnConflict: true,
  });
  assert.equal(queued.ok, false);

  // Released, but kept warm: the provider is still up, so the claim is NOT free
  // and handing it on would have the sweeper stop a device under its new owner.
  await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });
  assert.equal(
    (await registry.status({ slotId: SLOT_B })).leases[0]?.state,
    'queued',
    'a warm provider still holds its claim',
  );
  assert.deepEqual(grants, []);

  // The sweep is what finally frees it, so the sweep is what drains the queue.
  await registry.stopWarmProviders(SLOT, ['recording']);
  const served = (await registry.status({ slotId: SLOT_B })).leases[0];
  assert.equal(served?.state, 'acquiring');
  assert.deepEqual(grants, ['run-b']);
});

test('a failed provider acquire releases the claim and drains the next waiter', async (t) => {
  let clock = Date.parse('2026-08-11T00:00:00.000Z');
  const grants: string[] = [];
  let failAcquireFor: string | null = null;
  const { registry } = await fixture(
    t,
    [claimEntry('recording', { id: 'capture-helper', access: 'exclusive', scope: 'fleet' })],
    {
      now: () => new Date((clock += 1000)),
      onClaimGranted: (grant) => grants.push(grant.owner.runId),
      runAction: async (slotId, action) =>
        action.kind === 'slot-action' &&
        action.actionId === 'recording.acquire' &&
        slotId === failAcquireFor
          ? { ok: false, detail: 'boot refused' }
          : { ok: true },
    },
  );
  assert.equal((await acquireOn(registry, SLOT, 'recording', 'run-a')).ok, true);
  assert.equal(
    (await acquireOn(registry, SLOT_B, 'recording', 'run-b', { queueOnConflict: true })).ok,
    false,
  );
  assert.equal(
    (await acquireOn(registry, SLOT_C, 'recording', 'run-c', { queueOnConflict: true })).ok,
    false,
  );

  await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });
  assert.deepEqual(grants, ['run-b']);

  // run-b's boot fails. Its rollback frees the claim, and without a drain there
  // the queue would stall forever: no future release can fire for a claim that
  // is already free.
  failAcquireFor = SLOT_B;
  const failed = await acquireOn(registry, SLOT_B, 'recording', 'run-b');
  assert.equal(failed.ok, false);
  assert.equal(
    (await registry.status({ slotId: SLOT_B })).leases[0]?.state,
    'released',
    'the failed reservation is rolled back',
  );
  assert.deepEqual(grants, ['run-b', 'run-c'], 'the rollback drains the next waiter');
  assert.equal((await registry.status({ slotId: SLOT_C })).leases[0]?.state, 'acquiring');
});

test('one run never collects a second queue place for the same capability', async (t) => {
  let clock = Date.parse('2026-08-11T00:00:00.000Z');
  // A provider with TWO exclusive claims: a retry can block on the other one.
  const twoClaims: RuntimeCapabilityCatalogEntry = {
    ...entry('workbench'),
    cost: {
      class: 'low',
      resources: [
        { id: 'capture-helper', access: 'exclusive', kind: 'device', scope: 'fleet' },
        { id: 'usb-hub', access: 'exclusive', kind: 'device', scope: 'fleet' },
      ],
    },
  };
  const { registry } = await fixture(
    t,
    [
      twoClaims,
      claimEntry('recording', { id: 'capture-helper', access: 'exclusive', scope: 'fleet' }),
      claimEntry('android', { id: 'usb-hub', access: 'exclusive', scope: 'fleet' }),
    ],
    { now: () => new Date((clock += 1000)) },
  );
  // Both of the waiter's claims are held, by two different runs.
  assert.equal((await acquireOn(registry, SLOT, 'recording', 'run-a')).ok, true);
  assert.equal((await acquireOn(registry, SLOT_C, 'android', 'run-d')).ok, true);
  const first = await acquireOn(registry, SLOT_B, 'workbench', 'run-b', { queueOnConflict: true });
  assert.equal(first.ok, false);
  if (first.ok) return;
  assert.equal(first.conflict.kind, 'scoped-wait');
  if (first.conflict.kind !== 'scoped-wait') return;
  assert.equal(first.conflict.claimId, 'capture-helper');

  // The first claim frees. The waiter must NOT be reserved — its other claim is
  // still held, and a reservation it could never complete strands the lease.
  await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });
  assert.equal(
    (await registry.status({ slotId: SLOT_B })).leases[0]?.state,
    'queued',
    'a waiter is reserved only when every claim it needs is free',
  );
  const retry = await acquireOn(registry, SLOT_B, 'workbench', 'run-b', { queueOnConflict: true });
  assert.equal(retry.ok, false);
  if (retry.ok) return;
  assert.equal(retry.conflict.kind, 'scoped-wait');
  if (retry.conflict.kind !== 'scoped-wait') return;
  assert.equal(retry.conflict.claimId, 'usb-hub', 'the wait is re-pointed at the live blocker');
  assert.equal(
    retry.conflict.queuedLeaseId,
    first.conflict.queuedLeaseId,
    'the same queue place is re-used, never a second one',
  );

  const queued = (await registry.status({ slotId: SLOT_B })).leases.filter(
    (lease) => lease.state === 'queued',
  );
  assert.equal(queued.length, 1, 'an orphaned second queue place would block the capability');
  assert.equal(
    queued[0]?.wait?.claimId,
    'usb-hub',
    'the surviving place points at what is actually blocking it',
  );
});

test('a claim a warm provider is still running is not free for another slot', async (t) => {
  let clock = Date.parse('2026-08-11T00:00:00.000Z');
  const warmRecording = {
    ...claimEntry('recording', { id: 'capture-helper', access: 'exclusive', scope: 'fleet' }),
    keepWarmMs: 600_000,
  };
  const { registry } = await fixture(
    t,
    [
      warmRecording,
      claimEntry('camera', { id: 'capture-helper', access: 'exclusive', scope: 'fleet' }),
    ],
    { now: () => new Date((clock += 1000)) },
  );
  assert.equal((await acquireOn(registry, SLOT, 'recording', 'run-a')).ok, true);

  // Released, but kept warm: the lease is gone and the PROVIDER is deliberately
  // still up. That is the one state where a device runs under no active lease,
  // and arbitrating on lease state alone handed the same claim to a second slot
  // — which the warm sweeper then stopped out from under it.
  await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });
  const warmLease = (await registry.status({ slotId: SLOT })).leases[0];
  assert.equal(warmLease?.state, 'released');
  assert.ok(warmLease?.keepWarmUntil, 'the provider is being kept warm');

  const elsewhere = await acquireOn(registry, SLOT_C, 'camera', 'run-d');
  assert.equal(elsewhere.ok, false);
  if (elsewhere.ok) return;
  assert.equal(elsewhere.conflict.kind, 'lease-conflict');
  assert.match(elsewhere.conflict.reason, /capture-helper/);

  // Once the sweeper really stops it, the claim is free again.
  await registry.stopWarmProviders(SLOT, ['recording']);
  assert.equal((await acquireOn(registry, SLOT_C, 'camera', 'run-d')).ok, true);
});

test('a warm provider on the SAME slot never starts blocking another capability', async (t) => {
  let clock = Date.parse('2026-08-11T00:00:00.000Z');
  const warmRecording = {
    ...claimEntry('recording', { id: 'capture-helper', access: 'exclusive', scope: 'fleet' }),
    keepWarmMs: 600_000,
  };
  const { registry } = await fixture(
    t,
    [
      warmRecording,
      claimEntry('camera', { id: 'capture-helper', access: 'exclusive', scope: 'fleet' }),
    ],
    { now: () => new Date((clock += 1000)) },
  );
  assert.equal((await acquireOn(registry, SLOT, 'recording', 'run-a')).ok, true);
  await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });
  assert.ok((await registry.status({ slotId: SLOT })).leases[0]?.keepWarmUntil);

  // The spec is explicit that nothing changes at default scope, and a warm
  // provider never blocked a same-slot acquire before scopes existed: the next
  // acquire adopts it or cleans it up. Only ACROSS slots does a warm provider
  // hold its claim, because there the device would be handed to a second slot
  // and then stopped underneath it.
  const sameSlot = await acquireOn(registry, SLOT, 'camera', 'run-b');
  assert.equal(sameSlot.ok, true, 'a same-slot warm lease must not conflict on a shared claim');
});

test('a released queue place frees no claim and cannot promote the next waiter', async (t) => {
  let clock = Date.parse('2026-08-11T00:00:00.000Z');
  const { registry, store } = await fixture(
    t,
    [claimEntry('recording', { id: 'capture-helper', access: 'exclusive', scope: 'fleet' })],
    { now: () => new Date((clock += 1000)) },
  );
  assert.equal((await acquireOn(registry, SLOT, 'recording', 'run-a')).ok, true);
  assert.equal(
    (await acquireOn(registry, SLOT_B, 'recording', 'run-b', { queueOnConflict: true })).ok,
    false,
  );
  assert.equal(
    (await acquireOn(registry, SLOT_C, 'recording', 'run-c', { queueOnConflict: true })).ok,
    false,
  );

  // The holder is a lease taken before scoped claims existed, so it carries no
  // `claims`. That is the case where the re-check cannot see it, and the ONLY
  // thing standing between run-c and a device run-a is still using is the rule
  // that a released queue place freed nothing.
  const snapshot = store.copyForWrite();
  const holder = snapshot.leases.find((lease) => lease.slotId === SLOT);
  assert.ok(holder);
  delete holder.claims;
  await store.replace(snapshot);

  await registry.release({ slotId: SLOT_B, ownerRunId: 'run-b' });
  assert.equal(
    (await registry.status({ slotId: SLOT_C })).leases[0]?.state,
    'queued',
    'run-b giving up its place frees nothing, because a queue place holds nothing',
  );
  assert.equal((await registry.status({ slotId: SLOT })).leases[0]?.state, 'acquired');
});

test('a queued lease with no claims is never handed a reservation', async (t) => {
  let clock = Date.parse('2026-08-11T00:00:00.000Z');
  const { registry, store } = await fixture(
    t,
    [claimEntry('recording', { id: 'capture-helper', access: 'exclusive', scope: 'fleet' })],
    { now: () => new Date((clock += 1000)) },
  );
  assert.equal((await acquireOn(registry, SLOT, 'recording', 'run-a')).ok, true);
  const queued = await acquireOn(registry, SLOT_B, 'recording', 'run-b', { queueOnConflict: true });
  assert.equal(queued.ok, false);

  // A lease written before scoped claims existed carries no `claims`. It cannot
  // be a scoped waiter, and reading its claims as "none, so nothing blocks it"
  // reserved it for a claim it had never asked for.
  const snapshot = store.copyForWrite();
  const waiter = snapshot.leases.find((lease) => lease.state === 'queued');
  assert.ok(waiter);
  delete waiter.claims;
  await store.replace(snapshot);

  await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });
  const after = (await registry.status({ slotId: SLOT_B })).leases;
  assert.equal(after[0]?.state, 'queued', 'a claimless waiter is not reserved');
});

test('a reservation refused by host pressure is kept, not handed back into a dead queue', async (t) => {
  let clock = Date.parse('2026-08-11T00:00:00.000Z');
  const grants: string[] = [];
  const { registry } = await fixture(
    t,
    [claimEntry('recording', { id: 'capture-helper', access: 'exclusive', scope: 'fleet' })],
    {
      now: () => new Date((clock += 1000)),
      onClaimGranted: (grant) => grants.push(grant.owner.runId),
    },
  );
  assert.equal((await acquireOn(registry, SLOT, 'recording', 'run-a')).ok, true);
  const queuedB = await acquireOn(registry, SLOT_B, 'recording', 'run-b', {
    queueOnConflict: true,
  });
  assert.equal(queuedB.ok, false);
  if (queuedB.ok || queuedB.conflict.kind !== 'scoped-wait') return;
  assert.equal(
    (await acquireOn(registry, SLOT_C, 'recording', 'run-c', { queueOnConflict: true })).ok,
    false,
  );

  await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });
  const reservedAt = (await registry.status({ slotId: SLOT_B })).leases[0]?.updatedAt;
  assert.deepEqual(grants, ['run-b']);

  // Host pressure refused the completion. Handing the claim back — flipping the
  // lease to `queued` — would free it with nobody able to pick it up again: a
  // grant only ever comes from the drain, every drain comes from a release, and
  // no release can happen for a claim nobody holds. The head waiter would lose
  // its only completer and take everyone behind it with it.
  assert.equal(
    await registry.settleReservation(queuedB.conflict.queuedLeaseId, {
      retain: true,
      detail: 'host pressure refused the completion',
    }),
    'retained',
  );
  const kept = (await registry.status({ slotId: SLOT_B })).leases[0];
  assert.equal(kept?.state, 'acquiring', 'the claim stays held for the run that earned it');
  assert.equal(kept?.wait?.claimId, 'capture-helper');
  assert.equal(
    kept?.updatedAt,
    reservedAt,
    'and the stale window keeps running from the grant, so pressure that never clears still ends',
  );

  // Nobody behind it is served in the meantime, which is right: the next waiter
  // would be refused by the same pressure.
  assert.equal((await registry.status({ slotId: SLOT_C })).leases[0]?.state, 'queued');
  assert.deepEqual(grants, ['run-b'], 'no second grant is invented while the claim is held');

  // Pressure clears and the owner's own next attempt completes it.
  const completed = await acquireOn(registry, SLOT_B, 'recording', 'run-b');
  assert.equal(completed.ok, true);
  if (!completed.ok) return;
  assert.equal(completed.lease.id, queuedB.conflict.queuedLeaseId);
  assert.equal(completed.lease.state, 'acquired');
});

test('a reservation kept through pressure that never clears is still reclaimed for the next waiter', async (t) => {
  let clock = Date.parse('2026-08-11T00:00:00.000Z');
  const { registry } = await fixture(
    t,
    [claimEntry('recording', { id: 'capture-helper', access: 'exclusive', scope: 'fleet' })],
    { now: () => new Date((clock += 1000)) },
  );
  assert.equal((await acquireOn(registry, SLOT, 'recording', 'run-a')).ok, true);
  const queuedB = await acquireOn(registry, SLOT_B, 'recording', 'run-b', {
    queueOnConflict: true,
  });
  assert.equal(queuedB.ok, false);
  if (queuedB.ok || queuedB.conflict.kind !== 'scoped-wait') return;
  assert.equal(
    (await acquireOn(registry, SLOT_C, 'recording', 'run-c', { queueOnConflict: true })).ok,
    false,
  );
  await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });

  // Most of the window is already spent by the time pressure refuses the
  // completion, which is the realistic shape: the completion had to wait its
  // turn on the lock before it could be refused at all.
  clock += 50_000;
  await registry.settleReservation(queuedB.conflict.queuedLeaseId, {
    retain: true,
    detail: 'host pressure refused the completion',
  });

  // Only 20s more — well inside the bound if retaining had restarted the clock,
  // and past it measured from the grant, which is the one that counts. A run
  // whose completer never comes back cannot hold a fleet claim indefinitely
  // just because the host was busy each time it tried.
  clock += 20_000;
  assert.deepEqual(
    (await registry.reclaimStaleReservations(60_000)).map((lease) => lease.owner.runId),
    ['run-b'],
  );
  assert.equal(
    (await registry.status({ slotId: SLOT_C })).leases[0]?.state,
    'acquiring',
    'the queue is alive again behind it',
  );
});

test('a reservation nothing can complete is rolled back and drained to the next waiter', async (t) => {
  let clock = Date.parse('2026-08-11T00:00:00.000Z');
  const { registry, actions } = await fixture(
    t,
    [claimEntry('recording', { id: 'capture-helper', access: 'exclusive', scope: 'fleet' })],
    { now: () => new Date((clock += 1000)) },
  );
  assert.equal((await acquireOn(registry, SLOT, 'recording', 'run-a')).ok, true);
  const queuedB = await acquireOn(registry, SLOT_B, 'recording', 'run-b', {
    queueOnConflict: true,
  });
  assert.equal(queuedB.ok, false);
  if (queuedB.ok || queuedB.conflict.kind !== 'scoped-wait') return;
  assert.equal(
    (await acquireOn(registry, SLOT_C, 'recording', 'run-c', { queueOnConflict: true })).ok,
    false,
  );
  await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });
  const releasesBefore = actions.filter((action) => action === 'recording.release').length;

  const settled = await registry.settleReservation(queuedB.conflict.queuedLeaseId, {
    retain: false,
    detail: 'the run was archived while its claim was reserved',
  });
  assert.equal(settled, 'released');
  assert.equal(
    actions.filter((action) => action === 'recording.release').length,
    releasesBefore,
    'a reservation has no provider, so nothing is stopped for it',
  );
  assert.equal((await registry.status({ slotId: SLOT_B })).leases[0]?.state, 'released');
  // The whole point: the next waiter is served rather than stranded behind a
  // claim nobody is using.
  assert.equal((await registry.status({ slotId: SLOT_C })).leases[0]?.state, 'acquiring');
});

test('settling a reservation the completion already took over does nothing', async (t) => {
  let clock = Date.parse('2026-08-11T00:00:00.000Z');
  const { registry } = await fixture(
    t,
    [claimEntry('recording', { id: 'capture-helper', access: 'exclusive', scope: 'fleet' })],
    { now: () => new Date((clock += 1000)) },
  );
  assert.equal((await acquireOn(registry, SLOT, 'recording', 'run-a')).ok, true);
  const queuedB = await acquireOn(registry, SLOT_B, 'recording', 'run-b', {
    queueOnConflict: true,
  });
  assert.equal(queuedB.ok, false);
  if (queuedB.ok || queuedB.conflict.kind !== 'scoped-wait') return;
  await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });
  assert.equal((await acquireOn(registry, SLOT_B, 'recording', 'run-b')).ok, true);

  assert.equal(
    await registry.settleReservation(queuedB.conflict.queuedLeaseId, {
      retain: false,
      detail: 'should not fire',
    }),
    'not-reserved',
  );
  assert.equal((await registry.status({ slotId: SLOT_B })).leases[0]?.state, 'acquired');
});

test('a reservation nobody completed is reclaimed once it is stale', async (t) => {
  let clock = Date.parse('2026-08-11T00:00:00.000Z');
  const { registry } = await fixture(
    t,
    [claimEntry('recording', { id: 'capture-helper', access: 'exclusive', scope: 'fleet' })],
    { now: () => new Date((clock += 1000)) },
  );
  assert.equal((await acquireOn(registry, SLOT, 'recording', 'run-a')).ok, true);
  assert.equal(
    (await acquireOn(registry, SLOT_B, 'recording', 'run-b', { queueOnConflict: true })).ok,
    false,
  );
  assert.equal(
    (await acquireOn(registry, SLOT_C, 'recording', 'run-c', { queueOnConflict: true })).ok,
    false,
  );
  await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });
  assert.equal((await registry.status({ slotId: SLOT_B })).leases[0]?.state, 'acquiring');

  // Nothing settled it — the Gateway went down between the grant and the
  // completion, or the completer died. Until the sweep, the claim is held by a
  // lease with no provider and every other slot is locked out.
  assert.deepEqual(await registry.reclaimStaleReservations(60_000), []);
  clock += 120_000;
  const reclaimed = await registry.reclaimStaleReservations(60_000);
  assert.deepEqual(
    reclaimed.map((lease) => lease.owner.runId),
    ['run-b'],
  );
  assert.equal((await registry.status({ slotId: SLOT_B })).leases[0]?.state, 'released');
  assert.equal(
    (await registry.status({ slotId: SLOT_C })).leases[0]?.state,
    'acquiring',
    'the reclaim drains the queue, so the next waiter is served',
  );
});

// The re-target ORDERING itself — that the old device survives a plan whose new
// one is claimed elsewhere — is proven end to end in `posture.test.ts`, which is
// the layer that owns the release. This covers the registry primitive that makes
// it possible: recording a queue place while acquiring and releasing nothing.
test('a queue place can be taken without acquiring or releasing anything', async (t) => {
  let clock = Date.parse('2026-08-11T00:00:00.000Z');
  const { registry } = await fixture(
    t,
    [claimEntry('recording', { id: 'capture-helper', access: 'exclusive', scope: 'fleet' })],
    { now: () => new Date((clock += 1000)) },
  );
  const requirement = {
    capabilityId: 'recording',
    reason: 'prove recording',
    mode: 'state' as const,
  };

  // Uncontended: nothing to wait for, so the caller carries on as before.
  assert.equal(
    await registry.enqueueScopedClaimWaiter({
      slotId: SLOT_B,
      capabilityId: 'recording',
      ownerRunId: 'run-b',
      proofRequirement: requirement,
    }),
    null,
  );

  assert.equal((await acquireOn(registry, SLOT, 'recording', 'run-a')).ok, true);
  const wait = await registry.enqueueScopedClaimWaiter({
    slotId: SLOT_B,
    capabilityId: 'recording',
    ownerRunId: 'run-b',
    proofRequirement: requirement,
  });
  assert.ok(wait);
  assert.equal(wait.claimId, 'capture-helper');
  assert.equal(wait.owner.runId, 'run-a');
  assert.equal(wait.position, 1);
  // A queue place only. No provider action ran and nothing was released, which
  // is the whole point: the caller still holds what it had.
  assert.equal((await registry.status({ slotId: SLOT_B })).leases[0]?.state, 'queued');
  assert.equal((await registry.status({ slotId: SLOT })).leases[0]?.state, 'acquired');

  // A run that already holds the capability holds the claim too, so it is never
  // sent to queue behind itself.
  assert.equal(
    await registry.enqueueScopedClaimWaiter({
      slotId: SLOT,
      capabilityId: 'recording',
      ownerRunId: 'run-a',
      proofRequirement: requirement,
    }),
    null,
  );
});

test('a claim widened to fleet after the fact never gives a holder a second queue place', async (t) => {
  let clock = Date.parse('2026-08-11T00:00:00.000Z');
  // Declared `slot` scope, so two slots legitimately hold it at once.
  const recording = claimEntry('recording', {
    id: 'capture-helper',
    access: 'exclusive',
    scope: 'slot',
  });
  const { registry } = await fixture(t, [recording], { now: () => new Date((clock += 1000)) });
  assert.equal((await acquireOn(registry, SLOT, 'recording', 'run-a')).ok, true);
  assert.equal((await acquireOn(registry, SLOT_B, 'recording', 'run-b')).ok, true);

  // The project widens the claim to `fleet`. Both leases are already live and
  // each keeps the scope it was taken at, so from run-a's side the foreign
  // lease now reaches it — while run-a is still holding the claim itself.
  recording.cost.resources[0]!.scope = 'fleet';

  // Without the exclusion this hands run-a a SECOND lease for the same slot,
  // capability and owner. The completing acquire resolves the owner's lease by
  // that key, so the extra one shadows the real lease and the run can never
  // finish either.
  assert.equal(
    await registry.enqueueScopedClaimWaiter({
      slotId: SLOT,
      capabilityId: 'recording',
      ownerRunId: 'run-a',
      proofRequirement: { capabilityId: 'recording', reason: 'prove recording', mode: 'state' },
    }),
    null,
  );
  const leases = (await registry.status({ slotId: SLOT })).leases.filter(
    (lease) => lease.state !== 'released',
  );
  assert.equal(leases.length, 1, 'a holder never collects a queue place for what it holds');
  assert.equal(leases[0]?.state, 'acquired');
});

test('the waiter lifecycle events run planned, queued, acquiring, acquired in order', async (t) => {
  let clock = Date.parse('2026-08-11T00:00:00.000Z');
  const events: RuntimeCapabilityLifecycleEvent[] = [];
  const { registry } = await fixture(
    t,
    [claimEntry('recording', { id: 'capture-helper', access: 'exclusive', scope: 'fleet' })],
    { now: () => new Date((clock += 1000)), onEvent: (event) => events.push(event) },
  );
  assert.equal((await acquireOn(registry, SLOT, 'recording', 'run-a')).ok, true);
  assert.equal(
    (await acquireOn(registry, SLOT_B, 'recording', 'run-b', { queueOnConflict: true })).ok,
    false,
  );
  await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });
  assert.equal((await acquireOn(registry, SLOT_B, 'recording', 'run-b')).ok, true);

  // The whole life of one waiter, in order: it was planned, it queued, the drain
  // reserved it, and the completion acquired it. Each of those is a client-facing
  // signal, and the sequence is what proves the reservation is a real step rather
  // than an artefact of the acquire that follows it.
  assert.deepEqual(
    events.filter((event) => event.owner?.runId === 'run-b').map((event) => event.kind),
    ['planned', 'queued', 'acquiring', 'planned', 'acquiring', 'acquired'],
  );
});

test('a run that stops waiting gives up its queue place and unblocks its own slot', async (t) => {
  let clock = Date.parse('2026-08-11T00:00:00.000Z');
  const grants: string[] = [];
  const { registry } = await fixture(
    t,
    [
      claimEntry('recording', { id: 'capture-helper', access: 'exclusive', scope: 'fleet' }),
      entry('metro'),
    ],
    {
      now: () => new Date((clock += 1000)),
      onClaimGranted: (grant) => grants.push(grant.owner.runId),
    },
  );
  assert.equal((await acquireOn(registry, SLOT, 'recording', 'run-a')).ok, true);
  assert.equal(
    (await acquireOn(registry, SLOT_B, 'recording', 'run-b', { queueOnConflict: true })).ok,
    false,
  );

  // A queued lease is counted by `blocksAcquisition`, so while it sits there
  // nothing else on that slot can take the capability either.
  const blockedSibling = await acquireOn(registry, SLOT_B, 'recording', 'run-sibling');
  assert.equal(blockedSibling.ok, false);

  const given = await registry.abandonClaimWaits(SLOT_B, 'run-b');
  assert.deepEqual(
    given.map((lease) => lease.capabilityId),
    ['recording'],
  );
  assert.equal(
    (await registry.status({ slotId: SLOT_B })).leases.every((lease) => lease.state === 'released'),
    true,
  );

  // The holder is untouched — a queue place held nothing — and the slot is free
  // for whatever wants the capability next.
  assert.equal((await registry.status({ slotId: SLOT })).leases[0]?.state, 'acquired');
  await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });
  assert.deepEqual(grants, [], 'an abandoned place is never granted');
  assert.equal(
    (await registry.status({ slotId: SLOT_B })).leases.every((lease) => lease.state === 'released'),
    true,
    'the release drains to nobody, because nobody is waiting any more',
  );
});

test('a reservation the waiter walked away from is released, not left holding the claim', async (t) => {
  let clock = Date.parse('2026-08-11T00:00:00.000Z');
  const { registry, actions } = await fixture(
    t,
    [claimEntry('recording', { id: 'capture-helper', access: 'exclusive', scope: 'fleet' })],
    { now: () => new Date((clock += 1000)) },
  );
  assert.equal((await acquireOn(registry, SLOT, 'recording', 'run-a')).ok, true);
  assert.equal(
    (await acquireOn(registry, SLOT_B, 'recording', 'run-b', { queueOnConflict: true })).ok,
    false,
  );
  assert.equal(
    (await acquireOn(registry, SLOT_C, 'recording', 'run-c', { queueOnConflict: true })).ok,
    false,
  );
  await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });
  assert.equal((await registry.status({ slotId: SLOT_B })).leases[0]?.state, 'acquiring');
  const releasesBefore = actions.filter((action) => action === 'recording.release').length;

  // The grant landed while the rerun was already giving up. A reservation holds
  // the claim outright, so leaving it is the same strand with a shorter fuse.
  await registry.abandonClaimWaits(SLOT_B, 'run-b');
  assert.equal(
    actions.filter((action) => action === 'recording.release').length,
    releasesBefore,
    'a reservation has no provider, so nothing is stopped for it',
  );
  assert.equal((await registry.status({ slotId: SLOT_B })).leases[0]?.state, 'released');
  assert.equal(
    (await registry.status({ slotId: SLOT_C })).leases[0]?.state,
    'acquiring',
    'the claim goes straight to the next waiter',
  );
});

test('settling a reservation needs no project catalog, so a broken slot cannot strand it', async (t) => {
  let clock = Date.parse('2026-08-11T00:00:00.000Z');
  const broken = new Set<string>();
  const directory = await mkdtemp(path.join(os.tmpdir(), 'runtime-capability-registry-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let nextLease = 0;
  const capabilities = [
    claimEntry('recording', { id: 'capture-helper', access: 'exclusive', scope: 'fleet' }),
  ];
  const registry = new RuntimeCapabilityRegistry({
    store: new RuntimeCapabilityStore(path.join(directory, 'leases.json')),
    catalogForSlot: async (slotId) => {
      // What `catalogForSlot` really does: read the slot from the pool and the
      // project config from disk. It throws for a slot that has been removed or
      // a config that will not parse.
      if (broken.has(slotId)) throw new Error(`Slot '${slotId}' is not in any pool config`);
      return { slotId, project: 'test-project', capabilities };
    },
    runAction: async () => ({ ok: true }),
    leaseId: () => `lease-${++nextLease}`,
    now: () => new Date((clock += 1000)),
  });

  assert.equal((await acquireOn(registry, SLOT, 'recording', 'run-a')).ok, true);
  const queuedB = await acquireOn(registry, SLOT_B, 'recording', 'run-b', {
    queueOnConflict: true,
  });
  assert.equal(queuedB.ok, false);
  if (queuedB.ok || queuedB.conflict.kind !== 'scoped-wait') return;
  assert.equal(
    (await acquireOn(registry, SLOT_C, 'recording', 'run-c', { queueOnConflict: true })).ok,
    false,
  );
  await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });
  assert.equal((await registry.status({ slotId: SLOT_B })).leases[0]?.state, 'acquiring');

  // The waiter's slot is pulled out of the pool while its claim is reserved.
  // Reading a catalog to give the claim back turned that into a rejection, on a
  // path nothing awaits — and made one broken slot poison the sweep for every
  // other stranded claim too.
  broken.add(SLOT_B);
  assert.equal(
    await registry.settleReservation(queuedB.conflict.queuedLeaseId, {
      retain: false,
      detail: 'the run was archived while its claim was reserved',
    }),
    'released',
  );
  assert.equal(
    (await registry.status({ slotId: SLOT_C })).leases[0]?.state,
    'acquiring',
    'the next waiter is served even though the previous holder slot is unreadable',
  );
});

test('the stale sweep reclaims a reservation whose slot no longer reads', async (t) => {
  let clock = Date.parse('2026-08-11T00:00:00.000Z');
  const broken = new Set<string>();
  const directory = await mkdtemp(path.join(os.tmpdir(), 'runtime-capability-registry-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let nextLease = 0;
  const capabilities = [
    claimEntry('recording', { id: 'capture-helper', access: 'exclusive', scope: 'fleet' }),
  ];
  const registry = new RuntimeCapabilityRegistry({
    store: new RuntimeCapabilityStore(path.join(directory, 'leases.json')),
    catalogForSlot: async (slotId) => {
      if (broken.has(slotId)) throw new Error(`Slot '${slotId}' is not in any pool config`);
      return { slotId, project: 'test-project', capabilities };
    },
    runAction: async () => ({ ok: true }),
    leaseId: () => `lease-${++nextLease}`,
    now: () => new Date((clock += 1000)),
  });

  assert.equal((await acquireOn(registry, SLOT, 'recording', 'run-a')).ok, true);
  assert.equal(
    (await acquireOn(registry, SLOT_B, 'recording', 'run-b', { queueOnConflict: true })).ok,
    false,
  );
  assert.equal(
    (await acquireOn(registry, SLOT_C, 'recording', 'run-c', { queueOnConflict: true })).ok,
    false,
  );
  await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });
  broken.add(SLOT_B);
  clock += 120_000;

  // The backstop has to work in exactly the conditions that defeated the
  // completion: nothing settled the reservation AND its slot is unreadable.
  const reclaimed = await registry.reclaimStaleReservations(60_000);
  assert.deepEqual(
    reclaimed.map((lease) => lease.owner.runId),
    ['run-b'],
  );
  assert.equal((await registry.status({ slotId: SLOT_C })).leases[0]?.state, 'acquiring');
});

test('tearing down a slot that holds a reservation stops no provider and passes the claim on', async (t) => {
  let clock = Date.parse('2026-08-11T00:00:00.000Z');
  const { registry, actions } = await fixture(
    t,
    [claimEntry('recording', { id: 'capture-helper', access: 'exclusive', scope: 'fleet' })],
    { now: () => new Date((clock += 1000)) },
  );
  assert.equal((await acquireOn(registry, SLOT, 'recording', 'run-a')).ok, true);
  assert.equal(
    (await acquireOn(registry, SLOT_B, 'recording', 'run-b', { queueOnConflict: true })).ok,
    false,
  );
  assert.equal(
    (await acquireOn(registry, SLOT_C, 'recording', 'run-c', { queueOnConflict: true })).ok,
    false,
  );
  await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });
  assert.equal((await registry.status({ slotId: SLOT_B })).leases[0]?.state, 'acquiring');
  const releasesBefore = actions.filter((action) => action === 'recording.release').length;

  // The ordinary teardown path, not the reservation-aware one: a slot being
  // taken apart releases whatever it holds. A reservation is `acquiring`, which
  // every other release treats as a lease mid-boot — but no acquire action ever
  // ran for it, so stopping a provider that never started can fail, and a failed
  // cleanup is durable: the claim would be parked on an `error` lease forever.
  await registry.releaseSlot(SLOT_B);
  assert.equal(
    actions.filter((action) => action === 'recording.release').length,
    releasesBefore,
    'nothing is stopped for a provider that never started',
  );
  assert.equal(
    (await registry.status({ slotId: SLOT_C })).leases[0]?.state,
    'acquiring',
    'and the claim reaches the next waiter instead of being stranded',
  );
});

test('a run queued for one capability can still acquire another sharing the claim on its slot', async (t) => {
  let clock = Date.parse('2026-08-11T00:00:00.000Z');
  const { registry } = await fixture(
    t,
    [
      claimEntry('recording', { id: 'capture-helper', access: 'exclusive', scope: 'fleet' }),
      claimEntry('camera', { id: 'capture-helper', access: 'exclusive', scope: 'fleet' }),
    ],
    { now: () => new Date((clock += 1000)) },
  );
  // Another slot holds the claim, so this run's `recording` takes a queue place.
  assert.equal((await acquireOn(registry, SLOT, 'recording', 'run-holder')).ok, true);
  const queued = await acquireOn(registry, SLOT_B, 'recording', 'run-b', {
    queueOnConflict: true,
  });
  assert.equal(queued.ok, false);

  // The same run now reaches `camera`, which shares the claim, on its own slot.
  // A queue place holds nothing — but `blocksAcquisition` counts `queued`, so
  // counting it made this a SAME-SLOT conflict, which never queues: the acquire
  // was refused outright, preparation reported a hard failure rather than a
  // wait, and the rerun died with the first queue place still in the line. It
  // fires on a re-drive pass whenever the second capability is walked first.
  const sibling = await acquireOn(registry, SLOT_B, 'camera', 'run-b', { queueOnConflict: true });
  assert.equal(sibling.ok, false);
  if (sibling.ok) return;
  assert.equal(
    sibling.conflict.kind,
    'scoped-wait',
    'it queues behind the real holder on the other slot, not behind its own queue place',
  );

  // And the same run's reservation does not block its own completion either.
  await registry.release({ slotId: SLOT, ownerRunId: 'run-holder' });
  const reserved = (await registry.status({ slotId: SLOT_B })).leases.find(
    (lease) => lease.state === 'acquiring',
  );
  assert.ok(reserved, 'the drain reserved one of this run leases');
  const completed = await acquireOn(registry, SLOT_B, reserved.capabilityId, 'run-b');
  assert.equal(completed.ok, true, 'a run is never blocked by the claim being handed to it');
});

test('a run giving up two queue places is never granted one of them on the way out', async (t) => {
  let clock = Date.parse('2026-08-11T00:00:00.000Z');
  const grants: string[] = [];
  const { registry, actions } = await fixture(
    t,
    [
      // TWO capabilities sharing ONE claim, which is what makes this reachable:
      // freeing the claim for the first lease puts the same run's second place
      // at the head of that same claim's queue.
      claimEntry('recording', { id: 'capture-helper', access: 'exclusive', scope: 'fleet' }),
      claimEntry('camera', { id: 'capture-helper', access: 'exclusive', scope: 'fleet' }),
    ],
    {
      now: () => new Date((clock += 1000)),
      onClaimGranted: (grant) => grants.push(grant.owner.runId),
    },
  );
  assert.equal((await acquireOn(registry, SLOT, 'recording', 'run-a')).ok, true);
  // run-b queues twice on the same claim, once per capability, and run-c is
  // behind it.
  assert.equal(
    (await acquireOn(registry, SLOT_B, 'recording', 'run-b', { queueOnConflict: true })).ok,
    false,
  );
  assert.equal(
    (await acquireOn(registry, SLOT_B, 'camera', 'run-b', { queueOnConflict: true })).ok,
    false,
  );
  assert.equal(
    (await acquireOn(registry, SLOT_C, 'recording', 'run-c', { queueOnConflict: true })).ok,
    false,
  );

  await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });
  assert.deepEqual(grants, ['run-b'], 'run-b is reserved on its first place');
  grants.length = 0;
  const bootsBefore = actions.filter((action) => action.endsWith('.acquire')).length;

  // run-b walks away from both. Draining between the two releases freed the
  // claim, found run-b ITSELF at the head of that same queue on its second
  // capability, announced a grant, and the completion booted a provider for the
  // rerun that had just given up.
  await registry.abandonClaimWaits(SLOT_B, 'run-b');
  assert.deepEqual(grants, ['run-c'], 'the next foreign waiter is served, never the leaver');
  assert.equal(
    actions.filter((action) => action.endsWith('.acquire')).length,
    bootsBefore,
    'and nothing was booted on the way out',
  );
  assert.equal(
    (await registry.status({ slotId: SLOT_B })).leases.every((lease) => lease.state === 'released'),
    true,
  );
});

test('giving up on one slot never hands the claim to the same run waiting on another', async (t) => {
  let clock = Date.parse('2026-08-11T00:00:00.000Z');
  const grants: Array<{ runId: string; slotId: string }> = [];
  const { registry } = await fixture(
    t,
    [claimEntry('recording', { id: 'capture-helper', access: 'exclusive', scope: 'fleet' })],
    {
      now: () => new Date((clock += 1000)),
      onClaimGranted: (grant) => grants.push({ runId: grant.owner.runId, slotId: grant.slotId }),
    },
  );
  assert.equal((await acquireOn(registry, SLOT, 'recording', 'run-a')).ok, true);
  // The same run holds a place on two slots, and `abandonClaimWaits` is scoped
  // to one of them: releasing there frees the claim, and without the exclusion
  // the drain hands it straight back to the run that just said it had stopped
  // waiting — on the slot the caller could not see.
  assert.equal(
    (await acquireOn(registry, SLOT_B, 'recording', 'run-b', { queueOnConflict: true })).ok,
    false,
  );
  assert.equal(
    (await acquireOn(registry, SLOT_C, 'recording', 'run-b', { queueOnConflict: true })).ok,
    false,
  );
  await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });
  assert.deepEqual(grants, [{ runId: 'run-b', slotId: SLOT_B }]);
  grants.length = 0;

  await registry.abandonClaimWaits(SLOT_B, 'run-b');
  assert.deepEqual(grants, [], 'the leaver is not served on its other slot either');
  assert.equal(
    (await registry.status({ slotId: SLOT_C })).leases[0]?.state,
    'queued',
    'that place is left alone for the caller that owns it to give up in its turn',
  );
});

test('an unenforced host-pressure conflict admits the acquire and rides along as an advisory', async (t) => {
  const { registry, actions } = await fixture(t, [entry('browser')], {
    // What the gate returns with `host_pressure_admission` off, which is the
    // default: a critical snapshot marked as not enforced.
    pressureFor: async () => ({
      kind: 'host-pressure-advisory',
      severity: 'critical',
      reason: 'Load average 118 is above 1.5x 12 cores.',
      machine: 'macwork',
      observedAt: '2026-09-07T10:00:00.000Z',
    }),
  });
  const granted = await acquire(registry, 'browser', 'run-a');
  assert.equal(granted.ok, true, 'the acquire proceeds; nothing was refused');
  assert.ok(actions.length > 0, 'the provider really ran');

  const status = await registry.status({ slotId: SLOT });
  assert.equal(status.leases[0]?.state, 'acquired');
  assert.equal(status.leases[0]?.pressure?.kind, 'host-pressure-advisory');
  // Still reported: an operator reading the slot sees the machine is loaded.
  assert.deepEqual(status.pressure, {
    kind: 'host-pressure-advisory',
    severity: 'critical',
    reason: 'Load average 118 is above 1.5x 12 cores.',
    machine: 'macwork',
    observedAt: '2026-09-07T10:00:00.000Z',
  });

  // ...and stops being reported once the lease it described is gone. A stale
  // reading left on the slot would outlive the acquire it belonged to.
  const released = await registry.release({ slotId: SLOT, ownerRunId: 'run-a', keepWarm: false });
  assert.equal(released.ok, true);
  assert.equal((await registry.status({ slotId: SLOT })).pressure, undefined);
});

test('unavailable warm provider rolls back newly acquired dependencies without releasing the warm provider', async (t) => {
  let unavailable = false;
  const warm = { ...entry('app', 'exclusive', ['metro']), keepWarmMs: 60_000 };
  const { registry, actions, store } = await fixture(t, [entry('metro'), warm], {
    runAction: async (_slot, action) =>
      unavailable && action.kind === 'slot-action' && action.actionId === 'app.health'
        ? { ok: false, unavailable: true, detail: 'node disconnected' }
        : { ok: true },
  });
  assert.equal((await acquire(registry, 'app', 'run-a')).ok, true);
  await registry.release({ slotId: SLOT, ownerRunId: 'run-a' });
  const existing = new Set(store.snapshot().leases.map((lease) => lease.id));
  actions.length = 0;
  unavailable = true;
  const result = await acquire(registry, 'app', 'run-b');
  assert.equal(result.ok, false);
  if (result.ok) throw new Error('Expected unavailable warm provider');
  assert.equal(result.conflict.kind, 'unavailable');
  assert.ok(
    actions.includes('metro.acquire'),
    'The attempted acquire must exercise dependency creation',
  );
  assert.ok(!actions.includes('app.release'), 'Unknown health cannot release the warm provider');
  const created = store.snapshot().leases.filter((lease) => !existing.has(lease.id));
  assert.ok(created.length > 0, 'The fixture must create a dependency lease');
  assert.ok(
    created.every((lease) => lease.state === 'released'),
    'Every new dependency must be released',
  );
  const preserved = store
    .snapshot()
    .leases.find((lease) => existing.has(lease.id) && lease.capabilityId === 'app');
  assert.equal(preserved?.state, 'released');
  assert.ok(preserved?.keepWarmUntil, 'Unavailable health must retain the existing warm deadline');
});

test('provider identities survive shared and warm lease reuse without a new census', async (t) => {
  let captures = 0;
  const frame = { pid: 12345, group: 12345, identity: 'fixture-start' };
  const { registry } = await fixture(t, [{ ...entry('app', 'shared'), keepWarmMs: 60000 }], {
    captureProviderProcesses: async () => {
      captures++;
      return [frame];
    },
  });
  const first = await acquire(registry, 'app', 'first');
  const second = await acquire(registry, 'app', 'second');
  assert.equal(first.ok && second.ok, true);
  if (!first.ok || !second.ok) throw new Error('Fixture acquire failed');
  assert.deepEqual(second.lease.providerProcesses, [frame]);
  for (const ownerRunId of ['first', 'second'])
    await registry.release({ slotId: SLOT, ownerRunId });
  const next = await acquire(registry, 'app', 'next');
  assert.equal(next.ok, true);
  if (next.ok) assert.deepEqual(next.lease.providerProcesses, [frame]);
  assert.equal(captures, 1);
});

for (const warm of [false, true]) {
  test(`provider ownership refusal preserves ${warm ? 'warm' : 'active'} processes before shutdown`, async (t) => {
    const frame = { pid: 12345, group: 12345, identity: 'fixture-start' };
    const actions: string[] = [];
    const { registry } = await fixture(t, [{ ...entry('app'), keepWarmMs: 60000 }], {
      captureProviderProcesses: async () => [frame],
      checkProviderCleanup: async (_slotId, _entry, processes) => {
        assert.deepEqual(processes, [frame]);
        return 'Provider process ownership changed';
      },
      runAction: async (_slotId, action) => {
        if (action.kind === 'slot-action') actions.push(action.actionId);
        return { ok: true };
      },
    });
    assert.equal((await acquire(registry, 'app', 'owner')).ok, true);
    if (warm) await registry.release({ slotId: SLOT, ownerRunId: 'owner', keepWarm: true });
    actions.length = 0;
    if (warm) {
      const result = await registry.stopWarmProviders(SLOT, undefined, 'owner');
      assert.equal(result.failures.length, 1);
    } else {
      const result = await registry.release({ slotId: SLOT, ownerRunId: 'owner', keepWarm: false });
      assert.equal(result.ok, false);
    }
    assert.ok(!actions.includes('app.release'));
  });
}

const RECORDING_PARAMETERS = {
  type: 'object',
  required: ['recording'],
  additionalProperties: false,
  properties: {
    recording: {
      type: 'object',
      required: ['backend', 'target'],
      additionalProperties: false,
      properties: {
        backend: { enum: ['test-recorder'] },
        target: { type: 'object' },
      },
    },
  },
};

function recordingEntry(
  id = 'recording',
  resourceId = 'capture-helper',
  scope: 'machine' | 'fleet' = 'machine',
): RuntimeCapabilityCatalogEntry {
  const base = entry(id);
  return {
    ...base,
    parameters: RECORDING_PARAMETERS,
    cost: {
      class: 'low',
      resources: [{ id: resourceId, access: 'exclusive', scope, binding: 'recording-target' }],
    },
  };
}

function recordingAcquire(
  registry: RuntimeCapabilityRegistry,
  slotId: string,
  ownerRunId: string,
  target: unknown,
  capabilityId = 'recording',
  queueOnConflict = false,
) {
  return registry.acquire({
    slotId,
    capabilityId,
    ownerRunId,
    queueOnConflict,
    parameters: { recording: { backend: 'test-recorder', target } },
    proofRequirement: { capabilityId, reason: 'record target', mode: 'visual' },
  });
}

test('recording claims admit independent targets and conflict on the same machine target', async (t) => {
  const { registry, actions } = await fixture(t, [recordingEntry()], {
    machineFor: () => 'machine-a',
  });
  const target = { kind: 'pid', pid: 101 } as const;
  const held = await recordingAcquire(registry, SLOT, 'recording-a', target);
  assert.equal(held.ok, true);
  if (!held.ok) return;
  assert.deepEqual(held.lease.claims, [
    {
      id: `capture-helper/${recordingTargetClaimKey({ backend: 'test-recorder', target })}`,
      access: 'exclusive',
      scope: 'machine',
    },
  ]);
  assert.equal(
    (await recordingAcquire(registry, SLOT_B, 'recording-b', { kind: 'pid', pid: 102 })).ok,
    true,
  );
  actions.length = 0;
  const sameTarget = await recordingAcquire(registry, SLOT_C, 'recording-c', target);
  assert.equal(sameTarget.ok, false);
  if (!sameTarget.ok) {
    assert.equal(sameTarget.conflict.kind, 'lease-conflict');
    assert.equal('owner' in sameTarget.conflict && sameTarget.conflict.owner?.runId, 'recording-a');
  }
  assert.deepEqual(actions, []);
});

test('recording identities retain their declared resource id and target scope', async (t) => {
  const capabilities = [recordingEntry(), recordingEntry('other-resource', 'other-helper')];
  const { registry } = await fixture(t, capabilities, {
    machineFor: (slot) => (slot === SLOT_C ? 'machine-b' : 'machine-a'),
  });
  const target = { kind: 'window-id', windowId: 'window-1' };
  assert.equal((await recordingAcquire(registry, SLOT, 'run-a', target)).ok, true);
  assert.equal(
    (await recordingAcquire(registry, SLOT_B, 'run-b', target, 'other-resource')).ok,
    true,
  );
  assert.equal((await recordingAcquire(registry, SLOT_C, 'run-c', target)).ok, true);

  const device = recordingEntry('device-recording', 'device-helper', 'fleet');
  const { registry: devices } = await fixture(t, [device], { machineFor: (slot) => slot });
  const serial = { kind: 'android-device', serial: 'device-1' };
  assert.equal((await recordingAcquire(devices, SLOT, 'device-a', serial, device.id)).ok, true);
  const refused = await recordingAcquire(devices, SLOT_B, 'device-b', serial, device.id);
  assert.equal(refused.ok, false);
  assert.equal(
    (
      await recordingAcquire(
        devices,
        SLOT_C,
        'device-c',
        { kind: 'android-device', serial: 'device-2' },
        device.id,
      )
    ).ok,
    true,
  );
});

test('bound claims reject invalid identities and declarations before provider or queue mutation', async (t) => {
  const malformedDeclarations = [
    { ...recordingEntry(), parameters: undefined },
    { ...recordingEntry(), parameters: { type: 'unknown-schema-type' } },
    {
      ...recordingEntry(),
      cost: {
        class: 'low' as const,
        resources: [
          {
            id: 'capture-helper',
            binding: 'recording-target' as const,
            access: 'shared' as const,
            scope: 'machine' as const,
          },
        ],
      },
    },
    recordingEntry('recording', 'capture-helper', 'fleet'),
  ];
  for (const capability of malformedDeclarations) {
    const { registry, actions, store } = await fixture(t, [capability], {
      machineFor: () => 'machine-a',
    });
    assert.equal(
      await registry.enqueueScopedClaimWaiter({
        slotId: SLOT,
        capabilityId: 'recording',
        ownerRunId: 'invalid',
        parameters: { recording: { backend: 'test-recorder', target: { kind: 'pid', pid: 101 } } },
        proofRequirement: { capabilityId: 'recording', reason: 'record', mode: 'visual' },
      }),
      null,
    );
    const refused = await recordingAcquire(registry, SLOT, 'invalid', { kind: 'pid', pid: 101 });
    assert.equal(refused.ok, false);
    if (!refused.ok) assert.equal(refused.conflict.kind, 'invalid-request');
    assert.deepEqual(actions, []);
    assert.deepEqual(store.snapshot().leases, []);
    assert.deepEqual(store.snapshot().proofPlans, {});
  }
  const { registry, actions, store } = await fixture(t, [recordingEntry()], {
    machineFor: () => 'machine-a',
  });
  for (const target of [
    null,
    { kind: 'pid', pid: 0 },
    { kind: 'pid', pid: 101, extra: true },
    { kind: 'cdp-page', host: 'localhost', port: 70000, targetId: 'page' },
    { kind: 'unknown' },
  ]) {
    const params = {
      slotId: SLOT,
      capabilityId: 'recording',
      ownerRunId: 'invalid',
      queueOnConflict: true,
      parameters: { recording: { backend: 'test-recorder', target } },
      proofRequirement: { capabilityId: 'recording', reason: 'record', mode: 'visual' as const },
    };
    assert.equal(await registry.enqueueScopedClaimWaiter(params), null);
    const refused = await registry.acquire(params);
    assert.equal(refused.ok, false);
    if (!refused.ok) assert.equal(refused.conflict.kind, 'invalid-request');
  }
  const withClientKey = await registry.acquire({
    slotId: SLOT,
    capabilityId: 'recording',
    ownerRunId: 'invalid',
    parameters: {
      recording: {
        backend: 'test-recorder',
        target: { kind: 'pid', pid: 101 },
        claimKey: 'foreign',
      },
    },
    proofRequirement: { capabilityId: 'recording', reason: 'record', mode: 'visual' },
  });
  assert.equal(withClientKey.ok, false);
  assert.deepEqual(actions, []);
  assert.deepEqual(store.snapshot().leases, []);
  assert.deepEqual(store.snapshot().proofPlans, {});
});

test('exact preheld recording parameters reuse the lease and changed parameters preserve it', async (t) => {
  const { registry, actions, store } = await fixture(t, [recordingEntry()], {
    machineFor: () => 'machine-a',
  });
  const target = { kind: 'pid', pid: 101 } as const;
  const held = await recordingAcquire(registry, SLOT, 'held-owner', target);
  assert.equal(held.ok, true);
  if (!held.ok) return;
  actions.length = 0;
  const repeated = await recordingAcquire(registry, SLOT, 'held-owner', target);
  assert.equal(repeated.ok, true);
  if (repeated.ok) {
    assert.equal(repeated.idempotent, true);
    assert.equal(repeated.lease.id, held.lease.id);
  }
  const before = structuredClone(store.snapshot());
  const changed = await recordingAcquire(registry, SLOT, 'held-owner', { kind: 'pid', pid: 102 });
  assert.equal(changed.ok, false);
  if (!changed.ok) assert.equal(changed.conflict.kind, 'invalid-request');
  assert.deepEqual(store.snapshot(), before);
  assert.deepEqual(actions, []);
  const foreign = await registry.release({
    slotId: SLOT,
    ownerRunId: 'foreign-owner',
    leaseId: held.lease.id,
  });
  assert.equal(foreign.released.length, 0);
  assert.equal(
    store.snapshot().leases.find((lease) => lease.id === held.lease.id)?.state,
    'acquired',
  );
  assert.deepEqual(actions, []);
});

test('empty preheld recording parameters refuse binding without rewriting the existing lease', async (t) => {
  const capability = entry('recording');
  const { registry, actions, store } = await fixture(t, [capability], {
    machineFor: () => 'machine-a',
  });
  const held = await acquire(registry, capability.id, 'held-owner');
  assert.equal(held.ok, true);
  Object.assign(capability, recordingEntry());
  const before = structuredClone(store.snapshot());
  actions.length = 0;
  const refused = await recordingAcquire(registry, SLOT, 'held-owner', { kind: 'pid', pid: 101 });
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.conflict.kind, 'invalid-request');
  assert.deepEqual(store.snapshot(), before);
  assert.deepEqual(actions, []);
});

test('recording waiters retain frozen target claims through handoff and refuse changed payloads', async (t) => {
  const grants: RuntimeCapabilityClaimGrant[] = [];
  const { registry, actions, store } = await fixture(t, [recordingEntry()], {
    machineFor: () => 'machine-a',
    onClaimGranted: (grant) => {
      grants.push(grant);
    },
  });
  const target = { kind: 'pid', pid: 101 } as const;
  assert.equal((await recordingAcquire(registry, SLOT, 'holder', target)).ok, true);
  const waiting = await recordingAcquire(registry, SLOT_B, 'waiter', target, 'recording', true);
  assert.equal(waiting.ok, false);
  if (waiting.ok || waiting.conflict.kind !== 'scoped-wait') return;
  const claimId = `capture-helper/${recordingTargetClaimKey({ backend: 'test-recorder', target })}`;
  assert.equal(waiting.conflict.claimId, claimId);
  const before = structuredClone(store.snapshot());
  const changed = await recordingAcquire(
    registry,
    SLOT_B,
    'waiter',
    { kind: 'pid', pid: 102 },
    'recording',
    true,
  );
  assert.equal(changed.ok, false);
  if (!changed.ok) assert.equal(changed.conflict.kind, 'invalid-request');
  assert.deepEqual(store.snapshot(), before);
  actions.length = 0;
  await registry.release({ slotId: SLOT, ownerRunId: 'holder' });
  assert.equal(grants.length, 1);
  assert.equal(grants[0].claimId, claimId);
  assert.deepEqual(actions, ['recording.release']);
  const completed = await recordingAcquire(registry, SLOT_B, 'waiter', target, 'recording', true);
  assert.equal(completed.ok, true);
  if (completed.ok) assert.equal(completed.lease.claims?.[0].id, claimId);
});

test('recovery clears a terminal owners deferred device claim before serving the next run', async (t) => {
  let terminal = false;
  const { registry, actions } = await fixture(t, [entry('device')], {
    isTerminalOwner: () => terminal,
  });
  assert.equal((await acquire(registry, 'device', 'archived-pixel')).ok, true);
  await registry.releaseOwnership(SLOT, 'archived-pixel');
  const blocked = await acquire(registry, 'device', 'next-run');
  assert.equal(blocked.ok, false);
  terminal = true;
  actions.length = 0;
  await registry.recover();
  const lease = (await registry.status({ slotId: SLOT })).leases[0];
  assert.equal(lease.state, 'released');
  assert.equal(lease.providerCleanupDeferred, undefined);
  assert.deepEqual(actions, ['device.release']);
  terminal = false;
  assert.equal((await acquire(registry, 'device', 'next-run')).ok, true);
});

test('terminal recovery preserves a live siblings warm provider', async (t) => {
  const terminal = new Set<string>();
  const { registry, actions, store } = await fixture(
    t,
    [{ ...entry('shared', 'shared'), keepWarmMs: 60_000 }],
    { isTerminalOwner: (id) => terminal.has(id) },
  );
  for (const id of ['ending', 'live-sibling'])
    assert.equal((await acquire(registry, 'shared', id)).ok, true);
  await registry.releaseOwnership(SLOT, 'ending');
  // Restart can retain a warm sibling record beside a deferred terminal record.
  const snapshot = store.copyForWrite();
  const sibling = snapshot.leases.find((lease) => lease.owner.runId === 'live-sibling')!;
  sibling.state = 'released';
  sibling.keepWarmUntil = '2026-08-11T00:01:00.000Z';
  await store.replace(snapshot);
  terminal.add('ending');
  actions.length = 0;
  await registry.recover();
  assert.deepEqual(actions, []);
  const leases = (await registry.status({ slotId: SLOT })).leases;
  assert.ok(leases.find((lease) => lease.owner.runId === 'live-sibling')?.keepWarmUntil);
  assert.equal(
    leases.find((lease) => lease.owner.runId === 'ending')?.providerCleanupDeferred,
    undefined,
  );
});

test('terminal recovery keeps a deferred claim when provider identity cannot be verified', async (t) => {
  let terminal = false;
  const { registry, actions } = await fixture(t, [entry('device')], {
    isTerminalOwner: () => terminal,
    checkProviderCleanup: async () => 'Provider process ownership changed',
  });
  assert.equal((await acquire(registry, 'device', 'ending')).ok, true);
  await registry.releaseOwnership(SLOT, 'ending');
  terminal = true;
  actions.length = 0;
  await registry.recover();
  const lease = (await registry.status({ slotId: SLOT })).leases[0];
  assert.equal(lease.state, 'error');
  assert.match(lease.cleanupFailure ?? '', /ownership changed/);
  assert.deepEqual(actions, []);
});

for (const initiallyFails of [false, true]) {
  test(`terminal deferred app/Metro recovery preserves dependency order, parent failure=${initiallyFails}`, async (t) => {
    let terminal = false;
    let failParent = initiallyFails;
    const { registry, actions } = await fixture(
      t,
      [entry('metro'), entry('app', 'exclusive', ['metro'])],
      {
        isTerminalOwner: () => terminal,
        runAction: async (_slot, action) =>
          action.kind === 'slot-action' && action.actionId === 'app.release' && failParent
            ? { ok: false, detail: 'app process ownership cannot be verified' }
            : { ok: true },
      },
    );
    assert.equal((await acquire(registry, 'app', 'archived-owner')).ok, true);
    await registry.releaseOwnership(SLOT, 'archived-owner');
    terminal = true;
    actions.length = 0;
    await registry.recover();
    assert.deepEqual(actions, initiallyFails ? ['app.release'] : ['app.release', 'metro.release']);
    let leases = (await registry.status({ slotId: SLOT })).leases;
    assert.equal(
      leases.find((lease) => lease.capabilityId === 'app')?.state,
      initiallyFails ? 'error' : 'released',
    );
    assert.equal(
      Boolean(leases.find((lease) => lease.capabilityId === 'metro')?.providerCleanupDeferred),
      initiallyFails,
    );
    if (initiallyFails) {
      failParent = false;
      actions.length = 0;
      await registry.recover();
      assert.deepEqual(actions, ['app.release', 'metro.release']);
      leases = (await registry.status({ slotId: SLOT })).leases;
      assert.ok(
        leases.every((lease) => lease.state === 'released' && !lease.providerCleanupDeferred),
      );
    }
  });
}

test('catalog-error recovery preserves a shared provider claimed by a live sibling', async (t) => {
  const capabilities = [entry('shared', 'shared')];
  const terminal = new Set<string>();
  let failCatalog = false;
  const { registry, actions } = await fixture(t, capabilities, {
    isTerminalOwner: (id) => terminal.has(id),
    catalogForSlot: async (slotId) => {
      if (failCatalog) throw new Error('project pack temporarily unavailable');
      return { slotId, project: 'test-project', capabilities };
    },
  });
  for (const owner of ['ending', 'live-sibling'])
    assert.equal((await acquire(registry, 'shared', owner)).ok, true);
  failCatalog = true;
  await registry.recover();
  failCatalog = false;
  terminal.add('ending');
  actions.length = 0;
  await registry.recover();
  assert.deepEqual(actions, [], 'a live error holder still protects the physical provider');
  const leases = (await registry.status({ slotId: SLOT })).leases;
  assert.equal(leases.find((lease) => lease.owner.runId === 'ending')?.state, 'released');
  const live = leases.find((lease) => lease.owner.runId === 'live-sibling');
  assert.equal(live?.state, 'error');
  assert.match(live?.cleanupFailure ?? '', /catalog unavailable/);
});

test('recording invocation refuses a missing or changed run allocation before provider work', async (t) => {
  const provider = entry('recording');
  let allocated = false;
  const { registry, actions } = await fixture(t, [provider], {
    recordingCapability: provider.id,
    recordingOwnerMatches: (runId, slotId, project) =>
      allocated && runId === 'owner' && slotId === SLOT && project === 'test-project',
  });
  const take = () => acquireOn(registry, SLOT, provider.id, 'owner', { invocationId: 'proof' });
  assert.equal((await take()).ok, false);
  assert.deepEqual(actions, []);
  allocated = true;
  assert.equal((await take()).ok, true);
  const before = [...actions];
  allocated = false;
  assert.equal((await take()).ok, false, 'idempotent retry rechecks allocation');
  assert.deepEqual(actions, before);
});
