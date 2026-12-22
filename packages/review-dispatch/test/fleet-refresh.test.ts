import assert from 'node:assert/strict';
import test from 'node:test';

import {
  Events,
  type FleetRefreshSlotsCancelResult,
  type FleetRefreshSlotsResult,
  type FleetStatusResult,
  Methods,
  SLOT_WORKSPACE_MAX_AGE_MS,
  slotRecoveryEligibility,
  type SlotRefreshResult,
  type SlotStatus,
  type SlotWorkspace,
  slotWorkspaceIdentity,
} from '@farmslot/protocol';

import {
  fleetBehindDefault,
  fleetBehindDefaultIfBehind,
  fleetSlotBranch,
  fleetSlotParkedWork,
} from '../src/fleet-refresh.js';
import {
  type FleetRefreshClient,
  FleetRefreshViewModel,
  fleetWorkspaceRow,
} from '../src/fleet-refresh-view-model.js';

const workspace: SlotWorkspace = {
  epoch: 2,
  currentRunId: null,
  cleanupRunId: null,
  handoffRunId: null,
  branch: 'feature',
  headSha: 'a'.repeat(40),
  dirtyFingerprint: 'b'.repeat(64),
  recoveryId: null,
  observedAt: new Date().toISOString(),
  localDefaultSha: 'c'.repeat(40),
  defaultFetchedAt: null,
  remoteDefaultSha: 'c'.repeat(40),
  remoteObservedAt: new Date().toISOString(),
  behind: 3,
  remoteAdvanced: false,
  publication: 'pushed',
  dirtyCount: 0,
  unpublishedCount: 0,
};
function slot(
  id: string,
  work: Partial<SlotWorkspace> = {},
  fields: Partial<SlotStatus> = {},
): SlotStatus {
  return {
    slot: id,
    machine: 'node-a',
    platform: 'web',
    project: 'example',
    health: { ssh: 'OK', device: '-', devserver: '-', cdp: '-', fixtures: 'OK' },
    branch: 'feature',
    agent: 'idle',
    enabled: true,
    dispatchable: true,
    lifecycle: 'ready',
    phase: null,
    warm: false,
    taskId: null,
    taskFile: null,
    dispatchedAt: null,
    completedAt: null,
    runner: null,
    model: null,
    deviceName: null,
    taskPhase: null,
    taskStepProgress: null,
    workspace: { ...workspace, ...work },
    ...fields,
  };
}
function setup(slots: SlotStatus[]) {
  const calls: Array<{ method: string; params: unknown }> = [];
  let context = 'farm-a';
  let failRead = false;
  let nextReadBarrier: Promise<void> | undefined;
  const events = new Map<string, (payload: unknown) => void>();
  const client: FleetRefreshClient = {
    contextKey: () => context,
    readFleet: () => client.request<FleetStatusResult>(Methods.FLEET_STATUS, {}),
    request: async <T>(method: string, params: unknown): Promise<T> => {
      calls.push({ method, params });
      if (method === Methods.FLEET_STATUS && nextReadBarrier) {
        const barrier = nextReadBarrier;
        nextReadBarrier = undefined;
        await barrier;
      }
      if (method === Methods.FLEET_STATUS && failRead) {
        failRead = false;
        throw new Error('Read failed');
      }
      // The gateway parks an ownerless checkout's unpushed commits before it resets.
      const target =
        method === Methods.SLOT_REFRESH &&
        typeof params === 'object' &&
        params !== null &&
        'slotId' in params
          ? slots.find((candidate) => candidate.slot === params.slotId)?.workspace
          : undefined;
      if (method === Methods.SLOT_REFRESH) {
        for (let index = 0; index < slots.length; index++) {
          const current = slots[index];
          slots[index] = {
            ...current,
            branch: 'main',
            workspace: { ...workspace, branch: 'main', publication: 'baseline', behind: 0 },
          };
        }
      }

      const requestId =
        typeof params === 'object' &&
        params !== null &&
        'requestId' in params &&
        typeof params.requestId === 'string'
          ? params.requestId
          : 'proof';
      let result:
        | FleetStatusResult
        | SlotRefreshResult
        | FleetRefreshSlotsResult
        | FleetRefreshSlotsCancelResult;
      if (method === Methods.FLEET_STATUS) {
        result = {
          fleet: {
            checkedAt: new Date().toISOString(),
            slots,
            summary: {
              total: slots.length,
              ready: slots.filter((slot) => slot.lifecycle === 'ready').length,
              busy: slots.filter((slot) => slot.lifecycle === 'busy').length,
              held: slots.filter((slot) => slot.lifecycle === 'held').length,
              manual: 0,
              disabled: 0,
              blocked: 0,
              warmCount: 0,
            },
          },
        };
      } else if (method === Methods.SLOT_REFRESH) {
        result = {
          requestId,
          refreshed: true,
          branch: 'main',
          advanced: true,
          ...(target?.publication === 'unpushed'
            ? {
                parked: [
                  {
                    ref: `refs/farmslot/parked/manual-node-a-1/${target.headSha}`,
                    branch: target.branch,
                    commits: target.unpublishedCount,
                  },
                ],
              }
            : {}),
        };
      } else if (method === Methods.FLEET_REFRESH_SLOTS) {
        result = { requestId, scheduled: 1, perSlotRequestIds: { shown: 'server-owned-row-id' } };
      } else if (method === Methods.FLEET_REFRESH_SLOTS_CANCEL) {
        result = { cancelled: true };
      } else throw new Error(`Unexpected method ${method}`);
      return result as T;
    },
    subscribe: (event, callback) => {
      events.set(event, callback);
      return () => events.delete(event);
    },
  };
  return {
    model: new FleetRefreshViewModel(client, () => `proof-${calls.length}`),
    calls,
    setContext: (value: string) => {
      context = value;
    },
    failNextRead: () => {
      failRead = true;
    },
    holdNextRead: () => {
      let release!: () => void;
      nextReadBarrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      return release;
    },
    setSlots: (values: SlotStatus[]) => slots.splice(0, slots.length, ...values),
    emit: (event: string, payload: unknown) => events.get(event)?.(payload),
  };
}

test('an open recovery view receives completed background observations without reopening', async () => {
  const { model, setSlots, emit, calls } = setup([slot('shown', {}, { workspace: undefined })]);
  await model.load(['shown']);
  assert.equal(model.bulkCount, 0);
  setSlots([slot('shown')]);
  emit(Events.FLEET_UPDATED, {});
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(model.bulkCount, 1);
  assert.equal(calls.length, 2);
  assert(calls.every((call) => call.method === Methods.FLEET_STATUS));
  model.dispose();
});

test('closing a recovery view stops observation reads until reopened', async () => {
  const { model, emit, calls } = setup([slot('shown')]);
  await model.load(['shown']);
  model.close();
  emit(Events.FLEET_UPDATED, {});
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 1);
  assert.equal(model.canRelease, false);
  await model.load(['shown']);
  emit(Events.FLEET_UPDATED, {});
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 3);
  model.dispose();
});

test('closing during the initial read cannot authorize a later hidden release', async () => {
  const { model, holdNextRead, calls } = setup([slot('shown')]);
  const release = holdNextRead();
  const loading = model.load(['shown']);
  model.close();
  release();
  await loading;
  await model.release('shown');
  assert.equal(model.canRelease, false);
  assert.equal(calls.length, 1);
  model.dispose();
});

test('an observation received during initial loading is read after that reply settles', async () => {
  const { model, holdNextRead, emit, calls } = setup([slot('shown')]);
  const release = holdNextRead();
  const loading = model.load(['shown']);
  emit(Events.FLEET_UPDATED, {});
  assert.equal(calls.length, 1);
  release();
  await loading;
  assert.equal(calls.length, 2, 'The pending initial read must not lose the observation');
  assert.equal(model.bulkCount, 1);
  model.dispose();
});

test('a burst of background updates coalesces reads and cannot outlive the farm connection', async () => {
  const { model, setSlots, emit, calls, holdNextRead, setContext } = setup([
    slot('shown', {}, { workspace: undefined }),
  ]);
  await model.load(['shown']);
  const release = holdNextRead();
  emit(Events.FLEET_UPDATED, {});
  await new Promise<void>((resolve) => setImmediate(resolve));
  emit(Events.FLEET_UPDATED, {});
  emit(Events.FLEET_UPDATED, {});
  assert.equal(calls.length, 2, 'Only one observation read may be pending');
  setSlots([slot('shown')]);
  setContext('farm-b');
  release();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(model.rows.length, 0);
  assert.equal(model.canRelease, false);
  model.dispose();
  emit(Events.FLEET_UPDATED, {});
  assert.equal(calls.length, 2);
});

test('an observation read from an earlier selection cannot replace a newer selection', async () => {
  const { model, emit, holdNextRead, setSlots } = setup([slot('shown')]);
  await model.load(['shown']);
  const release = holdNextRead();
  emit(Events.FLEET_UPDATED, {});
  await new Promise<void>((resolve) => setImmediate(resolve));
  setSlots([slot('other')]);
  await model.load(['other']);
  release();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(
    model.rows.map((row) => row.slotId),
    ['other'],
  );
  assert.equal(model.canRelease, true);
  model.dispose();
});

test('a 37-second fleet inspection retains eligible rows without retimestamping their evidence', async (t) => {
  const observed = Date.parse('2026-10-27T00:00:00.000Z');
  let now = observed;
  t.mock.method(Date, 'now', () => now);
  const saved = [slot('slow', { observedAt: new Date(observed).toISOString() })];
  const { model, holdNextRead } = setup(saved);
  const releaseRead = holdNextRead();
  const loading = model.load(['slow'], saved);
  assert.equal(model.bulkCount, 1);
  assert.equal(model.canRelease, false);
  now += 37_600;
  releaseRead();
  await loading;
  assert.equal(model.bulkCount, 1, 'the response must not expire before it arrives');
  assert.equal(model.canRelease, true);
  assert.equal(model.rows[0].slot.workspace?.observedAt, new Date(observed).toISOString());
  now = observed + 83_000;
  assert.equal(slotRecoveryEligibility(model.rows[0].slot).bulkAllowed, true);
  now = observed + SLOT_WORKSPACE_MAX_AGE_MS + 1;
  assert.equal(slotRecoveryEligibility(model.rows[0].slot).reason, 'unknown');
  assert.equal(slotRecoveryEligibility(model.rows[0].slot).bulkAllowed, false);
  model.dispose();
});

test('slow-inspection grace keeps owner guards while local work uses parking', () => {
  const observed = Date.parse('2026-10-27T00:00:00.000Z');
  const check = (work: Partial<SlotWorkspace>, fields: Partial<SlotStatus> = {}) =>
    slotRecoveryEligibility(
      slot('protected', { ...work, observedAt: new Date(observed).toISOString() }, fields),
      observed + 37_600,
    );
  assert.equal(check({ protectedReason: 'publication gate' }).allowed, false);
  assert.equal(check({}, { agent: 'working', lifecycle: 'busy' }).allowed, false);
  assert.equal(check({ dirtyCount: 1 }).bulkAllowed, true);
  // All readable local work is parked before reset.
  assert.equal(check({ publication: 'unpushed', unpublishedCount: 1 }).bulkAllowed, true);
  assert.equal(
    check({ publication: 'unpushed', unpublishedCount: 1, dirtyCount: 1 }).bulkAllowed,
    true,
  );
  const owned = check(
    { publication: 'unpushed', unpublishedCount: 1, currentRunId: 'run-1', terminalOwner: true },
    { lifecycle: 'held', currentRunId: 'run-1' },
  );
  assert.equal(owned.allowed, true);
  assert.equal(owned.confirmationRequired, false);
  assert.equal(owned.bulkAllowed, false);
  assert.equal(check({ publication: 'unknown' }).allowed, true);
  assert.equal(check({ cleanupRunId: 'cleanup' }).allowed, false);
});

test('cached recovery rows appear before inspection, scoped and without release authority', async () => {
  const saved = [slot('shown'), slot('hidden')];
  const { model, calls, holdNextRead } = setup(saved);
  const releaseRead = holdNextRead();
  const loading = model.load(['shown'], saved);
  assert.deepEqual(
    model.rows.map((row) => row.slotId),
    ['shown'],
  );
  assert.equal(model.bulkCount, 1);
  assert.equal(model.inspecting, true);
  assert.equal(model.canRelease, false);
  await model.release('shown');
  await model.releaseIdle();
  assert.deepEqual(
    calls.map((call) => call.method),
    [Methods.FLEET_STATUS],
  );
  assert.equal(model.rows.length, 1);
  releaseRead();
  await loading;
  assert.equal(model.inspecting, false);
  assert.equal(model.canRelease, true);
  model.dispose();
});

test('release review replaces shown eligibility with the current inspection before any command', async () => {
  const shown = [slot('shown')];
  const current = [...shown];
  const { model, calls, holdNextRead } = setup(current);
  const reply = holdNextRead();
  const loading = model.load(['shown'], shown);
  assert.equal(model.bulkCount, 1);
  await model.releaseIdle();
  current[0] = {
    ...current[0],
    lifecycle: 'busy',
    agent: 'working',
    currentRunId: 'new-worker',
  };
  reply();
  await loading;
  assert.equal(model.bulkCount, 0);
  assert.equal(model.rows[0].eligibility.allowed, false);
  await model.release('shown');
  await model.releaseIdle();
  assert.deepEqual(
    calls.map((call) => call.method),
    [Methods.FLEET_STATUS],
  );
  model.dispose();
});

test('a failed background inspection keeps saved rows and the original error until explicit retry', async () => {
  const saved = [slot('shown')];
  const { model, calls, failNextRead } = setup(saved);
  failNextRead();
  await model.load(['shown'], saved);
  await model.releaseIdle();
  assert.equal(model.rows.length, 1);
  assert.equal(model.error, 'Read failed');
  assert.equal(model.canRelease, false);
  assert.equal(calls.length, 1);
  await model.load(['shown']);
  assert.equal(model.canRelease, true);
  assert.equal(model.error, '');
  model.dispose();
});

test('changing farms while inspection is held clears the old cached rows on acknowledgement', async () => {
  const saved = [slot('shown')];
  const { model, calls, setContext, holdNextRead } = setup(saved);
  const releaseRead = holdNextRead();
  const loading = model.load(['shown'], saved);
  setContext('farm-b');
  releaseRead();
  await loading;
  assert.equal(model.rows.length, 0);
  assert.equal(model.canRelease, false);
  await model.releaseIdle();
  assert.equal(calls.length, 1);
  model.dispose();
});

test('late inspection cannot overwrite a newer scoped inspection', async () => {
  const saved = [slot('first'), slot('second')];
  const { model, holdNextRead } = setup(saved);
  const releaseRead = holdNextRead();
  const first = model.load(['first'], saved);
  await model.load(['second'], saved);
  releaseRead();
  await first;
  assert.deepEqual(
    model.rows.map((row) => row.slotId),
    ['second'],
  );
  assert.equal(model.canRelease, true);
  model.dispose();
});

test('bulk freezes visible membership, excludes holds and parks all readable local work', async () => {
  const { model, calls } = setup([
    slot('shown'),
    slot('hidden'),
    slot('dirty', { dirtyCount: 1 }),
    slot('local', { publication: 'unpushed', unpublishedCount: 2 }),
    slot('unknown', { publication: 'unknown' }),
    slot('held', {}, { lifecycle: 'held' }),
  ]);
  await model.load(['shown', 'dirty', 'local', 'unknown', 'held']);
  assert.equal(model.bulkCount, 4);
  assert.match(
    model.rows.find((row) => row.slotId === 'local')?.warning ?? '',
    /2 unpushed commits on feature will be parked/,
  );
  await model.releaseIdle();
  const request = calls.find((call) => call.method === Methods.FLEET_REFRESH_SLOTS);
  const expectedWorkspace = {
    epoch: 2,
    currentRunId: null,
    cleanupRunId: null,
    handoffRunId: null,
    branch: 'feature',
    headSha: 'a'.repeat(40),
    dirtyFingerprint: 'b'.repeat(64),
    recoveryId: null,
  };
  assert.deepEqual(request?.params, {
    requestId: 'proof-1',
    slots: ['shown', 'dirty', 'local', 'unknown'].map((slotId) => ({
      slotId,
      mode: 'safe',
      release: true,
      expectedWorkspace,
    })),
  });
  model.dispose();
});

test('bulk completion refreshes metadata and later identities without expanding scope or losing outcomes', async () => {
  const { model, calls, emit, setSlots } = setup([slot('shown'), slot('hidden')]);
  await model.load(['shown']);
  await model.releaseIdle();
  emit(Events.SCRIPT_OUTPUT, { requestId: 'server-owned-row-id', data: 'verified\n' });
  emit(Events.FLEET_REFRESH_SLOT_UPDATE, {
    requestId: 'proof-1',
    slotId: 'shown',
    status: 'refreshed',
  });
  setSlots([
    slot(
      'shown',
      { branch: 'main', headSha: 'd'.repeat(40), publication: 'baseline', behind: 0 },
      { branch: 'main' },
    ),
    slot('hidden'),
  ]);
  emit(Events.FLEET_REFRESH_SUMMARY, {
    requestId: 'proof-1',
    refreshed: 1,
    skipped: 0,
    failed: 0,
    cancelled: 0,
    durationMs: 1,
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(model.phase, 'done');
  assert.equal(model.rows.length, 1);
  assert.equal(model.rows[0].branch, 'main');
  assert.equal(model.rows[0].publication, 'baseline');
  assert.equal(model.rows[0].behind, '0 behind main');
  assert.equal(model.rows[0].status, 'refreshed');
  assert.deepEqual(model.rows[0].log, ['verified']);
  await model.releaseIdle();
  const request = calls.filter((call) => call.method === Methods.FLEET_REFRESH_SLOTS).at(-1);
  assert.deepEqual(request?.params, {
    requestId: 'proof-3',
    slots: [
      {
        slotId: 'shown',
        mode: 'safe',
        release: true,
        expectedWorkspace: slotWorkspaceIdentity({
          ...workspace,
          branch: 'main',
          headSha: 'd'.repeat(40),
        }),
      },
    ],
  });
  model.dispose();
});

test('a failed bulk completion read preserves outcomes but removes stale release authority', async () => {
  const { model, emit, failNextRead } = setup([slot('shown')]);
  await model.load(['shown']);
  await model.releaseIdle();
  emit(Events.FLEET_REFRESH_SLOT_UPDATE, {
    requestId: 'proof-1',
    slotId: 'shown',
    status: 'refreshed',
  });
  failNextRead();
  emit(Events.FLEET_REFRESH_SUMMARY, {
    requestId: 'proof-1',
    refreshed: 1,
    skipped: 0,
    failed: 0,
    cancelled: 0,
    durationMs: 1,
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(model.phase, 'error');
  assert.equal(model.rows[0].status, 'refreshed');
  assert.equal(model.rows[0].eligibility.reason, 'unknown');
  assert.equal(model.bulkCount, 0);
  assert.match(model.error, /Read failed/);
  model.dispose();
});

test('behind counts name the actual project default branch', () => {
  assert.equal(
    fleetWorkspaceRow(slot('release', { defaultBranch: 'develop' })).behind,
    '3 behind develop',
  );
});

test('dirty release parks automatically and sends the exact observed content identity', async () => {
  const { model, calls } = setup([
    slot('dirty', { dirtyCount: 2, publication: 'unpushed', unpublishedCount: 1 }),
  ]);
  await model.load(['dirty']);
  await model.release('dirty');
  assert.equal(model.confirmation, null);
  const request = calls.find((call) => call.method === Methods.SLOT_REFRESH);
  assert.ok(request);
  assert.equal(typeof request.params, 'object');
  assert.deepEqual(request.params, {
    slotId: 'dirty',
    mode: 'safe',
    release: true,
    expectedWorkspace: {
      epoch: 2,
      currentRunId: null,
      cleanupRunId: null,
      handoffRunId: null,
      branch: 'feature',
      headSha: 'a'.repeat(40),
      dirtyFingerprint: 'b'.repeat(64),
      recoveryId: null,
    },
    requestId: 'proof-1',
  });
  model.dispose();
});

test('protected owner and unknown publication cannot authorize discard', () => {
  assert.equal(
    slotRecoveryEligibility(slot('gate', { protectedReason: 'publication gate' })).allowed,
    false,
  );
  assert.equal(
    slotRecoveryEligibility(slot('handoff', { handoffRunId: 'incoming' })).allowed,
    false,
  );
  assert.equal(
    slotRecoveryEligibility(slot('local', { publication: 'unknown', dirtyCount: 1 }))
      .confirmationRequired,
    false,
  );
  const row = fleetWorkspaceRow(slot('stale', { behind: 0, remoteAdvanced: true }));
  assert.match(row.behind, /remote advanced/);
  assert.equal(fleetWorkspaceRow(slot('unknown', { behind: null })).behind, 'Behind main unknown');
});

test('a release refreshes the shared labels from the gateway after verification', async () => {
  const { model } = setup([slot('published')]);
  await model.load(['published']);
  await model.release('published');
  assert.equal(model.rows[0]?.branch, 'main');
  assert.equal(model.rows[0]?.publication, 'baseline');
  assert.equal(model.rows[0]?.behind, '0 behind main');
  assert.equal(model.rows[0]?.status, 'refreshed');
  model.dispose();
});

test('a single ownerless release parks its unpushed commits without a discard confirmation', async () => {
  const { model, calls } = setup([slot('local', { publication: 'unpushed', unpublishedCount: 2 })]);
  await model.load(['local']);
  await model.release('local');
  assert.equal(model.confirmation, null);
  const sent = calls.find((call) => call.method === Methods.SLOT_REFRESH)?.params;
  assert.ok(sent && typeof sent === 'object' && 'mode' in sent);
  assert.equal(sent.mode, 'safe');
  assert.equal(model.rows[0]?.status, 'refreshed');
  assert.equal(
    model.rows[0]?.detail,
    `Parked 2 unpushed commits of feature at refs/farmslot/parked/manual-node-a-1/${'a'.repeat(40)}`,
  );
  model.dispose();
});

test('expired evidence only permits release after a fresh inspection succeeds', async () => {
  const slots = [slot('expired', { observedAt: '2000-01-01T00:00:00Z' })];
  const { model, calls } = setup(slots);
  await model.load(['expired']);
  assert.equal(model.bulkCount, 0);
  assert.equal(model.rows[0]?.action, 'Release and update to main');
  slots[0] = slot('expired');
  await model.release('expired');
  assert.equal(calls.filter((call) => call.method === Methods.SLOT_REFRESH).length, 1);
  model.dispose();
});

test('expired evidence reports the pending inspection and never queues a release', async () => {
  const { model, calls, setSlots, emit } = setup([
    slot('expired', { observedAt: '2000-01-01T00:00:00Z' }),
  ]);
  await model.load(['expired']);
  await model.release('expired');
  assert.match(model.error, /Checking workspace/);
  assert.equal(calls.filter((call) => call.method === Methods.SLOT_REFRESH).length, 0);
  setSlots([slot('expired')]);
  emit(Events.FLEET_UPDATED, {});
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(model.error, '');
  assert.equal(calls.filter((call) => call.method === Methods.SLOT_REFRESH).length, 0);
  await model.release('expired');
  assert.equal(calls.filter((call) => call.method === Methods.SLOT_REFRESH).length, 1);
  model.dispose();
});

test('a completed failed inspection ends pending feedback and retains its failure', async () => {
  for (const failed of [
    slot('expired', {}, { workspace: undefined, workspaceError: 'Node unavailable' }),
    slot('expired', { publication: 'unknown', headSha: '', error: 'Local Git unavailable' }),
    slot('expired', { publication: 'unknown', dirtyFingerprint: '' }),
  ]) {
    const { model, calls, setSlots, emit } = setup([
      slot('expired', { observedAt: '2000-01-01T00:00:00Z' }),
    ]);
    await model.load(['expired']);
    await model.release('expired');
    assert.match(model.error, /Checking workspace/);
    setSlots([failed]);
    emit(Events.FLEET_UPDATED, {});
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(model.error, '');
    assert.equal(model.rows[0].eligibility.allowed, false);
    assert(model.rows[0].warning, 'The completed failure must remain visible');
    assert.equal(model.rows[0].slot.workspaceError, failed.workspaceError);
    assert.equal(model.rows[0].slot.workspace?.error, failed.workspace?.error);
    assert.equal(calls.filter((call) => call.method === Methods.SLOT_REFRESH).length, 0);
    model.dispose();
  }
});

test('a failed release inspection keeps the actual read error instead of a pending hint', async () => {
  const { model, failNextRead, calls } = setup([
    slot('expired', { observedAt: '2000-01-01T00:00:00Z' }),
  ]);
  await model.load(['expired']);
  failNextRead();
  await model.release('expired');
  assert.equal(model.error, 'Read failed');
  assert.equal(model.canRelease, false);
  assert.equal(calls.filter((call) => call.method === Methods.SLOT_REFRESH).length, 0);
  model.dispose();
});

test('ordinary terminal owners allow a guarded single release while protected holds stay excluded', () => {
  const ordinary = slot(
    'terminal',
    { currentRunId: 'finished', terminalOwner: true },
    { currentRunId: 'finished', lifecycle: 'held' },
  );
  assert.equal(slotRecoveryEligibility(ordinary).allowed, true);
  assert.equal(slotRecoveryEligibility(ordinary).bulkAllowed, false);
  assert.equal(
    slotRecoveryEligibility({ ...ordinary, heldReason: 'retained hold' }).allowed,
    false,
  );
  assert.equal(
    slotRecoveryEligibility({
      ...ordinary,
      workspace: { ...ordinary.workspace!, protectedReason: 'result decision' },
    }).allowed,
    false,
  );
});

test('expired metadata permits inspecting a bulk scope without authorizing a release', async () => {
  const { fleetRecoverySummary } = await import('../src/fleet-refresh.js');
  const slots = [slot('expired', { observedAt: '2000-01-01T00:00:00Z' })];
  assert.deepEqual(fleetRecoverySummary(slots), { count: 0, canInspect: true });
  const { model, calls } = setup(slots);
  await model.load(['expired']);
  await model.releaseIdle();
  assert.equal(calls.filter((call) => call.method === Methods.FLEET_REFRESH_SLOTS).length, 0);
  model.dispose();
});

test('an authoritative unowned workspace does not fall back to an older slot owner', () => {
  const released = slot('released', { currentRunId: null }, { currentRunId: 'older-owner' });
  assert.equal(fleetWorkspaceRow(released).owner, 'Unowned');
  assert.equal(slotRecoveryEligibility(released).bulkInspectable, true);
});

test('changing farms after inspection cannot send the old workspace identity to the new farm', async () => {
  const { model, calls, setContext } = setup([slot('same-slot')]);
  await model.load(['same-slot']);
  setContext('farm-b');
  await model.release('same-slot');
  assert.equal(calls.filter((call) => call.method === Methods.SLOT_REFRESH).length, 0);
  model.dispose();
});

test('farm changes invalidate both bulk and dirty release requests', async () => {
  for (const confirm of [false, true]) {
    const { model, calls, setContext } = setup([
      slot('same-slot', confirm ? { dirtyCount: 1 } : {}),
    ]);
    await model.load(['same-slot']);
    setContext('farm-b');
    if (confirm) await model.release('same-slot');
    else await model.releaseIdle();
    assert.equal(
      calls.filter(
        (call) =>
          call.method === Methods.SLOT_REFRESH || call.method === Methods.FLEET_REFRESH_SLOTS,
      ).length,
      0,
    );
    model.dispose();
  }
});

test('a failed re-inspection clears old release authority', async () => {
  const { model, calls, failNextRead } = setup([slot('same-slot')]);
  await model.load(['same-slot']);
  failNextRead();
  await model.load(['same-slot']);
  await model.release('same-slot');
  assert.equal(calls.filter((call) => call.method === Methods.SLOT_REFRESH).length, 0);
  assert.equal(model.rows.length, 1, 'a read error retains saved rows, not release authority');
  assert.equal(model.canRelease, false);
  model.dispose();
});

test('bulk logs follow server-owned request identities instead of assuming their format', async () => {
  const { model, emit } = setup([slot('shown')]);
  await model.load(['shown']);
  await model.releaseIdle();
  emit(Events.SCRIPT_OUTPUT, {
    requestId: 'server-owned-row-id',
    stream: 'stdout',
    data: 'Verified fixture\n',
    timestamp: Date.now(),
  });
  assert.deepEqual(model.rows[0]?.log, ['Verified fixture']);
  emit(Events.SCRIPT_OUTPUT, {
    requestId: 'unrelated',
    stream: 'stdout',
    data: 'Foreign log\n',
    timestamp: Date.now(),
  });
  assert.deepEqual(model.rows[0]?.log, ['Verified fixture']);
  model.dispose();
});

test('cards, the table and the review share one branch pick and one behind-main label', () => {
  const current = slot('current', { branch: 'observed', behind: 3 }, { branch: 'cached' });
  assert.equal(fleetSlotBranch(current), 'observed');
  assert.equal(fleetSlotBranch({ ...current, workspace: undefined }), 'cached');
  assert.equal(fleetBehindDefault(current), '3 behind main');
  assert.equal(fleetWorkspaceRow(current).behind, '3 behind main');
  // An expired observation is unknown everywhere: no distance on the card, honest text in review.
  const expired = slot('expired', { behind: 3, observedAt: '2000-01-01T00:00:00Z' });
  assert.equal(fleetBehindDefault(expired), null);
  assert.equal(fleetWorkspaceRow(expired).behind, 'Behind main unknown');
  // Level with main: the fleet shows nothing, the review keeps the zero.
  const level = slot('level', { behind: 0 });
  assert.equal(fleetBehindDefaultIfBehind(level), null);
  assert.equal(fleetWorkspaceRow(level).behind, '0 behind main');
  assert.equal(
    fleetBehindDefaultIfBehind(slot('moved', { behind: 0, remoteAdvanced: true })),
    '0 behind main · remote advanced',
  );
});

test('fleetSlotParkedWork stays quiet on disabled and unprobed slots while preserving counted labels', () => {
  assert.equal(
    fleetSlotParkedWork(
      slot('disabled-both', {}, { enabled: false, lifecycle: 'disabled', parkedWork: undefined }),
    ),
    null,
  );
  assert.equal(
    fleetSlotParkedWork(
      slot('disabled-flag', {}, { enabled: false, lifecycle: 'ready', parkedWork: undefined }),
    ),
    null,
  );
  assert.equal(
    fleetSlotParkedWork(
      slot(
        'disabled-lifecycle',
        {},
        { enabled: true, lifecycle: 'disabled', parkedWork: undefined },
      ),
    ),
    null,
  );
  assert.equal(fleetSlotParkedWork(slot('enabled-unknown', {}, { parkedWork: undefined })), null);
  assert.equal(
    fleetSlotParkedWork(
      slot('enabled-empty', {}, { parkedWork: { count: 0, latestRef: null, latestAt: null } }),
    ),
    null,
  );
  assert.equal(
    fleetSlotParkedWork(
      slot(
        'enabled-one',
        {},
        { parkedWork: { count: 1, latestRef: 'refs/farmslot/parked/a', latestAt: null } },
      ),
    ),
    '1 parked snapshot',
  );
  assert.equal(
    fleetSlotParkedWork(
      slot(
        'enabled-two',
        {},
        { parkedWork: { count: 2, latestRef: 'refs/farmslot/parked/b', latestAt: null } },
      ),
    ),
    '2 parked snapshots',
  );
});
