import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildOvernightDigest,
  buildSlotMultiplexerSummary,
  type QueueItem,
  type RunListRow,
  type SlotStatus,
} from '@farmslot/protocol';

import {
  COMPANION_OVERNIGHT_MODE_KEY,
  companionParkedCategoryLabel,
  companionRestoreTriggerLabel,
  filterCompanionPlanInputs,
  formatCompanionSpend,
  parseCompanionOvernightMode,
  PLAN_SEGMENTS,
  serializeCompanionOvernightMode,
} from './plan-model';

function makeSlot(overrides: Partial<SlotStatus> & { slot: string }): SlotStatus {
  return {
    machine: 'laptop-1',
    platform: 'ios',
    project: 'acme-mobile',
    health: { ssh: 'LOCAL', device: 'sim:OK', devserver: 'OK', cdp: '-', fixtures: 'OK' },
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

function makeRun(overrides: Partial<RunListRow> & { id: string }): RunListRow {
  return {
    familyId: overrides.id,
    lane: 'production',
    flowType: 'fix-bug',
    status: 'monitoring',
    project: 'acme-mobile',
    ticketOrPr: 'ACME-1',
    slotId: 'slot-1',
    branch: 'fix/demo',
    taskFile: null,
    steps: [],
    decisions: [],
    metrics: { nudgeCount: 0, model: 'sonnet', runner: 'claude' },
    createdAt: '2026-12-04T20:00:00.000Z',
    updatedAt: '2026-12-04T20:00:00.000Z',
    ...overrides,
  };
}

function makeQueue(overrides: Partial<QueueItem> & { id: string }): QueueItem {
  return {
    flowType: 'fix-bug',
    project: 'acme-mobile',
    ticketOrPr: 'ACME-2',
    priority: 10,
    createdAt: '2026-12-04T20:00:00.000Z',
    status: 'queued',
    ...overrides,
  };
}

test('Companion PlanScreen exposes Queue | Graph | Ideas segments and overnight storage contract', () => {
  assert.deepEqual(
    PLAN_SEGMENTS.map((segment) => segment.id),
    ['queue', 'graph', 'ideas'],
  );
  assert.equal(COMPANION_OVERNIGHT_MODE_KEY, '@farmslot:planOvernightMode');
  assert.equal(parseCompanionOvernightMode(null), false);
  assert.equal(parseCompanionOvernightMode('0'), false);
  assert.equal(parseCompanionOvernightMode('1'), true);
  assert.equal(parseCompanionOvernightMode('true'), true);
  assert.equal(serializeCompanionOvernightMode(true), '1');
  assert.equal(serializeCompanionOvernightMode(false), '0');
});

test('Companion PlanScreen filters project/machine scope and projects protocol summary and digest', () => {
  const nowMs = Date.parse('2026-12-05T07:00:00.000Z');
  const filtered = filterCompanionPlanInputs({
    slots: [
      makeSlot({
        slot: 'slot-1',
        project: 'acme-mobile',
        machine: 'laptop-1',
        lifecycle: 'busy',
        agent: 'working',
        currentRunId: 'run-active',
      }),
      makeSlot({
        slot: 'slot-other',
        project: 'acme-web',
        machine: 'desktop-2',
        lifecycle: 'busy',
        agent: 'working',
      }),
    ],
    runs: [
      makeRun({
        id: 'run-active',
        project: 'acme-mobile',
        slotId: 'slot-1',
        status: 'monitoring',
        updatedAt: '2026-12-05T06:30:00.000Z',
        metrics: { nudgeCount: 0, model: 'sonnet', runner: 'claude', costEstimate: 0.75 },
      }),
      makeRun({
        id: 'run-done',
        project: 'acme-mobile',
        slotId: null,
        status: 'done',
        prNumber: 901,
        completedAt: '2026-12-05T05:00:00.000Z',
        updatedAt: '2026-12-05T05:00:00.000Z',
        metrics: { nudgeCount: 0, model: 'sonnet', runner: 'claude', costEstimate: 1.25 },
      }),
      makeRun({
        id: 'run-other',
        project: 'acme-web',
        slotId: 'slot-other',
        status: 'done',
        prNumber: 902,
        completedAt: '2026-12-05T05:00:00.000Z',
        updatedAt: '2026-12-05T05:00:00.000Z',
        metrics: { nudgeCount: 0, model: 'sonnet', runner: 'claude', costEstimate: 5.0 },
      }),
    ],
    queueItems: [
      makeQueue({
        id: 'q-restore',
        project: 'acme-mobile',
        kind: 'restore',
        restoreRunId: 'run-parked',
        restoreTrigger: 'ci-failed',
        restoreMachineId: 'laptop-1',
      }),
      makeQueue({
        id: 'q-other',
        project: 'acme-web',
        slotId: 'slot-other',
      }),
    ],
    selectedProjects: ['acme-mobile'],
    selectedMachines: ['laptop-1'],
  });

  const summary = buildSlotMultiplexerSummary({ ...filtered, nowMs });
  const digest = buildOvernightDigest({ runs: filtered.runs, nowMs });

  assert.equal(summary.activeSlots.count, 1);
  assert.equal(summary.totalEnabledSlots, 1);
  assert.equal(summary.constrainedMachine, true);
  assert.equal(summary.restorePending.length, 1);
  assert.equal(summary.queuedDispatches.length, 0);

  assert.equal(digest.hasActivity, true);
  assert.equal(digest.prsOpenedCount, 1);
  assert.equal(digest.completedCount, 1);
  assert.equal(digest.totalRecordedSpendUsd, 2.0);
  assert.equal(formatCompanionSpend(digest.totalRecordedSpendUsd), '$2.00');
  assert.equal(companionRestoreTriggerLabel('ci-failed'), 'CI failed');
  assert.equal(companionParkedCategoryLabel('detachedCiWatch'), 'Detached CI');
});
