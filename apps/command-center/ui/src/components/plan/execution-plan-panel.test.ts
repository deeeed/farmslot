import assert from 'node:assert/strict';
import test from 'node:test';

import type { QueueItem, RunListRow, SlotStatus } from '@farmslot/protocol';

import {
  EXECUTION_PLAN_TABS,
  filterMultiplexerInputs,
  formatElapsedCompact,
  formatSpendUsd,
  OVERNIGHT_MODE_STORAGE_KEY,
  parkedCategoryLabel,
  parseOvernightModePreference,
  resolveExecutionPlanTabFromRoute,
  restoreTriggerLabel,
  serializeOvernightModePreference,
} from './execution-plan-model.js';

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
    ticketOrPr: 'ACME-10',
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
    ticketOrPr: 'ACME-20',
    priority: 10,
    createdAt: '2026-12-04T20:00:00.000Z',
    status: 'queued',
    ...overrides,
  };
}

test('execution plan exposes Queue | Graph | Ideas tabs and resolves legacy and direct routes', () => {
  assert.deepEqual(
    EXECUTION_PLAN_TABS.map((tab) => tab.id),
    ['queue', 'graph', 'ideas'],
  );
  assert.equal(resolveExecutionPlanTabFromRoute('plan', ''), 'queue');
  assert.equal(resolveExecutionPlanTabFromRoute('plan', 'tab=graph'), 'graph');
  assert.equal(resolveExecutionPlanTabFromRoute('plan', 'tab=ideas'), 'ideas');
  assert.equal(resolveExecutionPlanTabFromRoute('plan', 'tab=unknown'), 'queue');
  assert.equal(resolveExecutionPlanTabFromRoute('backlog', ''), 'queue');
  assert.equal(resolveExecutionPlanTabFromRoute('work-graphs', ''), 'graph');
  assert.equal(resolveExecutionPlanTabFromRoute('roadmap', ''), 'ideas');
});

test('overnight mode preference round-trips cleanly via canonical localStorage key', () => {
  assert.equal(OVERNIGHT_MODE_STORAGE_KEY, 'farmslot:plan-overnight-mode');
  assert.equal(parseOvernightModePreference(null), false);
  assert.equal(parseOvernightModePreference('0'), false);
  assert.equal(parseOvernightModePreference('1'), true);
  assert.equal(parseOvernightModePreference('true'), true);
  assert.equal(serializeOvernightModePreference(true), '1');
  assert.equal(serializeOvernightModePreference(false), '0');
});

test('filterMultiplexerInputs applies global project and machine filters consistently', () => {
  const slots = [
    makeSlot({ slot: 's1', project: 'acme-mobile', machine: 'laptop-1' }),
    makeSlot({ slot: 's2', project: 'acme-web', machine: 'workstation-2' }),
  ];
  const runs = [
    makeRun({ id: 'r1', project: 'acme-mobile', slotId: 's1' }),
    makeRun({ id: 'r2', project: 'acme-web', slotId: 's2' }),
  ];
  const queueItems = [
    makeQueue({ id: 'q1', project: 'acme-mobile', slotId: 's1' }),
    makeQueue({ id: 'q2', project: 'acme-web', slotId: 's2' }),
  ];

  const filtered = filterMultiplexerInputs({
    slots,
    runs,
    queueItems,
    globalFilters: { projects: ['acme-mobile'], machines: ['laptop-1'] },
  });

  assert.deepEqual(
    filtered.slots.map((s) => s.slot),
    ['s1'],
  );
  assert.deepEqual(
    filtered.runs.map((r) => r.id),
    ['r1'],
  );
  assert.deepEqual(
    filtered.queueItems.map((q) => q.id),
    ['q1'],
  );
});

test('execution plan formatters produce concise human-readable labels', () => {
  assert.equal(formatElapsedCompact(null), '');
  assert.equal(formatElapsedCompact(15_000), '<1m');
  assert.equal(formatElapsedCompact(14 * 60_000), '14m');
  assert.equal(formatElapsedCompact(125 * 60_000), '2h 05m');

  assert.equal(formatSpendUsd(0), '$0.00');
  assert.equal(formatSpendUsd(3.1), '$3.10');

  assert.equal(restoreTriggerLabel('ci-failed'), 'CI failed');
  assert.equal(restoreTriggerLabel('decision-resolved'), 'Decision resolved');
  assert.equal(restoreTriggerLabel('review-feedback'), 'Review feedback');
  assert.equal(restoreTriggerLabel(null), 'Restore');

  assert.equal(parkedCategoryLabel('detachedCiWatch'), 'Detached CI');
  assert.equal(parkedCategoryLabel('needsDecision'), 'Needs Decision');
  assert.equal(parkedCategoryLabel('paused'), 'Paused');
});
