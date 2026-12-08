import assert from 'node:assert/strict';
import test from 'node:test';

import { nothing } from 'lit';

import type { QueueItem, RunListRow, SlotStatus } from '@farmslot/protocol';

import {
  nextPlanGuideOpenState,
  PLAN_GUIDE_EDGE_CHEAT_SHEET,
  PLAN_GUIDE_WORKFLOW_STEPS,
  planGuideToggleLabel,
  renderExecutionPlanGuide,
} from './execution-plan-guide.js';
import {
  AFK_MODE_STORAGE_KEY,
  EXECUTION_PLAN_TABS,
  filterMultiplexerInputs,
  formatElapsedCompact,
  formatSpendUsd,
  parkedCategoryLabel,
  parseAfkModePreference,
  resolveExecutionPlanTabFromRoute,
  restoreTriggerLabel,
  serializeAfkModePreference,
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

test('AFK mode preference round-trips cleanly via canonical localStorage key', () => {
  assert.equal(AFK_MODE_STORAGE_KEY, 'farmslot:plan-afk-mode');
  assert.equal(parseAfkModePreference(null), false);
  assert.equal(parseAfkModePreference('0'), false);
  assert.equal(parseAfkModePreference('1'), true);
  assert.equal(parseAfkModePreference('true'), true);
  assert.equal(serializeAfkModePreference(true), '1');
  assert.equal(serializeAfkModePreference(false), '0');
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

test('embedded Plan & AFK guide defaults collapsed and toggles cleanly with accurate labels', () => {
  assert.equal(planGuideToggleLabel(false), '? How Plan & AFK work');
  assert.equal(planGuideToggleLabel(true), 'Hide guide');
  assert.equal(nextPlanGuideOpenState(false), true);
  assert.equal(nextPlanGuideOpenState(true), false);

  const collapsed = renderExecutionPlanGuide({ open: false, onClose: () => undefined });
  assert.equal(collapsed, nothing);

  const expanded = renderExecutionPlanGuide({ open: true, onClose: () => undefined });
  assert.notEqual(expanded, nothing);
  const templateMarkup =
    expanded && typeof expanded === 'object' && 'strings' in expanded
      ? expanded.strings.join(' ')
      : '';
  assert.match(templateMarkup, /data-testid="plan-afk-guide"/);
  assert.match(templateMarkup, /data-testid="plan-guide-steps"/);
  assert.match(templateMarkup, /data-testid="plan-guide-edge-table"/);
  assert.match(templateMarkup, /Relationship/);
  assert.match(templateMarkup, /When child starts/);
  assert.match(templateMarkup, /Branch &amp; slot behavior/);
});

test('embedded Plan & AFK guide documents the 4-step workflow and all 4 edge semantics', () => {
  assert.deepEqual(
    PLAN_GUIDE_WORKFLOW_STEPS.map((item) => item.step),
    [1, 2, 3, 4],
  );
  assert.deepEqual(
    PLAN_GUIDE_WORKFLOW_STEPS.map((item) => item.title),
    [
      'Drop or split tickets',
      'Order slots & dependencies',
      'Enable AFK slot multiplexing',
      'Triage the morning digest',
    ],
  );
  for (const step of PLAN_GUIDE_WORKFLOW_STEPS) {
    assert.ok(step.description.length > 20);
  }

  assert.deepEqual(
    PLAN_GUIDE_EDGE_CHEAT_SHEET.map((row) => row.relationship),
    ['Stacked PR', 'After PR / Review', 'After Merge', 'After Rebase'],
  );
  assert.deepEqual(
    PLAN_GUIDE_EDGE_CHEAT_SHEET.map((row) => row.badge),
    ['↳ Stack', '→ After', '⏳ Merge', '🔀 Rebase'],
  );
  for (const row of PLAN_GUIDE_EDGE_CHEAT_SHEET) {
    assert.ok(row.whenChildStarts.length > 10);
    assert.ok(row.branchAndSlotBehavior.length > 10);
  }
});
