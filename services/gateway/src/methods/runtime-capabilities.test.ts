import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type {
  Run,
  RuntimeCapabilityCatalogEntry,
  RuntimeCapabilityLease,
} from '@farmslot/protocol';

import '../runtime/mock-pty.test-support.js';

import { buildRunRecord } from '../runs/store.js';
import {
  RuntimeCapabilityRegistry,
  type WarmSweepSummary,
} from '../runtime-capabilities/registry.js';
import { RuntimeCapabilityStore } from '../runtime-capabilities/store.js';

import {
  assertDeviceTargetAvailable,
  completeGrantedClaim,
  type DeviceTargetGuardDeps,
  hasHadTerminalCleanup,
  isLiveCapabilityOwner,
  reservationSettlement,
  runtimeCapabilityRecoveryStartedAt,
  runtimeCapabilityStopWarm,
  stopWarmResultFromSummary,
} from './runtime-capabilities.js';

test('same-run prepare replay supersedes stale terminal posture without reviving settled runs', () => {
  const run = {
    status: 'blocked',
    resourcePosture: { posture: 'terminal', updatedAt: '2026-10-14T00:58:10.275Z' },
    recoveryAttempts: [
      {
        stepName: 'prepare',
        startedAt: '2026-10-14T03:25:47.581Z',
        status: 'failed',
        triggeredBy: 'operator',
      },
    ],
  } as Run;
  assert.equal(hasHadTerminalCleanup(run), false);
  assert.equal(runtimeCapabilityRecoveryStartedAt(run), Date.parse('2026-10-14T03:25:47.581Z'));
  for (const status of ['done', 'failed', 'cancelled', 'paused'] as const) {
    assert.equal(runtimeCapabilityRecoveryStartedAt({ ...run, status }), undefined);
    assert.equal(hasHadTerminalCleanup({ ...run, status }), true);
  }
  assert.equal(hasHadTerminalCleanup({ ...run, recoveryAttempts: [] }), true);
  assert.equal(
    hasHadTerminalCleanup({
      ...run,
      resourcePosture: { ...run.resourcePosture!, updatedAt: '2026-10-14T03:25:48Z' },
    }),
    true,
  );
  assert.equal(
    hasHadTerminalCleanup({
      ...run,
      recoveryAttempts: [{ ...run.recoveryAttempts![0]!, startedAt: 'invalid' }],
    }),
    true,
  );
});

test('a run held for a decision is vouched for as live, a settled or paused one is not', () => {
  // The run a sibling's close must not strip: still active, holding a result
  // decision, its providers stopped by its own operator-wait posture.
  const held = {
    status: 'needs-decision',
    resourcePosture: { posture: 'operator-wait', updatedAt: '2026-11-16T17:16:43.510Z' },
  } as Run;
  assert.equal(isLiveCapabilityOwner(held), true);
  for (const status of ['done', 'failed', 'cancelled', 'paused'] as const) {
    assert.equal(isLiveCapabilityOwner({ ...held, status }), false);
  }
});

test('an unsettled completion-prerequisite failure keeps its retained resources', () => {
  // r1 (Codex): these runs retain their worker and their providers on purpose.
  // Treating every `failed` status as settled let a sibling's close strip them.
  const retained: Run = {
    ...buildRunRecord({ project: 'test-project', ticketOrPr: 'TEST-1', flowType: 'fix-bug' }),
    status: 'failed',
    steps: [
      {
        name: 'complete',
        status: 'failed',
        outputs: {
          gatePrerequisiteRefusal:
            'Artifact mirror refresh failed; cannot build an authoritative publish package',
        },
      },
    ],
  };
  assert.equal(hasHadTerminalCleanup(retained), false);
  assert.equal(isLiveCapabilityOwner(retained), true);
  assert.equal(isLiveCapabilityOwner({ ...retained, status: 'done' } as Run), false);
});

test('a run whose own providers were torn down at terminal is not live', () => {
  const run = {
    status: 'blocked',
    resourcePosture: { posture: 'terminal', updatedAt: '2026-11-16T17:16:43.510Z' },
  } as Run;
  assert.equal(hasHadTerminalCleanup(run), true);
  assert.equal(
    isLiveCapabilityOwner(run),
    false,
    'terminal posture outranks a non-terminal status',
  );
  const replayed = {
    ...run,
    recoveryAttempts: [
      {
        stepName: 'prepare',
        startedAt: '2026-11-16T18:00:00.000Z',
        status: 'started',
        triggeredBy: 'operator',
      },
    ],
  } as Run;
  assert.equal(isLiveCapabilityOwner(replayed), true, 'a durable replay revives the owner');
});

const PARAMS = { slotId: 'slot-a', capabilityId: 'metro' };

function lease(capabilityId: string): RuntimeCapabilityLease {
  return {
    id: `lease-${capabilityId}`,
    slotId: 'slot-a',
    project: 'test-project',
    capabilityId,
    owner: { runId: 'run-a' },
    state: 'released',
    referenceCount: 0,
    parameters: {},
    provenance: {
      project: 'test-project',
      providerId: capabilityId,
      version: '1',
      digest: `digest-${capabilityId}`,
    },
    health: { state: 'unknown' },
    dependencyLeaseIds: [],
    updatedAt: '2026-09-05T00:00:00.000Z',
  };
}

function summary(overrides: Partial<WarmSweepSummary> = {}): WarmSweepSummary {
  return {
    selected: [],
    deferred: [],
    released: [],
    stillHeld: [],
    failures: [],
    effects: [],
    ...overrides,
  };
}

test('a stopped warm provider reports stopped with its declared effects', () => {
  const result = stopWarmResultFromSummary(
    PARAMS,
    summary({ released: [lease('metro')], effects: ['stop metro bundler'] }),
  );
  assert.deepEqual(result, {
    slotId: 'slot-a',
    capabilityId: 'metro',
    ok: true,
    outcome: 'stopped',
    observedState: 'stopped',
    effects: ['stop metro bundler'],
  });
});

test('a deferred warm provider is reported running, with the reason', () => {
  const result = stopWarmResultFromSummary(PARAMS, summary({ deferred: [lease('metro')] }));
  assert.equal(result.ok, false);
  assert.equal(result.outcome, 'deferred');
  assert.equal(result.observedState, 'running');
  assert.match(result.reason ?? '', /still needed by an active or warm dependent/);

  // A provider another lease still owns is also not stoppable here.
  const held = stopWarmResultFromSummary(PARAMS, summary({ stillHeld: [lease('metro')] }));
  assert.equal(held.outcome, 'deferred');
  assert.equal(held.observedState, 'running');
  assert.match(held.reason ?? '', /still held by another lease/);
});

test('a cleanup failure is never reported as stopped', () => {
  const result = stopWarmResultFromSummary(
    PARAMS,
    summary({
      failures: [
        { leaseId: 'lease-metro', capabilityId: 'metro', reason: 'metro shutdown exited 1' },
      ],
    }),
  );
  assert.equal(result.ok, false);
  assert.equal(result.outcome, 'failed');
  assert.notEqual(result.observedState, 'stopped');
  assert.equal(result.observedState, 'unhealthy');
  assert.equal(result.cleanupFailure, 'metro shutdown exited 1');
  assert.deepEqual(result.effects, []);
});

test('a capability that was never warm is a successful no-op', () => {
  const result = stopWarmResultFromSummary(PARAMS, summary(), []);
  assert.equal(result.ok, true);
  assert.equal(result.outcome, 'not-warm');
  assert.equal(result.observedState, 'stopped');
  assert.match(result.reason ?? '', /nothing is keeping 'metro' warm on slot-a/);
});

test('not-warm does not mean stopped when an active lease still holds it', () => {
  const held: RuntimeCapabilityLease = { ...lease('metro'), state: 'acquired' };
  const result = stopWarmResultFromSummary(PARAMS, summary(), [held]);
  assert.equal(result.outcome, 'not-warm');
  assert.equal(
    result.observedState,
    'running',
    'an active lease holds the provider, so it is not stopped',
  );
  assert.match(result.reason ?? '', /held by an active lease/);
});

test('a failure on another capability does not change this verdict', () => {
  const result = stopWarmResultFromSummary(
    PARAMS,
    summary({
      released: [lease('metro')],
      effects: ['stop metro bundler'],
      failures: [{ leaseId: 'lease-other', capabilityId: 'browser', reason: 'browser stuck' }],
    }),
  );
  assert.equal(result.outcome, 'stopped');
  assert.equal(result.cleanupFailure, undefined);
});

test('stopWarm rejects malformed params before touching the registry', async () => {
  await assert.rejects(
    runtimeCapabilityStopWarm({ slotId: '  ', capabilityId: 'metro' }),
    /slotId must be a non-empty string/,
  );
  await assert.rejects(
    runtimeCapabilityStopWarm({ slotId: 'slot-a', capabilityId: '' }),
    /capabilityId must be a non-empty string/,
  );
});

test('a retry after a failed cleanup reports the unresolved failure, not stopped', () => {
  // The sweep only selects `released` leases, so a retry finds nothing warm.
  // The error lease is what records that the provider may still be running.
  const failed: RuntimeCapabilityLease = {
    ...lease('metro'),
    state: 'error',
    cleanupFailure: 'metro shutdown exited 1',
  };
  const result = stopWarmResultFromSummary(PARAMS, summary(), [failed]);
  assert.equal(result.ok, false);
  assert.equal(result.outcome, 'failed');
  assert.notEqual(result.observedState, 'stopped');
  assert.equal(result.observedState, 'unknown');
  assert.equal(result.cleanupFailure, 'metro shutdown exited 1');
  assert.match(result.reason ?? '', /unresolved cleanup/);
});

test('an error lease without a stored failure does not mask a real verdict', () => {
  const stale: RuntimeCapabilityLease = { ...lease('metro'), state: 'error' };
  const result = stopWarmResultFromSummary(PARAMS, summary(), [stale]);
  assert.equal(result.outcome, 'not-warm');
});

// ── ADR-054 item 3: the cross-slot device guard, at the methods level ─────────

function guardLease(
  slotId: string,
  capabilityId: string,
  runId: string,
  parameters: Record<string, unknown> = {},
): RuntimeCapabilityLease {
  return { ...lease(capabilityId), id: `lease-${slotId}`, slotId, owner: { runId }, parameters };
}

function guardDeps(
  slots: Record<string, { machine: string; simulator: string }>,
): DeviceTargetGuardDeps {
  return {
    loadSlotVars: async (slotId) => {
      const slot = slots[slotId];
      if (!slot) throw new Error(`unknown slot ${slotId}`);
      return { machine: slot.machine, resourceVars: { simulator: slot.simulator } };
    },
    catalogForSlot: async () => ({
      capabilities: [
        {
          id: 'ios-simulator',
          cost: { class: 'high', resources: [{ id: 'sim', access: 'exclusive', kind: 'device' }] },
        },
      ] as never,
    }),
  };
}

test('a same-named device on another machine reaches the guard and is skipped', async () => {
  // The pool reuses `fs-1` on macpro and macwork. Before the holder carried its
  // OWN machine, every holder was stamped with the acquirer's, so the machine
  // filter could never fire and an ordinary acquire on one machine was refused
  // because another machine ran a same-named simulator.
  const deps = guardDeps({
    'macpro-ff-1': { machine: 'macpro', simulator: 'fs-1' },
    'macwork-ff-1': { machine: 'macwork', simulator: 'fs-1' },
  });
  const refusal = await assertDeviceTargetAvailable(
    {
      slotId: 'macpro-ff-1',
      capabilityId: 'ios-simulator',
      ownerRunId: 'run-a',
      parameters: {},
      claimsDevice: true,
      activeLeases: [guardLease('macwork-ff-1', 'ios-simulator', 'run-b')],
    },
    deps,
  );
  assert.equal(refusal, null, 'two machines, two physically distinct simulators');
});

test('a same-named device on the SAME machine is still refused, naming that machine', async () => {
  const deps = guardDeps({
    'macwork-ff-4': { machine: 'macwork', simulator: 'fs-1' },
    'macwork-ff-1': { machine: 'macwork', simulator: 'fs-1' },
  });
  const refusal = await assertDeviceTargetAvailable(
    {
      slotId: 'macwork-ff-4',
      capabilityId: 'ios-simulator',
      ownerRunId: 'run-a',
      parameters: {},
      claimsDevice: true,
      activeLeases: [guardLease('macwork-ff-1', 'ios-simulator', 'run-b')],
    },
    deps,
  );
  assert.match(refusal ?? '', /slot 'macwork-ff-1' on macwork/);
  assert.match(refusal ?? '', /run-b/);
});

test('an unreadable foreign slot refuses rather than failing open', async () => {
  const deps = guardDeps({ 'macwork-ff-4': { machine: 'macwork', simulator: 'fs-1' } });
  const refusal = await assertDeviceTargetAvailable(
    {
      slotId: 'macwork-ff-4',
      capabilityId: 'ios-simulator',
      ownerRunId: 'run-a',
      parameters: {},
      claimsDevice: true,
      activeLeases: [guardLease('macwork-ff-9', 'ios-simulator', 'run-b')],
    },
    deps,
  );
  assert.match(refusal ?? '', /cannot verify device target against slot 'macwork-ff-9'/);
});

test('a capability that claims no device and names none is not guarded at all', async () => {
  let reads = 0;
  const refusal = await assertDeviceTargetAvailable(
    {
      slotId: 'macwork-ff-4',
      capabilityId: 'browser-cdp',
      ownerRunId: 'run-a',
      parameters: {},
      claimsDevice: false,
      activeLeases: [],
    },
    {
      loadSlotVars: async () => {
        reads += 1;
        throw new Error('should not be read');
      },
      catalogForSlot: async () => ({ capabilities: [] }),
    },
  );
  assert.equal(refusal, null);
  assert.equal(reads, 0, 'no slot config is read for a capability with nothing to guard');
});

test('an unreadable project config on another machine does not refuse', async () => {
  // That slot cannot conflict, so its catalog is never read. Reading it added a
  // fail-closed surface for a slot that is irrelevant by construction.
  let catalogReads = 0;
  const refusal = await assertDeviceTargetAvailable(
    {
      slotId: 'macwork-ff-4',
      capabilityId: 'ios-simulator',
      ownerRunId: 'run-a',
      parameters: {},
      claimsDevice: true,
      activeLeases: [guardLease('macpro-ff-1', 'ios-simulator', 'run-b')],
    },
    {
      loadSlotVars: async (slotId) =>
        slotId === 'macwork-ff-4'
          ? { machine: 'macwork', resourceVars: { simulator: 'fs-1' } }
          : { machine: 'macpro', resourceVars: { simulator: 'fs-1' } },
      catalogForSlot: async () => {
        catalogReads += 1;
        throw new Error('project.json is mid-write');
      },
    },
  );
  assert.equal(refusal, null);
  assert.equal(catalogReads, 0, "another machine's project config is never read");
});

// F330: a boot or shutdown no longer holds the registry lock, so the device it
// drives must stay fenced from other slots on its machine while it runs.
test(
  'a device control holds its slot device against other slots until it finishes',
  { timeout: 5_000 },
  async (t) => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'device-control-guard-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const device = {
      id: 'device',
      project: 'fixture',
      label: 'device',
      version: '1',
      dependencies: [],
      sharePolicy: 'exclusive',
      actions: {
        acquire: { kind: 'slot-action', actionId: 'device.acquire' },
        health: { kind: 'slot-action', actionId: 'device.health' },
        release: { kind: 'slot-action', actionId: 'device.release' },
      },
      releaseEffects: [],
      provenance: { project: 'fixture', providerId: 'device', version: '1', digest: 'fixture' },
      availability: { state: 'available' },
      parameters: { type: 'object', properties: { simulator: { type: 'string' } } },
      cost: { class: 'low', resources: [{ id: 'simulator', kind: 'device', access: 'exclusive' }] },
    } satisfies RuntimeCapabilityCatalogEntry;
    const simulators: Record<string, string> = {
      'slot-a': 'SIM-A',
      'slot-b': 'SIM-B',
      'slot-c': 'SIM-C',
      'slot-twin': 'SIM-A',
      'slot-d': 'SIM-D',
      'slot-twin-d': 'SIM-D',
    };
    const registry = new RuntimeCapabilityRegistry({
      store: new RuntimeCapabilityStore(path.join(directory, 'leases.json')),
      catalogForSlot: async (slotId) => ({ slotId, project: 'fixture', capabilities: [device] }),
      runAction: async () => ({ ok: true }),
      assertTargetAvailable: (input) =>
        assertDeviceTargetAvailable(input, {
          loadSlotVars: async (slotId) => ({
            machine: 'fixture-host',
            resourceVars: { simulator: simulators[slotId] ?? '' },
          }),
          catalogForSlot: async () => ({ capabilities: [device] }),
        }),
    });
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const booting = registry.withSlotResourceShutdown(
      'slot-a',
      'booting-run',
      'ios-sim',
      true,
      async () => {
        enter();
        await released;
      },
    );
    await entered;
    const acquire = (slotId: string, ownerRunId: string, parameters: Record<string, unknown>) =>
      registry.acquire({
        slotId,
        capabilityId: 'device',
        ownerRunId,
        parameters,
        proofRequirement: { capabilityId: 'device', reason: 'validation', mode: 'state' },
      });
    try {
      const refused = await acquire('slot-b', 'next-run', { simulator: 'SIM-A' });
      assert.equal(refused.ok, false);
      if (!refused.ok)
        assert.match(
          refused.conflict.reason,
          /slot 'slot-a' on fixture-host, which is starting or stopping that device/,
        );
      const twin = await registry.withSlotResourceShutdown(
        'slot-twin',
        'twin-run',
        'ios-sim',
        true,
        async () => 'stopped',
      );
      assert.equal(twin.ok, false, "another slot's control on the same device is refused too");
      if (!twin.ok) assert.match(twin.reason, /slot 'slot-a'/);
      assert.equal((await acquire('slot-c', 'other-run', {})).ok, true, 'a different device');
    } finally {
      release();
    }
    assert.deepEqual(await booting, { ok: true, value: undefined });
    assert.equal((await acquire('slot-b', 'next-run', { simulator: 'SIM-A' })).ok, true);

    // A shutdown that returns past its grace while its hook still runs frees its slot's
    // queue, but keeps the device fenced until that hook settles.
    let settle!: () => void;
    const hook = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const stopped = await registry.withSlotResourceShutdown(
      'slot-d',
      'stopping-run',
      'ios-sim',
      true,
      async (retainDevice) => {
        retainDevice(hook);
        return 'unconfirmed';
      },
    );
    assert.deepEqual(stopped, { ok: true, value: 'unconfirmed' });
    const late = await acquire('slot-twin-d', 'late-run', { simulator: 'SIM-D' });
    assert.equal(late.ok, false, 'the device stays fenced while the hook runs');
    if (!late.ok) assert.match(late.conflict.reason, /slot 'slot-d'/);
    assert.deepEqual(
      await registry.withSlotResourceShutdown(
        'slot-d',
        'next-d',
        'server',
        false,
        async () => 'ok',
      ),
      { ok: true, value: 'ok' },
      "the slot's queue is free",
    );
    await assert.rejects(
      registry.withSlotResourceShutdown('slot-d', 'throwing-run', 'ios-sim', true, async () => {
        throw new Error('hook failed');
      }),
      /hook failed/,
    );
    settle();
    await hook;
    await Promise.resolve();
    assert.equal((await acquire('slot-twin-d', 'late-run', { simulator: 'SIM-D' })).ok, true);
  },
);

// ── MANUAL-000114: what a finished completion owes its reservation ────────────

const GRANT = {
  owner: { runId: 'run-b' },
  slotId: 'slot-b',
  capabilityId: 'recording',
  leaseId: 'lease-queued',
  claimId: 'capture-helper',
};

test('a completion refused by host pressure keeps the claim it was given', () => {
  const settlement = reservationSettlement(GRANT, {
    ok: false,
    reason: 'host is under critical pressure',
    conflict: {
      kind: 'host-pressure',
      capabilityId: 'recording',
      reason: 'host is under critical pressure',
      severity: 'critical',
    },
  });
  // The refusal is about the HOST, not this run: it clears by itself, and the
  // next waiter would be refused for exactly the same reason.
  assert.equal(settlement.retain, true);
  assert.match(settlement.detail, /capture-helper/);
});

test('a completion refused for any other reason gives the claim back', () => {
  for (const conflict of [
    { kind: 'invalid-request' as const, capabilityId: 'recording', reason: 'run archived' },
    { kind: 'unavailable' as const, capabilityId: 'recording', reason: 'provider is gone' },
  ]) {
    const settlement = reservationSettlement(GRANT, {
      ok: false,
      reason: conflict.reason,
      conflict,
    });
    // Nothing is going to complete this, and a claim held with no provider locks
    // every other slot out of the device for good.
    assert.equal(settlement.retain, false, conflict.kind);
    assert.match(settlement.detail, /did not complete/);
  }
});

test('a completion that queued on a DIFFERENT capability is not a silent success', () => {
  const settlement = reservationSettlement(GRANT, {
    ok: false,
    waiting: true,
    reason: "runtime capability 'android-device' is queued behind 'android-device'",
    conflict: {
      kind: 'scoped-wait',
      capabilityId: 'android-device',
      claimId: 'android-device',
      scope: 'fleet',
      owner: { runId: 'run-c' },
      leaseId: 'lease-holder',
      queuedLeaseId: 'lease-other',
      position: 1,
      reason: 'held elsewhere',
    },
  });
  assert.equal(settlement.retain, false);
  assert.match(settlement.detail, /queued on another capability/);
  assert.match(settlement.detail, /capture-helper/);
});

test('a completion that threw settles the reservation rather than leaving it held', () => {
  const settlement = reservationSettlement(GRANT, new Error('the catalog read blew up'));
  assert.equal(settlement.retain, false);
  assert.match(settlement.detail, /threw: the catalog read blew up/);
});

test('a completion that reported success still names a reservation it left behind', () => {
  const settlement = reservationSettlement(GRANT, { ok: true });
  assert.equal(settlement.retain, false);
  assert.match(settlement.detail, /never completed/);
});

test('a completion whose settle throws never rejects, and says what is left holding the claim', async () => {
  const warned: string[] = [];
  const error = console.error;
  console.error = (...parts: unknown[]) => void warned.push(parts.join(' '));
  try {
    // The grant hook fires this WITHOUT awaiting it, and the Gateway installs no
    // `unhandledRejection` handler: a rejection here exits the process, taking
    // every run with it. Settling can still fail on a write, so it must be
    // reported rather than thrown.
    await completeGrantedClaim(GRANT, {
      prepare: async () => ({ ok: false, reason: 'the run was archived' }),
      settle: async () => {
        throw new Error('the capability store is unwritable');
      },
    });
  } finally {
    console.error = error;
  }
  const message = warned.join('\n');
  // Enough to find the lease by hand, and the honest state it is in.
  assert.match(message, /lease-queued/);
  assert.match(message, /capture-helper/);
  assert.match(message, /run-b/);
  assert.match(message, /slot-b/);
  assert.match(message, /still 'acquiring'/);
  assert.match(message, /stale-reservation sweep/);
  assert.match(message, /the capability store is unwritable/);
});

test('a completion whose preparation throws still settles the reservation', async () => {
  const settled: Array<{ leaseId: string; retain: boolean }> = [];
  const warn = console.warn;
  console.warn = () => {};
  try {
    await completeGrantedClaim(GRANT, {
      prepare: async () => {
        throw new Error('the project catalog will not parse');
      },
      settle: async (leaseId, settlement) => {
        settled.push({ leaseId, retain: settlement.retain });
        return 'released';
      },
    });
  } finally {
    console.warn = warn;
  }
  assert.deepEqual(settled, [{ leaseId: 'lease-queued', retain: false }]);
});

test('recording grants stay with their command instead of preparing the run posture', async () => {
  // completeGrantedClaim catches prepare and settle errors, so record calls instead of throwing.
  const calls: string[] = [];
  await completeGrantedClaim(
    { ...GRANT, purpose: 'recording' },
    {
      prepare: async () => {
        calls.push('prepare');
        throw new Error('recording grant prepared the run resource plan');
      },
      settle: async () => {
        calls.push('settle');
        return 'released';
      },
    },
  );
  assert.deepEqual(calls, [], 'the recording reservation belongs to its waiting command');
});
