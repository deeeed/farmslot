import assert from 'node:assert/strict';
import test from 'node:test';

import {
  BLIND_TRIAL_REPO_BLOCKER_PREFIX,
  DISK_GB,
  isFleetMachineUnhealthy,
  type MachineHealth,
  type SlotStatus,
} from '@farmslot/protocol';

import { litText } from '../../testing/lit-text.js';

import {
  computeFleetStatusCounts,
  matchesFleetSearch,
  matchesFleetStatusFilter,
  renderFleetStatusFilterBar,
} from './fleet-status-filter.js';

function slot(overrides: Partial<SlotStatus> = {}): SlotStatus {
  return {
    slot: 'local-demo-1',
    machine: 'local',
    platform: 'web',
    project: 'demo',
    branch: 'main',
    enabled: true,
    dispatchable: true,
    lifecycle: 'ready',
    phase: null,
    warm: true,
    agent: 'idle',
    taskId: null,
    taskFile: null,
    currentRunId: null,
    dispatchedAt: null,
    completedAt: null,
    runner: 'claude',
    model: 'sonnet',
    deviceName: null,
    taskPhase: null,
    taskStepProgress: null,
    health: { ssh: 'LOCAL', device: '-', devserver: 'OK', cdp: '-', fixtures: 'OK' },
    ...overrides,
  };
}

test('computeFleetStatusCounts and matchesFleetStatusFilter categorize ready, active, manual, and attention slots cleanly', () => {
  const ready = slot({ slot: 's-ready' });
  const active = slot({ slot: 's-active', lifecycle: 'busy', phase: 'working', agent: 'working' });
  const manual = slot({
    slot: 's-manual',
    lifecycle: 'held',
    phase: null,
    manualReservation: {
      sessionId: 'sess-123',
      executionNodeId: 'local',
      claimedAt: '2026-12-07T09:00:00.000Z',
    },
  });
  const orphanHeld = slot({ slot: 's-held', lifecycle: 'held', phase: 'occupied' });
  const unhealthy = slot({
    slot: 's-fail',
    lifecycle: 'ready',
    health: { ssh: 'FAIL', device: '-', devserver: 'OK', cdp: '-', fixtures: 'OK' },
  });
  const decisionWaiting = slot({ slot: 's-dec', lifecycle: 'busy', phase: 'review-gate' });

  const all = [ready, active, manual, orphanHeld, unhealthy, decisionWaiting];
  const decisions = new Map<string, number>([['s-dec', 1]]);

  const counts = computeFleetStatusCounts(all, decisions);
  assert.deepEqual(counts, {
    all: 6,
    active: 2,
    ready: 1,
    manual: 1,
    attention: 3,
  });

  // Manual slot is in Manual, NOT in Ready or Attention
  assert.equal(matchesFleetStatusFilter(manual, 'manual'), true);
  assert.equal(matchesFleetStatusFilter(manual, 'ready'), false);
  assert.equal(matchesFleetStatusFilter(manual, 'attention'), false);

  // Orphan held and SSH-failed slots are in Attention, NOT in Ready
  assert.equal(matchesFleetStatusFilter(orphanHeld, 'attention'), true);
  assert.equal(matchesFleetStatusFilter(unhealthy, 'attention'), true);
  assert.equal(matchesFleetStatusFilter(unhealthy, 'ready'), false);
  assert.equal(matchesFleetStatusFilter(decisionWaiting, 'attention', 1), true);
});

test('Attention skips cold OFF slots and flags FAIL probes and ghosts like Companion', () => {
  const health = (over: Partial<SlotStatus['health']>): SlotStatus['health'] => ({
    ssh: 'OK',
    device: 'sim:OK',
    devserver: 'OK',
    cdp: '-',
    fixtures: 'OK',
    ...over,
  });
  const cold = [
    slot({
      slot: 'cold-sim',
      dispatchable: false,
      health: health({ device: 'sim:OFF', devserver: 'OFF', cdp: 'OFF' }),
    }),
    slot({ slot: 'cold-emu', dispatchable: false, health: health({ device: 'emu:OFF' }) }),
  ];
  for (const s of cold) assert.equal(matchesFleetStatusFilter(s, 'attention'), false, s.slot);

  const failing: Array<[string, Partial<SlotStatus>]> = [
    ['sim fail', { health: health({ device: 'sim:FAIL' }) }],
    ['emu fail', { health: health({ device: 'emu:FAIL' }) }],
    ['devserver fail', { health: health({ devserver: 'FAIL' }) }],
    ['cdp fail', { health: health({ cdp: 'FAIL' }) }],
    ['ghost', { missingFromPool: true }],
    ['workspace error', { workspaceError: 'missing' }],
  ];
  for (const [label, overrides] of failing) {
    assert.equal(
      matchesFleetStatusFilter(slot({ slot: label, ...overrides }), 'attention'),
      true,
      label,
    );
  }

  assert.equal(computeFleetStatusCounts(cold).attention, 0);

  // Ready but undispatchable while warm: something other than coldness blocks it.
  const blocked = slot({ slot: 'blocked', dispatchable: false, health: health({}) });
  assert.equal(matchesFleetStatusFilter(blocked, 'attention'), true);
});

test('Attention skips disabled slots, running blind trials, and slots on an unhealthy host', () => {
  const attention = (over: Partial<SlotStatus>, decisions = 0) =>
    matchesFleetStatusFilter(slot(over), 'attention', decisions);
  const storage = 'Storage unavailable: /Volumes/ext is not mounted';
  const prHealth = { pr: 7, conflict: true, ciFailed: 1 } as SlotStatus['prHealth'];

  for (const off of [{ lifecycle: 'disabled' as const }, { enabled: false }]) {
    const label = JSON.stringify(off);
    assert.equal(attention({ ...off, repoBlocker: storage }), false, label);
    assert.equal(attention({ ...off, prHealth }), false, `${label} with PR trouble`);
    assert.equal(attention({ ...off, missingFromPool: true }), true, `${label} ghost`);
    assert.equal(attention({ ...off, repoBlocker: storage }, 1), true, `${label} decision`);
  }
  assert.equal(attention({ lifecycle: 'held', enabled: false }), false, 'held but disabled');

  const repoBlocker = `${BLIND_TRIAL_REPO_BLOCKER_PREFIX}run-1`;
  assert.equal(attention({ lifecycle: 'busy', repoBlocker }), false, 'running trial');
  assert.equal(attention({ lifecycle: 'held', repoBlocker }), true, 'held leftover');
  assert.equal(attention({ lifecycle: 'ready', repoBlocker }), true, 'ready leftover');
  assert.equal(attention({ lifecycle: 'busy', repoBlocker: 'Dirty worktree' }), true);
  assert.equal(attention({ prHealth }), true, 'enabled slot with PR trouble');

  // The host header carries the disk alert; the host's slots stay out of Attention.
  const lowDisk: MachineHealth = {
    machine: 'local',
    online: true,
    headroom: 'yellow',
    system: {
      cpuPercent: 10,
      memoryPercent: 10,
      memoryUsedGb: 1,
      memoryTotalGb: 10,
      diskPercent: 80,
      loadAvg1: 0,
      loadAvg5: 0,
      collectedAt: '2026-12-21T00:00:00.000Z',
      diskFreeBytes: 40 * DISK_GB,
      diskTotalBytes: 200 * DISK_GB,
    },
  };
  assert.equal(isFleetMachineUnhealthy(lowDisk), true);
  const onLowDisk = [slot({ machine: lowDisk.machine })];
  // Passing the host again must not bring its alert back onto the slot.
  const counts = Reflect.apply(computeFleetStatusCounts, undefined, [
    onLowDisk,
    undefined,
    new Map([[lowDisk.machine, lowDisk]]),
  ]);
  assert.equal(counts.attention, 0);
});

test('matchesFleetSearch matches slot id, project, machine, branch, taskId, and manual reservation metadata', () => {
  const s = slot({
    slot: 'macpro-web-2',
    machine: 'macpro',
    project: 'storefront',
    branch: 'feat/checkout-fix',
    taskId: 'SHOP-42',
    manualReservation: {
      sessionId: 'sess-xyz-99',
      executionNodeId: 'macpro',
      claimedAt: '2026-12-07T09:00:00.000Z',
      note: 'perf bisect',
    },
  });

  for (const term of [
    'macpro-web',
    'storefront',
    'checkout-fix',
    'SHOP-42',
    'sess-xyz',
    'bisect',
  ]) {
    assert.equal(matchesFleetSearch(s, term), true, `expected search match for ${term}`);
  }
  assert.equal(matchesFleetSearch(s, 'unrelated-project'), false);
});

test('renderFleetStatusFilterBar renders all five status chips with live counts and active aria-pressed', () => {
  const text = litText(
    renderFleetStatusFilterBar({
      active: 'manual',
      counts: { all: 8, active: 2, ready: 3, manual: 1, attention: 2 },
      onChange: () => {},
    }),
  ).replace(/\s+/g, ' ');

  for (const chip of ['all', 'active', 'ready', 'manual', 'attention']) {
    assert.match(text, new RegExp(`fleet-status-filter-${chip}`));
  }
  const plain = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  assert.match(plain, /All 8/);
  assert.match(plain, /Active 2/);
  assert.match(plain, /Ready 3/);
  assert.match(plain, /Manual 1/);
  assert.match(plain, /Attention 2/);
  assert.match(text, /data-testid="fleet-status-filter-manual" aria-pressed=true/);
});
