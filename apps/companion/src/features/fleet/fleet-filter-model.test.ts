import assert from 'node:assert/strict';
import test from 'node:test';

import {
  BLIND_TRIAL_REPO_BLOCKER_PREFIX,
  isFleetMachineUnhealthy,
  type MachineHealth,
  type RunListRow,
  slotHasFleetIssue,
  type SlotStatus,
} from '@farmslot/protocol';

import { filterFleetSlots, isFleetSlotDisabled, summarizeFleetCounts } from './fleet-filter-model';

function makeSlot(overrides: Partial<SlotStatus>): SlotStatus {
  return {
    slot: 'slot-1',
    machine: 'node-a',
    platform: 'ios',
    project: 'companion',
    health: { ssh: 'LOCAL', device: 'sim:OK', devserver: 'OK', cdp: '-', fixtures: '-' },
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
  };
}

function makeRun(overrides: Partial<RunListRow>): RunListRow {
  return {
    id: 'run-1',
    familyId: 'fam-1',
    lane: 'production',
    project: 'companion',
    flowType: 'dev',
    ticketOrPr: 'PR #42',
    slotId: 'slot-1',
    branch: 'feat/fleet',
    taskFile: null,
    summary: 'Polish fleet controls',
    status: 'monitoring',
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:00.000Z',
    steps: [],
    decisions: [],
    metrics: { nudgeCount: 0, model: 'sonnet', runner: 'claude' },
    ...overrides,
  };
}

test('summarizeFleetCounts computes active total, busy, ready, issues, and disabled counts', () => {
  const slots = [
    makeSlot({ slot: 'busy-1', lifecycle: 'busy' }),
    makeSlot({ slot: 'ready-1', lifecycle: 'ready' }),
    makeSlot({ slot: 'issue-1', lifecycle: 'ready', repoBlocker: 'Dirty worktree' }),
    makeSlot({ slot: 'ready-2', lifecycle: 'ready' }),
    makeSlot({ slot: 'disabled-1', lifecycle: 'disabled', enabled: false }),
  ];

  const counts = summarizeFleetCounts(slots);
  assert.deepEqual(counts, {
    total: 4,
    busy: 1,
    ready: 3,
    issues: 1,
    disabled: 1,
  });
  assert.equal(isFleetSlotDisabled(slots[4]!), true);
  assert.equal(slotHasFleetIssue(slots[2]!), true);
  assert.equal(slotHasFleetIssue(slots[1]!), false);
});

test('cold ready slots are not issues; FAIL probes, blockers, and non-cold blocks still are', () => {
  const cold = { device: 'sim:OFF', devserver: 'OFF', cdp: 'OFF' };
  const health = (over: Partial<SlotStatus['health']>): SlotStatus['health'] => ({
    ssh: 'OK',
    device: 'sim:OK',
    devserver: 'OK',
    cdp: '-',
    fixtures: '-',
    ...over,
  });
  // The fleet refresh marks a slot with a stopped device or dev server not dispatchable.
  const coldSim = makeSlot({ slot: 'cold-sim', dispatchable: false, health: health(cold) });
  const coldEmu = makeSlot({
    slot: 'cold-emu',
    dispatchable: false,
    health: health({ device: 'emu:OFF', devserver: '-' }),
  });
  const coldDevserver = makeSlot({
    slot: 'cold-dev',
    dispatchable: false,
    health: health({ device: '-', devserver: 'OFF' }),
  });
  const failing: Array<[string, Partial<SlotStatus>]> = [
    ['sim fail', { health: health({ device: 'sim:FAIL' }) }],
    ['emu fail', { health: health({ device: 'emu:FAIL' }) }],
    ['devserver fail', { health: health({ devserver: 'FAIL' }) }],
    ['cdp fail', { health: health({ cdp: 'FAIL' }) }],
    ['ssh fail', { health: health({ ...cold, ssh: 'FAIL' }) }],
    ['repo blocker', { health: health(cold), repoBlocker: 'Dirty worktree' }],
    ['config error', { health: health(cold), configError: 'bad project.json' }],
    ['workspace error', { health: health(cold), workspaceError: 'missing' }],
    ['ghost', { health: health(cold), missingFromPool: true }],
    ['agent working', { health: health(cold), agent: 'working' }],
    ['not dispatchable while warm', { health: health({}) }],
  ];
  for (const slot of [coldSim, coldEmu, coldDevserver]) {
    assert.equal(slotHasFleetIssue(slot), false, slot.slot);
  }
  for (const [label, overrides] of failing) {
    const slot = makeSlot({ slot: label, dispatchable: false, ...overrides });
    assert.equal(slotHasFleetIssue(slot), true, label);
  }
  // A busy slot is never flagged for being undispatchable, so only its probes can flag it.
  for (const device of ['sim:FAIL', 'emu:FAIL']) {
    const busy = makeSlot({ slot: device, lifecycle: 'busy', health: health({ device }) });
    assert.equal(slotHasFleetIssue(busy), true, `busy ${device}`);
  }
  const busyDevserver = makeSlot({ lifecycle: 'busy', health: health({ devserver: 'FAIL' }) });
  assert.equal(slotHasFleetIssue(busyDevserver), true, 'busy devserver fail');
  assert.equal(slotHasFleetIssue(makeSlot({ lifecycle: 'busy', health: health(cold) })), false);
  assert.equal(summarizeFleetCounts([coldSim, coldEmu, coldDevserver]).issues, 0);
});

test('issues skip disabled slots, running blind trials, and slots on an unhealthy host', () => {
  const repoBlocker = `${BLIND_TRIAL_REPO_BLOCKER_PREFIX}run-1`;
  const slots = [
    makeSlot({
      slot: 'unmounted',
      lifecycle: 'disabled',
      enabled: false,
      repoBlocker: 'Storage unavailable: /Volumes/ext is not mounted',
    }),
    makeSlot({ slot: 'ghost', lifecycle: 'disabled', enabled: false, missingFromPool: true }),
    makeSlot({ slot: 'trial', lifecycle: 'busy', repoBlocker }),
    makeSlot({ slot: 'trial-held', lifecycle: 'held', repoBlocker }),
    makeSlot({ slot: 'trial-ready', repoBlocker }),
    makeSlot({ slot: 'low-disk-host', machine: 'node-low' }),
  ];
  const lowDisk: MachineHealth = { machine: 'node-low', online: true, headroom: 'yellow' };
  assert.equal(isFleetMachineUnhealthy(lowDisk), true, 'the host header still shows the alert');

  // Passing the hosts again must not bring their alerts back onto the slots.
  const counts = Reflect.apply(summarizeFleetCounts, undefined, [slots, [lowDisk]]);
  assert.equal(counts.issues, 3, 'the count matches what the issues filter lists');
  const options = { query: '', statusFilter: 'issues' as const, machines: [lowDisk] };
  const issues = filterFleetSlots(slots, options);
  assert.deepEqual(
    issues.visibleSlots.map((slot) => slot.slot),
    ['trial-held', 'trial-ready'],
  );
  assert.deepEqual(
    issues.disabledSlots.map((slot) => slot.slot),
    ['ghost'],
  );
});

test('filterFleetSlots collapses disabled slots by default and reveals them on toggle or query', () => {
  const busySlot = makeSlot({
    slot: 'ios-1',
    machine: 'mac-1',
    project: 'companion',
    branch: 'feat/nav',
    currentTicketOrPr: 'PR #120',
    currentRunId: 'run-120',
    lifecycle: 'busy',
  });
  const readySlot = makeSlot({
    slot: 'web-2',
    machine: 'mac-2',
    project: 'dashboard',
    branch: 'main',
    lifecycle: 'ready',
  });
  const issueSlot = makeSlot({
    slot: 'android-3',
    machine: 'mac-1',
    project: 'companion',
    lifecycle: 'ready',
    health: { ssh: 'FAIL', device: 'emu:OFF', devserver: 'OFF', cdp: '-', fixtures: '-' },
  });
  const disabledSlot = makeSlot({
    slot: 'legacy-4',
    machine: 'mac-2',
    project: 'archive',
    branch: 'old-branch',
    lifecycle: 'disabled',
    enabled: false,
  });

  const slots = [busySlot, readySlot, issueSlot, disabledSlot];
  const latestRunBySlot = new Map<string, RunListRow>([
    ['ios-1', makeRun({ id: 'run-120', summary: 'Scroll jump buttons', ticketOrPr: 'PR #120' })],
  ]);

  // Default: disabled slot is hidden & counted separately
  const defaultResult = filterFleetSlots(slots, {
    query: '',
    statusFilter: 'all',
    latestRunBySlot,
    showDisabled: false,
  });
  assert.deepEqual(
    defaultResult.visibleSlots.map((s) => s.slot),
    ['ios-1', 'web-2', 'android-3'],
  );
  assert.equal(defaultResult.hiddenDisabledCount, 1);

  // Toggling showDisabled reveals disabled slots while keeping activeSlots separated for bottom rendering
  const expandedResult = filterFleetSlots(slots, {
    query: '',
    statusFilter: 'all',
    latestRunBySlot,
    showDisabled: true,
  });
  assert.deepEqual(
    expandedResult.activeSlots.map((s) => s.slot),
    ['ios-1', 'web-2', 'android-3'],
  );
  assert.deepEqual(
    expandedResult.disabledSlots.map((s) => s.slot),
    ['legacy-4'],
  );
  assert.deepEqual(
    expandedResult.visibleSlots.map((s) => s.slot),
    ['ios-1', 'web-2', 'android-3', 'legacy-4'],
  );
  assert.equal(expandedResult.hiddenDisabledCount, 0);

  // Searching matches disabled slots too without needing toggle
  const queryDisabled = filterFleetSlots(slots, {
    query: 'LEGACY-4',
    statusFilter: 'all',
    latestRunBySlot,
    showDisabled: false,
  });
  assert.deepEqual(
    queryDisabled.visibleSlots.map((s) => s.slot),
    ['legacy-4'],
  );
  assert.equal(queryDisabled.hiddenDisabledCount, 0);

  // Searching matches contextRun title and id
  const queryRunTitle = filterFleetSlots(slots, {
    query: 'scroll jump',
    statusFilter: 'all',
    latestRunBySlot,
  });
  assert.deepEqual(
    queryRunTitle.visibleSlots.map((s) => s.slot),
    ['ios-1'],
  );

  // Status filters work accurately
  assert.deepEqual(
    filterFleetSlots(slots, { query: '', statusFilter: 'busy', latestRunBySlot }).visibleSlots.map(
      (s) => s.slot,
    ),
    ['ios-1'],
  );
  assert.deepEqual(
    filterFleetSlots(slots, { query: '', statusFilter: 'ready', latestRunBySlot }).visibleSlots.map(
      (s) => s.slot,
    ),
    ['web-2', 'android-3'],
  );
  assert.deepEqual(
    filterFleetSlots(slots, {
      query: '',
      statusFilter: 'issues',
      latestRunBySlot,
    }).visibleSlots.map((s) => s.slot),
    ['android-3'],
  );
});
