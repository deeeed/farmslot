import assert from 'node:assert/strict';
import test from 'node:test';

import type { MachineHealth, RunListRow, SlotStatus } from '@farmslot/protocol';

import {
  filterFleetSlots,
  fleetSlotHasIssue,
  isFleetSlotDisabled,
  summarizeFleetCounts,
} from './fleet-filter-model';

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

function makeMachine(overrides: Partial<MachineHealth>): MachineHealth {
  return {
    machine: 'node-a',
    online: true,
    headroom: 'green',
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
    makeSlot({ slot: 'issue-host', machine: 'node-bad', lifecycle: 'ready' }),
    makeSlot({ slot: 'disabled-1', lifecycle: 'disabled', enabled: false }),
  ];
  const machines = [
    makeMachine({ machine: 'node-a', online: true, headroom: 'green' }),
    makeMachine({ machine: 'node-bad', online: false, headroom: 'red' }),
  ];

  const counts = summarizeFleetCounts(slots, machines);
  assert.deepEqual(counts, {
    total: 4,
    busy: 1,
    ready: 3,
    issues: 2,
    disabled: 1,
  });
  assert.equal(isFleetSlotDisabled(slots[4]!), true);
  assert.equal(fleetSlotHasIssue(slots[2]!), true);
  assert.equal(fleetSlotHasIssue(slots[1]!), false);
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
