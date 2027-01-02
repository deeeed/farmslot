import assert from 'node:assert/strict';
import test from 'node:test';

import type { Run, RuntimeCapabilityCatalogEntry, SlotStatus } from '@farmslot/protocol';

import { beginMachineDrain, cancelMachineDrain } from '../../core/gateway-drain.js';

import {
  activeRunIds,
  activeRunSlotIds,
  branchContainsJiraKey,
  compareDispatchPriority,
  evaluateSlotIdentityPolicy,
  failedRunSlotCleanup,
  findBestSlot,
  isCdpLive,
  isDispatchStaleBranch,
  isFreeSlot,
  isReplaceableWarmSlot,
  parkPreservedSlotIds,
  pickedSlotIneligibility,
  projectConfigsFromProjects,
  SLOT_STALE_BRANCH_SCORE_PENALTY,
  slotClaimBlockedByHandoff,
  slotClaimBlockedByLiveOwner,
  slotClaimBlockedByRelease,
  slotRepoBlocker,
  slotScore,
  slotSelectionOptionsFor,
  type SlotSelectionPlan,
  unattachedDeviceBlocker,
  validateSlot,
  validateSlotForDispatch,
  withMachineRunCaps,
} from './slot-scoring.js';

function slot(overrides: Partial<SlotStatus> & { slot: string }): SlotStatus {
  return {
    machine: 'macwork',
    platform: 'ios',
    project: 'demo-farm',
    health: { ssh: 'LOCAL', device: 'sim:OK', devserver: 'OK', cdp: 'Wallet', fixtures: 'OK' },
    branch: 'main',
    agent: 'idle',
    enabled: true,
    dispatchable: true,
    lifecycle: 'ready',
    phase: null,
    warm: true,
    taskId: null,
    taskFile: null,
    dispatchedAt: null,
    completedAt: null,
    runner: null,
    model: null,
    deviceName: null,
    taskPhase: null,
    taskStepProgress: null,
    ...overrides,
  } as SlotStatus;
}

test('isFreeSlot gates on ghost, lifecycle, and working agent', () => {
  assert.equal(isFreeSlot(slot({ slot: 'a' })), true);
  assert.equal(isFreeSlot(slot({ slot: 'a', missingFromPool: true })), false);
  assert.equal(isFreeSlot(slot({ slot: 'a', lifecycle: 'busy' })), false);
  assert.equal(isFreeSlot(slot({ slot: 'a', lifecycle: 'held' })), false);
  assert.equal(isFreeSlot(slot({ slot: 'a', agent: 'working' })), false);
});

test('a pool-disabled slot is neither free nor valid while its row still reads ready', () => {
  const held = slot({ slot: 'held', enabled: false, lifecycle: 'ready' });
  assert.equal(isFreeSlot(held), false);
  assert.equal(validateSlot(held), 'Slot is disabled');
  assert.equal(validateSlot(slot({ slot: 'open' })), null);
});

test('replaceable warm slots exclude active-run transitions and manual work', () => {
  const warm = slot({ slot: 'warm', agent: 'working', currentRunId: null });
  assert.equal(isReplaceableWarmSlot(warm, new Set(), new Set()), true);
  assert.equal(isReplaceableWarmSlot(warm, new Set(['warm']), new Set()), false);
  assert.equal(
    isReplaceableWarmSlot(
      slot({ slot: 'stale-owner', agent: 'working', currentRunId: 'finished' }),
      new Set(),
      new Set(),
    ),
    true,
  );
  assert.equal(
    isReplaceableWarmSlot(
      slot({ slot: 'manual', lifecycle: 'manual', agent: 'working' }),
      new Set(),
      new Set(),
    ),
    false,
  );
  assert.deepEqual(
    activeRunSlotIds([
      { id: 'active', slotId: 'warm', status: 'monitoring' },
      { id: 'done', slotId: 'old', status: 'done' },
    ]),
    new Set(['warm']),
  );
  assert.deepEqual(
    activeRunSlotIds([{ id: 'active', slotId: 'warm', status: 'monitoring' }], 'active'),
    new Set(),
  );
  // A blocked run (a retained-handoff hold awaiting the operator) still
  // occupies its slot: reconciliation must not publish it ready over the
  // live worker the hold preserved.
  assert.deepEqual(
    activeRunSlotIds([{ id: 'held', slotId: 'kept', status: 'blocked' }]),
    new Set(['kept']),
  );
  assert.deepEqual(
    activeRunIds([
      { id: 'active', status: 'monitoring' },
      { id: 'done', status: 'done' },
    ]),
    new Set(['active']),
  );
});

test('isCdpLive matches the shared protocol semantics', () => {
  assert.equal(isCdpLive('Wallet'), true);
  for (const dead of ['OFF', '-', 'FAIL', 'Other']) assert.equal(isCdpLive(dead), false);
});

test('slotScore: host load dominates, target-branch bonus beats stale penalty', () => {
  const clean = slot({ slot: 'clean' });
  assert.equal(slotScore(clean), 0);

  const redHost = slot({
    slot: 'red',
    hostLoad: { cpuPercent: 95, memoryPercent: 90, diskPercent: 50, headroom: 'red' },
  });
  assert.equal(slotScore(redHost), 100);

  const yellowHost = slot({
    slot: 'yellow',
    hostLoad: { cpuPercent: 70, memoryPercent: 60, diskPercent: 50, headroom: 'yellow' },
  });
  assert.equal(slotScore(yellowHost), 20);

  // A slot already on the PR's head branch gets the decisive bonus …
  const onTarget = slot({ slot: 'on-target', branch: 'feat/pr-branch' });
  assert.equal(slotScore(onTarget, 'feat/pr-branch'), -100);
  // … but not when its host is red.
  const onTargetRed = slot({
    slot: 'on-target-red',
    branch: 'feat/pr-branch',
    hostLoad: { cpuPercent: 95, memoryPercent: 90, diskPercent: 50, headroom: 'red' },
  });
  assert.ok(slotScore(onTargetRed, 'feat/pr-branch') > 0);

  // A stale (non-tracking) branch without target affinity is penalized.
  const stale = slot({ slot: 'stale', branch: 'feat/old-work' });
  assert.ok(slotScore(stale) >= 50);
});

test('slotScore: family affinity bonus and health tiebreakers', () => {
  const familySlot = slot({ slot: 'fam', currentFamilyId: 'family-1' });
  assert.equal(slotScore(familySlot, undefined, { familyId: 'family-1' }), -75);

  const degraded = slot({
    slot: 'deg',
    health: { ssh: 'LOCAL', device: 'sim:OFF', devserver: 'OK', cdp: 'OFF', fixtures: '2/3' },
  });
  // cdp 5 + device 5 + fixtures 1
  assert.equal(slotScore(degraded), 11);
});

test('candidate plans preserve a resolved branch when task creation has not populated it', () => {
  const targetBranch = 'TAT-4137-feat-chart-native-order-management';
  const candidate = slot({ slot: 'same-branch', branch: targetBranch });
  const params: SlotSelectionPlan['params'] = {
    project: 'demo-farm',
    flowType: 'pr-complete',
    ticketOrPr: 'example/app#210',
  };
  const options = {
    targetBranch,
    plans: new Map<string, SlotSelectionPlan>([
      [candidate.slot, { params: { ...params, targetBranch: undefined } }],
    ]),
  };
  const selected = slotSelectionOptionsFor(candidate, options);
  assert.equal(selected?.targetBranch, targetBranch);
  assert.equal(slotScore(candidate, selected?.targetBranch ?? undefined), -100);
  assert.equal(findBestSlot([candidate], 'demo-farm', options)?.slot, candidate.slot);
  options.plans.set(candidate.slot, {
    params: { ...params, targetBranch: 'different-branch' },
  });
  assert.equal(slotSelectionOptionsFor(candidate, options)?.targetBranch, 'different-branch');
});

test('findBestSlot honors allow-list, identity policy, and CDP preference', () => {
  const best = slot({ slot: 'best' });
  const noCdp = slot({
    slot: 'no-cdp',
    health: { ssh: 'LOCAL', device: 'sim:OK', devserver: 'OK', cdp: 'OFF', fixtures: 'OK' },
  });
  const otherProject = slot({ slot: 'other', project: 'elsewhere' });
  const claimed = slot({
    slot: 'claimed',
    currentRunId: 'run-1',
    currentTicketOrPr: 'TICKET-1',
    currentFlowType: 'dev',
  });

  assert.equal(findBestSlot([best, noCdp, otherProject], 'demo-farm')?.slot, 'best');
  // Allow-list narrows the candidates.
  assert.equal(
    findBestSlot([best, noCdp], 'demo-farm', { allowedSlots: ['no-cdp'] })?.slot,
    'no-cdp',
  );
  // Non-comparison requests carry no runId, so a claimed slot stays eligible
  // (policy allows); the strict comparison lane blocks the identity mismatch.
  assert.equal(
    findBestSlot([claimed], 'demo-farm', { familyId: 'other-family', lane: 'production' })?.slot,
    'claimed',
  );
  assert.equal(
    findBestSlot([claimed], 'demo-farm', { familyId: 'other-family', lane: 'comparison' }),
    null,
  );
  // CDP-live candidates win even at equal score: noCdp (cdp 5) vs a live slot
  // with a device penalty (5) tie on points; the hard CDP filter decides.
  const liveButDegraded = slot({
    slot: 'live-degraded',
    health: { ssh: 'LOCAL', device: 'sim:OFF', devserver: 'OK', cdp: 'Wallet', fixtures: 'OK' },
  });
  assert.equal(slotScore(liveButDegraded), slotScore(noCdp));
  assert.equal(findBestSlot([noCdp, liveButDegraded], 'demo-farm')?.slot, 'live-degraded');
});

test('a slot whose repo cannot check out the default branch is never selected', () => {
  const blocked = slot({
    slot: 'single-branch',
    repoBlocker:
      "origin fetch refspec +refs/heads/release/8.14.0:refs/remotes/origin/release/8.14.0 does not fetch default branch 'main'",
  });
  const healthy = slot({ slot: 'healthy', health: { ...blocked.health, cdp: 'OFF' } });
  assert.equal(findBestSlot([blocked], 'demo-farm'), null);
  assert.equal(findBestSlot([blocked, healthy], 'demo-farm')?.slot, 'healthy');
  assert.match(
    validateSlotForDispatch(blocked, [blocked]) ?? '',
    /^Slot repo cannot prepare: origin fetch refspec .* does not fetch default branch 'main'/u,
  );
  assert.equal(validateSlotForDispatch(healthy, [healthy]), null);
  // A run that keeps the checkout (skipPrepare) never prepares, so the blocker does not apply.
  assert.equal(slotRepoBlocker(blocked, { skipPrepare: true }), null);
  assert.equal(validateSlotForDispatch(blocked, [blocked], { skipPrepare: true }), null);
  assert.equal(findBestSlot([blocked], 'demo-farm', { skipPrepare: true })?.slot, 'single-branch');
});

test('a phone slot whose device is not attached is never selected; an emulator slot still is', () => {
  // Stability run b3abd64a got macpro-mm-pixel6 with its phone unplugged and failed at dispatch.
  const health = { ssh: 'OK', device: 'emu:OFF', devserver: 'OFF', cdp: 'OFF', fixtures: 'OK' };
  const phone = slot({
    slot: 'phone',
    platform: 'android',
    health,
    resources: { 'android-device': { adb_serial: '29071JEGR20638' } },
  });
  const emulator = slot({
    slot: 'emulator',
    platform: 'android',
    health,
    resources: { 'android-emu': { avd: 'golden-avd', adb_serial: 'emulator-5580' } },
  });
  assert.equal(
    unattachedDeviceBlocker(phone),
    'Android device 29071JEGR20638 is not attached and the slot has no AVD to boot',
  );
  assert.equal(validateSlotForDispatch(phone, [phone]), unattachedDeviceBlocker(phone));
  assert.equal(findBestSlot([phone], 'demo-farm'), null);
  // Fleet health can be minutes old: a pinned or picked phone that was plugged back in
  // is left to dispatch's live device check.
  assert.equal(validateSlotForDispatch(phone, [phone], { explicitSlot: true }), null);
  // Prepare boots an emulator, so an emulator slot that is off stays selectable.
  assert.equal(unattachedDeviceBlocker(emulator), null);
  assert.equal(findBestSlot([phone, emulator], 'demo-farm')?.slot, 'emulator');
  const attached = slot({ ...phone, slot: 'attached', health: { ...health, device: 'emu:OK' } });
  assert.equal(validateSlotForDispatch(attached, [attached]), null);
});

test('on-request physical devices leave automatic selection to simulators unless the run asks', () => {
  const phone = slot({
    slot: 'phone',
    platform: 'android',
    health: { ssh: 'LOCAL', device: 'emu:OK', devserver: 'OK', cdp: 'Wallet', fixtures: 'OK' },
    resources: { 'android-device': { adb_serial: '29071JEGR20638' } },
  });
  // The sim scores worse, so only the policy moves selection off the phone.
  const sim = slot({
    slot: 'sim',
    health: { ssh: 'LOCAL', device: 'sim:OFF', devserver: 'OK', cdp: 'OFF', fixtures: 'OK' },
  });
  const onRequest = {
    projectConfigs: projectConfigsFromProjects([
      { name: 'demo-farm', slotSelection: { physicalDevices: 'on-request' } },
    ]),
  };
  const anySlot = { projectConfigs: projectConfigsFromProjects([{ name: 'demo-farm' }]) };
  assert.equal(findBestSlot([phone, sim], 'demo-farm', anySlot)?.slot, 'phone');
  assert.equal(validateSlotForDispatch(phone, [phone], anySlot), null);
  assert.equal(findBestSlot([phone, sim], 'demo-farm', onRequest)?.slot, 'sim');
  assert.equal(findBestSlot([phone], 'demo-farm', onRequest), null);
  assert.equal(
    validateSlotForDispatch(phone, [phone], onRequest),
    'Physical device slot is reserved for runs that request a device (project slot_selection.physical_devices = on-request)',
  );
  // Operator pins: a named slot, and a one-slot allowlist (ADR-054 pin intent).
  assert.equal(validateSlotForDispatch(phone, [phone], { ...onRequest, explicitSlot: true }), null);
  const allowlist = { ...onRequest, allowedSlots: ['phone'] };
  assert.equal(findBestSlot([phone, sim], 'demo-farm', allowlist), null);
  assert.equal(
    findBestSlot([phone, sim], 'demo-farm', { ...allowlist, pinnedSlotSelection: true })?.slot,
    'phone',
  );
  const device: RuntimeCapabilityCatalogEntry = {
    id: 'android-device',
    project: 'demo-farm',
    label: 'Android device',
    version: '1',
    sharePolicy: 'exclusive',
    cost: { class: 'low', resources: [] },
    actions: {
      acquire: { kind: 'slot-action', actionId: 'start' },
      health: { kind: 'slot-action', actionId: 'health' },
      release: { kind: 'slot-action', actionId: 'stop' },
    },
    releaseEffects: [],
    provenance: { project: 'demo-farm', providerId: 'android-device', version: '1', digest: 'd' },
    availability: { state: 'available' },
  };
  const asks = {
    ...onRequest,
    requiredCapabilities: ['android-device'],
    capabilityCatalogs: new Map([
      ['phone', [device]],
      ['sim', []],
    ]),
  };
  assert.equal(findBestSlot([phone, sim], 'demo-farm', asks)?.slot, 'phone');
  assert.equal(validateSlotForDispatch(phone, [phone, sim], asks), null);
  assert.match(
    validateSlotForDispatch(sim, [phone, sim], asks)!,
    /'android-device' is unavailable/,
  );
});

test('validateSlot explains disabled/manual/working/busy and accepts held', () => {
  assert.equal(validateSlot(slot({ slot: 'a' })), null);
  assert.equal(validateSlot(slot({ slot: 'a', lifecycle: 'held' })), null);
  assert.match(validateSlot(slot({ slot: 'a', lifecycle: 'disabled' })) ?? '', /disabled/u);
  assert.match(validateSlot(slot({ slot: 'a', lifecycle: 'manual' })) ?? '', /manual/u);
  assert.match(validateSlot(slot({ slot: 'a', agent: 'working' })) ?? '', /working/u);
  assert.match(
    validateSlot(slot({ slot: 'a', lifecycle: 'busy', phase: 'preparing' })) ?? '',
    /busy \(preparing\)/u,
  );
});

test('evaluateSlotIdentityPolicy: same run allows, mismatched identity blocks', () => {
  assert.equal(evaluateSlotIdentityPolicy({ runId: 'r1' }, { runId: 'r1' }).action, 'allow');
  // Fresh slot (no identity) allows any request.
  assert.equal(evaluateSlotIdentityPolicy({}, { runId: 'r2', ticket: 'T-2' }).action, 'allow');
  // Different run + different ticket/family blocks…
  assert.equal(
    evaluateSlotIdentityPolicy(
      { runId: 'r1', ticket: 'T-1', flow: 'dev', familyId: 'f1', lane: 'production' },
      { runId: 'r2', ticket: 'T-2', flow: 'dev', familyId: 'f2', lane: 'production' },
    ).action,
    'block',
  );
  // …but scrubs instead of blocking in validation mode.
  assert.equal(
    evaluateSlotIdentityPolicy(
      { runId: 'r1', ticket: 'T-1', flow: 'dev', familyId: 'f1', lane: 'production' },
      { runId: 'r2', ticket: 'T-2', flow: 'dev', familyId: 'f2', lane: 'production' },
      'validation',
    ).action,
    'scrub',
  );
  // Family follow-up on the same family/lane is allowed.
  assert.equal(
    evaluateSlotIdentityPolicy(
      { runId: 'r1', ticket: 'T-1', flow: 'dev', familyId: 'f1', lane: 'production' },
      { runId: 'r2', ticket: 'T-9', flow: 'pr-complete', familyId: 'f1', lane: 'production' },
    ).action,
    'allow',
  );
});

test('evaluateSlotIdentityPolicy: comparison lane is strict', () => {
  // A comparison run may claim a fresh slot only with fork/family provenance.
  assert.equal(evaluateSlotIdentityPolicy({}, { runId: 'r2', lane: 'comparison' }).action, 'block');
  assert.equal(
    evaluateSlotIdentityPolicy({}, { runId: 'r2', lane: 'comparison', parentRunId: 'r1' }).action,
    'allow',
  );
  assert.equal(
    evaluateSlotIdentityPolicy({}, { runId: 'r2', lane: 'comparison', familyId: 'f1' }).action,
    'allow',
  );
});

test('branchContainsJiraKey matches whole ticket slugs only', () => {
  assert.equal(branchContainsJiraKey('fix/proj-123-crash', 'PROJ-123'), true);
  assert.equal(branchContainsJiraKey('fix/proj-1234-crash', 'PROJ-123'), false);
  assert.equal(branchContainsJiraKey('main', 'PROJ-123'), false);
});

test('slotClaimBlockedByRelease refuses teardown and occupied holds', () => {
  assert.equal(slotClaimBlockedByRelease({ phase: 'releasing' }), 'releasing');
  assert.equal(slotClaimBlockedByRelease({ lifecycle: 'held', phase: 'occupied' }), 'occupied');
  assert.equal(slotClaimBlockedByRelease({ lifecycle: 'held', phase: 'ci-watch' }), null);
  assert.equal(slotClaimBlockedByRelease({ phase: 'dispatching' }), null);
  assert.equal(slotClaimBlockedByRelease({ phase: 'working' }), null);
  assert.equal(slotClaimBlockedByRelease({}), null);
});

test('slotClaimBlockedByLiveOwner blocks only live non-terminal owners', () => {
  const lookup = (id: string) =>
    ({ live: { status: 'monitoring' }, dead: undefined, finished: { status: 'done' } })[
      id as 'live'
    ];
  assert.equal(slotClaimBlockedByLiveOwner({}, 'me', lookup), null);
  assert.equal(slotClaimBlockedByLiveOwner({ current_run_id: 'me' }, 'me', lookup), null);
  assert.equal(slotClaimBlockedByLiveOwner({ current_run_id: 'dead' }, 'me', lookup), null);
  assert.equal(slotClaimBlockedByLiveOwner({ current_run_id: 'finished' }, 'me', lookup), null);
  assert.match(
    slotClaimBlockedByLiveOwner({ current_run_id: 'live' }, 'me', lookup) ?? '',
    /claimed by live run live/,
  );
});

test('slotClaimBlockedByHandoff blocks foreign reservations only', () => {
  assert.equal(slotClaimBlockedByHandoff({}, 'me'), null);
  assert.equal(slotClaimBlockedByHandoff({ handoff_run_id: 'me' }, 'me'), null);
  assert.match(
    slotClaimBlockedByHandoff({ handoff_run_id: 'other' }, 'me') ?? '',
    /reserved for handoff to run other/,
  );
});

test("a slot still in a terminal run's teardown is not free for dispatch", () => {
  // Why the work-graph tick may run BEFORE slot teardown (ADR-053): a tick
  // enqueues backlog work and never binds a slot — `QueueItem` carries no slot
  // field — so selection happens later, here, and this is what refuses a slot
  // whose teardown has not finished. Without it, ticking first would hand the
  // dying run's slot to the next one.
  assert.equal(
    isFreeSlot(slot({ slot: 'macwork-ff-3', lifecycle: 'busy', phase: 'releasing' })),
    false,
  );
  assert.equal(
    isFreeSlot(slot({ slot: 'macwork-ff-3', lifecycle: 'busy', phase: 'working' })),
    false,
  );
  // And the slot the teardown finished on is available again.
  assert.equal(isFreeSlot(slot({ slot: 'macwork-ff-3', lifecycle: 'ready', agent: 'idle' })), true);
});

test('pickedSlotIneligibility rejects ghosts, foreign projects, and undispatchable slots', () => {
  const base = {
    enabled: true,
    lifecycle: 'ready',
    missingFromPool: false,
    project: 'proj-a',
  } as never;
  assert.equal(pickedSlotIneligibility(base, 'proj-a'), null);
  assert.match(pickedSlotIneligibility(undefined, 'proj-a') ?? '', /not in the fleet/);
  assert.match(
    pickedSlotIneligibility({ ...(base as object), missingFromPool: true } as never, 'proj-a') ??
      '',
    /missing from the pool/,
  );
  assert.match(pickedSlotIneligibility(base, 'proj-b') ?? '', /belongs to project/);
  assert.match(
    pickedSlotIneligibility({ ...(base as object), enabled: false } as never, 'proj-a') ?? '',
    /disabled in the pool/,
  );
  assert.match(
    pickedSlotIneligibility({ ...(base as object), lifecycle: 'manual' } as never, 'proj-a') ?? '',
    /lifecycle is 'manual'/,
  );
});

test('worker-blocked runs keep their owner lease and refuse stale dispatch claims', () => {
  const monitor: Run['steps'] = [
    { name: 'monitor', status: 'done', outputs: { workerSignal: { status: 'blocked' } } },
  ];
  const reviewFix: Run['steps'] = [
    { name: 'review', status: 'done', outputs: { verdict: 'blocked', feedbackSent: true } },
  ];
  for (const steps of [monitor, reviewFix]) {
    const run = { status: 'blocked', steps };
    const lookup = (id: string) => (id === 'worker' ? run : undefined);
    const slot = { current_run_id: 'worker', lifecycle: 'busy', phase: 'working' };
    assert.equal(failedRunSlotCleanup(slot, 'worker', lookup), 'none');
    assert.equal(
      failedRunSlotCleanup({ ...slot, handoff_run_id: 'incoming' }, 'worker', lookup),
      'none',
    );
    assert.equal(
      slotClaimBlockedByLiveOwner(slot, 'next-run', lookup),
      'slot is claimed by live run worker',
    );
    assert.equal(slotClaimBlockedByLiveOwner(slot, 'worker', lookup), null);
    assert.equal(failedRunSlotCleanup(slot, 'next-run', lookup), 'none');
    assert.equal(
      failedRunSlotCleanup(slot, 'worker', () => ({ ...run, status: 'failed' })),
      'reset',
    );
  }
  const blockedCI = () => ({
    status: 'blocked',
    steps: [{ name: 'ci-watch', status: 'done' as const }],
  });
  assert.equal(failedRunSlotCleanup({ current_run_id: 'ci' }, 'ci', blockedCI), 'reset');
});

test('failedRunSlotCleanup resets only owned slots and clears only own reservations', () => {
  const liveOwner = (id: string) => (id === 'prior' ? { status: 'monitoring' } : undefined);
  const deadOwner = (id: string) => (id === 'prior' ? { status: 'cancelled' } : undefined);
  assert.equal(failedRunSlotCleanup({ current_run_id: 'me' }, 'me', liveOwner), 'reset');
  assert.equal(
    failedRunSlotCleanup({ current_run_id: 'me', handoff_run_id: 'me' }, 'me', liveOwner),
    'reset',
  );
  assert.equal(
    failedRunSlotCleanup({ current_run_id: 'me', handoff_run_id: 'incoming' }, 'me', liveOwner),
    'release-keep-handoff',
  );
  assert.equal(
    failedRunSlotCleanup({ current_run_id: 'prior', handoff_run_id: 'me' }, 'me', liveOwner),
    'clear-reservation',
  );
  // The reservation holder is the sanctioned successor: a dead, unknown, or
  // absent owner means nobody else will tear the slot down.
  assert.equal(
    failedRunSlotCleanup({ current_run_id: 'prior', handoff_run_id: 'me' }, 'me', deadOwner),
    'reset',
  );
  assert.equal(
    failedRunSlotCleanup({ current_run_id: 'vanished', handoff_run_id: 'me' }, 'me', liveOwner),
    'reset',
  );
  assert.equal(failedRunSlotCleanup({ handoff_run_id: 'me' }, 'me', liveOwner), 'reset');
  // A retained-session handoff hold blocked to keep the owner's live worker:
  // the reservation holder only drops its reservation, dead owner or not.
  assert.equal(
    failedRunSlotCleanup({ current_run_id: 'prior', handoff_run_id: 'me' }, 'me', deadOwner, {
      preserveRetainedWorker: true,
    }),
    'clear-reservation',
  );
  assert.equal(
    failedRunSlotCleanup({ current_run_id: 'me' }, 'me', liveOwner, {
      preserveRetainedWorker: true,
    }),
    'reset',
  );
  assert.equal(failedRunSlotCleanup({ current_run_id: 'prior' }, 'me', liveOwner), 'none');
  assert.equal(failedRunSlotCleanup({}, 'me', liveOwner), 'none');
});

// ─── ADR-054 free-slot at an operator wait ───

function freedParkRecord(runId: string, slotId: string): Run['park'] {
  return {
    version: 1,
    operationId: `park-${runId}`,
    previewId: `preview-${runId}`,
    runId,
    generation: 1,
    machine: 'macwork',
    slotId,
    mode: 'release',
    phase: 'parked',
    slotDisposition: 'freed',
    slotFreedAt: '2026-09-04T00:00:10.000Z',
    prePauseStatus: 'human-gating',
    prePauseCurrentStep: { index: 1, name: 'human-gate', status: 'running' },
    resourceManifest: {
      capturedAt: '2026-09-04T00:00:00.000Z',
      resources: [],
      capabilityLeases: [],
    },
    recoveryHandle: null,
    errors: [],
    residuals: { runner: 'stopped', resources: [] },
    createdAt: '2026-09-04T00:00:00.000Z',
    updatedAt: '2026-09-04T00:00:10.000Z',
  };
}

test('activeRunSlotIds ignores a run whose park freed its slot', () => {
  const parked = {
    id: 'parked',
    slotId: 'gate-slot',
    status: 'human-gating' as const,
    park: freedParkRecord('parked', 'gate-slot'),
  };
  assert.deepEqual(activeRunSlotIds([parked]), new Set());
  // Intent alone is not enough: until the ownership release landed the run
  // still occupies the slot.
  assert.deepEqual(
    activeRunSlotIds([{ ...parked, park: { ...parked.park!, slotFreedAt: undefined } }]),
    new Set(['gate-slot']),
  );
});

test('findBestSlot selects the slot a gate park freed', () => {
  const freed = slot({ slot: 'gate-slot', branch: 'fix/gate', currentRunId: null });
  assert.equal(findBestSlot([freed], 'demo-farm')?.slot, 'gate-slot');
  // While the gate-held run held it, fleet refresh published it busy/working.
  const held = slot({
    slot: 'gate-slot',
    lifecycle: 'busy',
    phase: 'review-gate',
    agent: 'working',
    currentRunId: 'parked',
  });
  assert.equal(findBestSlot([held], 'demo-farm'), null);
});

// ─── ADR-054 free-slot: a gate-parked run's slot is not this cleanup's to take ───

function gateParkedOwner(overrides: Record<string, unknown> = {}) {
  return {
    status: 'blocked',
    park: {
      version: 1,
      operationId: 'op',
      previewId: 'preview',
      runId: 'parked',
      generation: 1,
      machine: 'macwork',
      slotId: 'slot-a',
      mode: 'release',
      phase: 'resources-stopping',
      slotDisposition: 'freed',
      prePauseStatus: 'blocked',
      prePauseCurrentStep: { index: 1, name: 'human-gate', status: 'running' },
      resourceManifest: { capturedAt: 'x', resources: [], capabilityLeases: [] },
      recoveryHandle: null,
      errors: [],
      residuals: { runner: 'stopped', resources: [] },
      createdAt: 'x',
      updatedAt: 'x',
      ...overrides,
    },
  } as never;
}

test('failedRunSlotCleanup leaves the slot alone while a gate park is in flight', () => {
  const slot = { slot: 'slot-a', current_run_id: 'parked', handoff_run_id: null };
  // The run still owns the row mid-park, so the plan would otherwise reset it —
  // publishing the slot ready while resources stop and the branch is still out.
  assert.equal(
    failedRunSlotCleanup(slot, 'parked', () => gateParkedOwner()),
    'none',
  );
});

test('failedRunSlotCleanup leaves a freed slot to its successor', () => {
  // The park already handed this row on; resetting it would tear down the
  // successor's work.
  const slot = { slot: 'slot-a', current_run_id: 'parked', handoff_run_id: null };
  assert.equal(
    failedRunSlotCleanup(slot, 'parked', () =>
      gateParkedOwner({ phase: 'parked', slotFreedAt: '2026-09-05T00:00:10.000Z' }),
    ),
    'none',
  );
});

test('failedRunSlotCleanup still resets for a park that settled without changing anything', () => {
  // Nothing landed — not even the runner stop — so the run owns its slot and
  // its worker exactly as before, and an ordinary failure must still clean it
  // up. The fence must not become a leak.
  const slot = { slot: 'slot-a', current_run_id: 'parked', handoff_run_id: null };
  assert.equal(
    failedRunSlotCleanup(slot, 'parked', () =>
      gateParkedOwner({
        phase: 'partial',
        residuals: { runner: 'running', resources: [] },
      }),
    ),
    'reset',
  );
});

test('failedRunSlotCleanup leaves the slot alone for a partial park that stopped the worker', () => {
  // The park died after stopping the runner. The run still owns the row, but it
  // is fenced out of its own gate until a restore, so this cleanup is not the
  // one that gets to decide the slot's fate.
  const slot = { slot: 'slot-a', current_run_id: 'parked', handoff_run_id: null };
  assert.equal(
    failedRunSlotCleanup(slot, 'parked', () => gateParkedOwner({ phase: 'partial' })),
    'none',
  );
});

test('failedRunSlotCleanup is unchanged for a run with no park record', () => {
  const slot = { slot: 'slot-a', current_run_id: 'plain', handoff_run_id: null };
  assert.equal(
    failedRunSlotCleanup(slot, 'plain', () => ({ status: 'failed' })),
    'reset',
  );
});

// ─── ADR-054 free-slot: the detached-HEAD exception is dispatch-only and scoped ───

const PARKED_HEAD = 'sha-parked-tip';

test('a detached slot scores stale unless a park record claims it', () => {
  const detached = slot({ slot: 'slot-detached', branch: 'HEAD', headSha: PARKED_HEAD });

  // No park claim: the commits on that detached HEAD are unaccounted for, so
  // dispatch must still charge the stale penalty and prepare must reset it.
  assert.equal(isDispatchStaleBranch(detached), true);
  assert.equal(slotScore(detached), SLOT_STALE_BRANCH_SCORE_PENALTY);

  // A park record whose recorded tip is what the slot is sitting on: the branch
  // ref survives there, so the slot is genuinely dispatchable.
  const claimed = new Map([['slot-detached', [{ runId: 'run-parked', headSha: PARKED_HEAD }]]]);
  assert.equal(isDispatchStaleBranch(detached, undefined, claimed), false);
  assert.equal(slotScore(detached, undefined, { parkPreservedSlotIds: claimed }), 0);

  // The exception is keyed on the slot, not on "detached" in general.
  assert.equal(
    isDispatchStaleBranch(
      detached,
      undefined,
      new Map([['other-slot', [{ runId: 'run-parked', headSha: PARKED_HEAD }]]]),
    ),
    true,
  );
});

test('a stale park record does not excuse an unrelated detached checkout', () => {
  // The park detached this slot, a successor then took it, finished, and left
  // its own detached commits behind. The park record still names the slot, but
  // the commits sitting there now are nobody's accounted-for work.
  const moved = slot({ slot: 'slot-detached', branch: 'HEAD', headSha: 'sha-successor-left-this' });
  const claimed = new Map([['slot-detached', [{ runId: 'run-parked', headSha: PARKED_HEAD }]]]);

  assert.equal(
    isDispatchStaleBranch(moved, undefined, claimed),
    true,
    'a slot id match alone must not suppress the stale penalty',
  );
  assert.equal(
    slotScore(moved, undefined, { parkPreservedSlotIds: claimed }),
    SLOT_STALE_BRANCH_SCORE_PENALTY,
  );

  // A slot whose head the refresh could not read is not evidence either.
  const unknownHead = slot({ slot: 'slot-detached', branch: 'HEAD' });
  assert.equal(isDispatchStaleBranch(unknownHead, undefined, claimed), true);

  // Ownership is the other admissible evidence: the park's own run still holds
  // the row, so the checkout is still the one the record describes.
  const stillOwned = slot({
    slot: 'slot-detached',
    branch: 'HEAD',
    headSha: 'sha-successor-left-this',
    currentRunId: 'run-parked',
  });
  assert.equal(isDispatchStaleBranch(stillOwned, undefined, claimed), false);
});

test('parkPreservedSlotIds lists only slots whose detach actually landed', () => {
  const detachedAt = '2026-09-05T00:00:00.000Z';
  const base = {
    version: 1,
    operationId: 'op',
    previewId: 'preview',
    generation: 1,
    machine: 'macwork',
    mode: 'release',
    phase: 'parked',
    slotDisposition: 'freed',
    prePauseStatus: 'blocked',
    prePauseCurrentStep: { index: 1, name: 'human-gate', status: 'running' },
    resourceManifest: { capturedAt: detachedAt, resources: [], capabilityLeases: [] },
    recoveryHandle: null,
    errors: [],
    residuals: { runner: 'stopped', resources: [] },
    createdAt: detachedAt,
    updatedAt: detachedAt,
  };
  const ids = parkPreservedSlotIds([
    {
      id: 'a',
      slotId: 'landed',
      park: {
        ...base,
        runId: 'a',
        slotId: 'landed',
        preservedWorkspace: { branch: 'w/a', headSha: 'sha-a', detachedAt },
      },
    },
    // Intent recorded, detach not yet performed: the branch is still checked
    // out, so this slot is not detached and has nothing to except.
    {
      id: 'b',
      slotId: 'planned',
      park: {
        ...base,
        runId: 'b',
        slotId: 'planned',
        preservedWorkspace: { branch: 'w/b', headSha: 'sha-b' },
      },
    },
    { id: 'c', slotId: 'plain', park: null },
  ] as never);

  assert.deepEqual([...ids.keys()], ['landed']);
  assert.deepEqual(ids.get('landed'), [{ runId: 'a', headSha: 'sha-a' }]);
});

test('findBestSlot ranks a park-preserved slot the same way slotScore does', () => {
  const detached = slot({ slot: 'slot-detached', branch: 'HEAD', headSha: PARKED_HEAD });
  const stale = slot({ slot: 'slot-stale', branch: 'feat/leftover' });
  const claimed = new Map([['slot-detached', [{ runId: 'run-parked', headSha: PARKED_HEAD }]]]);

  // Without the claim both are stale, so the tie is broken by input order and
  // the detached slot has no advantage.
  assert.equal(
    findBestSlot([stale, detached], 'demo-farm')?.slot,
    'slot-stale',
    'a plain detached slot ranks no better than any other stale slot',
  );

  // With the claim the detached slot is idle, so it must win — the AC that
  // names findBestSlot. Ranking here disagreeing with find-slot-step is the
  // drift the shared set exists to prevent.
  assert.equal(
    findBestSlot([stale, detached], 'demo-farm', { parkPreservedSlotIds: claimed })?.slot,
    'slot-detached',
  );
});

test('every park claim on a slot is kept, so creation order cannot hide the matching one', () => {
  const detachedAt = '2026-09-05T00:00:00.000Z';
  const base = {
    version: 1,
    operationId: 'op',
    previewId: 'preview',
    generation: 1,
    machine: 'macwork',
    mode: 'release',
    phase: 'parked',
    slotDisposition: 'freed',
    prePauseStatus: 'blocked',
    prePauseCurrentStep: { index: 1, name: 'human-gate', status: 'running' },
    resourceManifest: { capturedAt: detachedAt, resources: [], capabilityLeases: [] },
    recoveryHandle: null,
    errors: [],
    residuals: { runner: 'stopped', resources: [] },
    createdAt: detachedAt,
    updatedAt: detachedAt,
  };
  // Two runs claim the same slot. Run order is creation order, which need not
  // be parking order — so the CURRENT checkout may match the first claim.
  const claims = parkPreservedSlotIds([
    {
      id: 'run-old',
      slotId: 'slot-shared',
      park: {
        ...base,
        runId: 'run-old',
        slotId: 'slot-shared',
        preservedWorkspace: { branch: 'w/old', headSha: 'sha-old', detachedAt },
      },
    },
    {
      id: 'run-new',
      slotId: 'slot-shared',
      park: {
        ...base,
        runId: 'run-new',
        slotId: 'slot-shared',
        preservedWorkspace: { branch: 'w/new', headSha: 'sha-new', detachedAt },
      },
    },
  ] as never);

  assert.equal(claims.get('slot-shared')?.length, 2);

  // Either claim matching is enough. Keeping only the last one written made the
  // earlier claim unmatchable even when it described the actual checkout.
  for (const headSha of ['sha-old', 'sha-new']) {
    assert.equal(
      isDispatchStaleBranch(
        slot({ slot: 'slot-shared', branch: 'HEAD', headSha }),
        undefined,
        claims,
      ),
      false,
      `claim ${headSha} should match`,
    );
  }
  // A third, unrelated commit still scores stale.
  assert.equal(
    isDispatchStaleBranch(
      slot({ slot: 'slot-shared', branch: 'HEAD', headSha: 'sha-unrelated' }),
      undefined,
      claims,
    ),
    true,
  );
});

test('a re-homed park keeps its detached-HEAD exemption on the slot it left', () => {
  const detachedAt = '2026-09-05T00:00:00.000Z';
  // A restore moved this run to `new-home`, so both `run.slotId` and the
  // record's `slotId` name it now. The detached HEAD did NOT move: it is still
  // sitting in `old-home`, whose branch ref the park preserved.
  const claims = parkPreservedSlotIds([
    {
      id: 'run-rehomed',
      slotId: 'new-home',
      park: {
        version: 1,
        operationId: 'op',
        previewId: 'preview',
        runId: 'run-rehomed',
        generation: 1,
        machine: 'macwork',
        slotId: 'new-home',
        mode: 'release',
        phase: 'resources-restoring',
        slotDisposition: 'freed',
        prePauseStatus: 'blocked',
        prePauseCurrentStep: { index: 1, name: 'human-gate', status: 'running' },
        resourceManifest: { capturedAt: detachedAt, resources: [], capabilityLeases: [] },
        recoveryHandle: null,
        preservedWorkspace: { branch: 'w/rehomed', headSha: 'sha-rehomed', detachedAt },
        rehome: {
          fromSlotId: 'old-home',
          toSlotId: 'new-home',
          at: detachedAt,
          reason: 'taken',
        },
        errors: [],
        residuals: { runner: 'stopped', resources: [] },
        createdAt: detachedAt,
        updatedAt: detachedAt,
      },
    },
  ] as never);
  // Keying on the run would move the exemption to a slot that is not detached
  // and strip it from the one that is — so dispatch would carry the stale
  // penalty on `old-home` and suppress it on a `new-home` nobody detached.
  assert.deepEqual(
    [...claims.keys()],
    ['old-home'],
    'the exemption stays where the detach physically happened',
  );
  assert.deepEqual(claims.get('old-home'), [{ runId: 'run-rehomed', headSha: 'sha-rehomed' }]);
});

test('a failed completion gate retains its owner id without claiming a released slot', () => {
  const run = {
    id: 'completion-owner',
    slotId: 'retained-slot',
    status: 'failed' as const,
    steps: [
      { name: 'complete', status: 'failed' as const, outputs: { gatePrerequisiteRefusal: {} } },
    ],
  };
  assert.equal(
    activeRunSlotIds([run]).has(run.slotId),
    false,
    'a released slot is not occupied by history alone',
  );
  assert.ok(activeRunIds([run]).has(run.id));
  assert.equal(activeRunSlotIds([{ ...run, status: 'done' }]).size, 0);
});

test('machine dispatch priority fills lower values first and beats a later-listed idle slot', () => {
  const overflow = { dispatchPriority: 10 };
  const slots = [
    slot({ slot: 'macwork-1', machine: 'macwork', machineDispatch: overflow }),
    slot({ slot: 'macwork-2', machine: 'macwork', machineDispatch: overflow }),
    slot({ slot: 'mini-1', machine: 'mini', machineDispatch: { dispatchPriority: 0 } }),
    slot({ slot: 'macpro-1', machine: 'macpro' }),
  ];
  assert.equal(compareDispatchPriority(slots[0]!, slots[3]!) > 0, true);
  assert.equal(compareDispatchPriority(slots[2]!, slots[3]!), 0, 'omitted ranks as 0');
  // mini and macpro tie on priority; the existing order and tie-breaks decide between them.
  assert.equal(findBestSlot(slots, 'demo-farm')?.slot, 'mini-1');
  assert.equal(findBestSlot([...slots].reverse(), 'demo-farm')?.slot, 'macpro-1');
  // Live CDP is preferred only among slots that tie on priority.
  const cdpOnOverflow = [
    slot({ slot: 'macwork-1', machine: 'macwork', machineDispatch: overflow }),
    slot({
      slot: 'mini-1',
      machine: 'mini',
      health: { ...slot({ slot: 'x' }).health, cdp: 'OFF' },
    }),
  ];
  assert.equal(findBestSlot(cdpOnOverflow, 'demo-farm')?.slot, 'mini-1');
  assert.equal(
    findBestSlot(slots.slice(0, 2), 'demo-farm')?.slot.startsWith('macwork'),
    true,
    'overflow still dispatches when it is all there is',
  );
});

test('a fleet without dispatch policies keeps the existing selection', () => {
  const slots = [slot({ slot: 'a', machine: 'macwork' }), slot({ slot: 'b', machine: 'mini' })];
  assert.equal(withMachineRunCaps(slots, undefined, false), undefined);
  assert.equal(findBestSlot(slots, 'demo-farm')?.slot, 'a');
});

test('max_concurrent_runs skips a capped machine for automatic selection; a pin is only warned', () => {
  const capped = { dispatchPriority: 10, maxConcurrentRuns: 1 };
  const fleet = [
    slot({ slot: 'macwork-1', machine: 'macwork', machineDispatch: capped }),
    slot({ slot: 'macwork-2', machine: 'macwork', machineDispatch: capped }),
    slot({ slot: 'mini-1', machine: 'mini' }),
  ];
  assert.equal(withMachineRunCaps(fleet, undefined, false), undefined, 'under the cap');

  // A busy slot of another project on the machine still counts.
  const busy = { lifecycle: 'busy', phase: 'working', agent: 'working' } as const;
  fleet[0] = { ...fleet[0]!, ...busy, project: 'other-farm' };
  const loads = withMachineRunCaps(fleet, undefined, false)!;
  assert.deepEqual([...loads.keys()], ['macwork']);
  assert.equal(loads.get('macwork')!.skipped, true);
  assert.match(loads.get('macwork')!.reason, /runs 1 of max_concurrent_runs 1/);
  assert.equal(findBestSlot(fleet, 'demo-farm', { automaticLoads: loads })?.slot, 'mini-1');
  fleet[2] = { ...fleet[2]!, ...busy };
  assert.equal(findBestSlot(fleet, 'demo-farm', { automaticLoads: loads }), null);
  assert.match(
    validateSlotForDispatch(fleet[1]!, fleet, { automaticLoads: loads }) ?? '',
    /max_concurrent_runs/,
  );

  const pinned = withMachineRunCaps(fleet, undefined, true)!;
  assert.equal(pinned.get('macwork')!.skipped, false);
  assert.equal(validateSlotForDispatch(fleet[1]!, fleet, { automaticLoads: pinned }), null);

  // An existing CPU-idle entry for the machine keeps its sample.
  const sampled = new Map([
    [
      'macwork',
      { cpuIdlePercent: 40, sampledAt: 't', threshold: 15, skipped: false, reason: 'idle' },
    ],
  ]);
  const merged = withMachineRunCaps(fleet, sampled, false)!;
  assert.equal(merged.get('macwork')!.cpuIdlePercent, 40);
  assert.equal(merged.get('macwork')!.skipped, true);
  assert.equal(sampled.get('macwork')!.skipped, false, 'the input map is not mutated');
});

test('findBestSlot skips a draining machine until its drain ends', () => {
  const slots = [slot({ slot: 'mini-1', machine: 'mini' }), slot({ slot: 'macwork-1' })];
  assert.equal(findBestSlot(slots, 'demo-farm')?.slot, 'mini-1');
  beginMachineDrain('mini', {}, undefined);
  try {
    assert.equal(findBestSlot(slots, 'demo-farm')?.slot, 'macwork-1');
  } finally {
    cancelMachineDrain('mini');
  }
  assert.equal(findBestSlot(slots, 'demo-farm')?.slot, 'mini-1');
});

test('slotScore and findBestSlot prefer matching baseSha while keeping red host dominance', () => {
  const baseA = 'ed1956497d000000000000000000000000000001';
  const baseB = '1a93b7612d000000000000000000000000000002';
  const warmPrepared = slot({
    slot: 'mini-mme-2',
    machine: 'mini',
    lastPreparedBaseSha: baseA,
    headSha: baseB,
    health: { ssh: 'LOCAL', device: 'sim:OK', devserver: 'OK', cdp: 'OFF', fixtures: 'OK' },
  });
  const coldOther = slot({
    slot: 'mini-mme-1',
    machine: 'mini',
    headSha: baseB,
    health: { ssh: 'LOCAL', device: 'sim:OK', devserver: 'OK', cdp: 'Wallet', fixtures: 'OK' },
  });
  const workspaceHeadMatch = slot({
    slot: 'macpro-mme-1',
    machine: 'macpro',
    workspace: {
      epoch: 1,
      currentRunId: null,
      cleanupRunId: null,
      handoffRunId: null,
      branch: 'main',
      headSha: baseA,
      dirtyFingerprint: 'clean',
      recoveryId: null,
      observedAt: '2027-01-02T00:00:00Z',
      localDefaultSha: baseA,
      defaultFetchedAt: null,
      remoteDefaultSha: null,
      remoteObservedAt: null,
      behind: 0,
      remoteAdvanced: false,
      publication: 'baseline',
      dirtyCount: 0,
      unpublishedCount: 0,
    },
    hostLoad: { cpuPercent: 40, memoryPercent: 40, diskPercent: 50, headroom: 'yellow' },
  });
  const redMatch = slot({
    slot: 'red-mme-1',
    machine: 'overloaded',
    lastPreparedBaseSha: baseA,
    hostLoad: { cpuPercent: 95, memoryPercent: 90, diskPercent: 90, headroom: 'red' },
  });

  // Short-prefix or full SHA match awards -80 bonus (even when CDP is OFF -> -75 vs 0).
  assert.equal(slotScore(warmPrepared, undefined, { baseSha: baseA.slice(0, 10) }), -75);
  assert.equal(slotScore(coldOther, undefined, { baseSha: baseA }), 0);
  // workspace.headSha match also awards -80 (yellow +20 - 80 = -60 < 0).
  assert.equal(slotScore(workspaceHeadMatch, undefined, { startRef: baseA }), -60);
  // Red host load remains strictly dominant (+100, no affinity bonus).
  assert.equal(slotScore(redMatch, undefined, { baseSha: baseA }), 100);
  assert.ok(
    slotScore(redMatch, undefined, { baseSha: baseA }) >
      slotScore(coldOther, undefined, { baseSha: baseA }),
  );

  // findBestSlot picks the warm baseSha slot over a live-CDP cold slot on the same machine.
  assert.equal(
    findBestSlot([coldOther, warmPrepared], 'demo-farm', { baseSha: baseA })?.slot,
    'mini-mme-2',
  );
  // Across non-red hosts with CPU load samples, warm baseSha still beats a higher-idle cold host.
  const loads = new Map([
    ['mini', { cpuIdlePercent: 88, sampledAt: 't', threshold: 15, skipped: false, reason: 'ok' }],
    ['macpro', { cpuIdlePercent: 60, sampledAt: 't', threshold: 15, skipped: false, reason: 'ok' }],
  ]);
  assert.equal(
    findBestSlot([coldOther, workspaceHeadMatch], 'demo-farm', {
      baseSha: baseA,
      automaticLoads: loads,
    })?.slot,
    'macpro-mme-1',
  );
  // Red host matching baseSha still loses to a green host on another SHA.
  assert.equal(
    findBestSlot([redMatch, coldOther], 'demo-farm', { baseSha: baseA })?.slot,
    'mini-mme-1',
  );
});
