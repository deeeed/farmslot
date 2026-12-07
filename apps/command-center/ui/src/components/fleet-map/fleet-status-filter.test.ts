import assert from 'node:assert/strict';
import test from 'node:test';

import type { SlotStatus } from '@farmslot/protocol';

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
