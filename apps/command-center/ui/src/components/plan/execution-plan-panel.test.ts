import assert from 'node:assert/strict';
import test from 'node:test';

import { nothing } from 'lit';

import {
  type BacklogItem,
  type QueueItem,
  resolveActiveAfkGoalGraph,
  type RunListRow,
  SlotStatus,
  WorkGraphProjection,
} from '@farmslot/protocol';

import {
  nextPlanGuideOpenState,
  PLAN_GUIDE_EDGE_CHEAT_SHEET,
  PLAN_GUIDE_WORKFLOW_STEPS,
  planGuideToggleLabel,
  renderExecutionPlanGuide,
} from './execution-plan-guide.js';
import {
  afkGoalBarHash,
  buildMultiGraphOverview,
  DEFAULT_EXECUTION_PLAN_TAB,
  EXECUTION_PLAN_TABS,
  filterMultiplexerInputs,
  filterWorkGraphsByProjectScope,
  formatElapsedCompact,
  formatSpendUsd,
  isLiveWorkGraphStatus,
  parkedCategoryLabel,
  resolveEffectiveWorkGraphProject,
  resolveExecutionPlanTabFromRoute,
  restoreTriggerLabel,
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

test('execution plan defaults to Graph tab and honors tabless legacy backlog bookmarks', () => {
  assert.equal(DEFAULT_EXECUTION_PLAN_TAB, 'graph');
  assert.deepEqual(
    EXECUTION_PLAN_TABS.map((tab) => tab.id),
    ['graph', 'queue', 'ideas'],
  );
  assert.equal(resolveExecutionPlanTabFromRoute('plan', ''), 'graph');
  assert.equal(resolveExecutionPlanTabFromRoute('plan', 'projects=core'), 'graph');
  assert.equal(resolveExecutionPlanTabFromRoute('plan', 'graph=wg_1&view=dag'), 'graph');
  assert.equal(resolveExecutionPlanTabFromRoute('plan', 'tab=graph'), 'graph');
  assert.equal(resolveExecutionPlanTabFromRoute('plan', 'tab=queue'), 'queue');
  assert.equal(resolveExecutionPlanTabFromRoute('plan', 'tab=ideas'), 'ideas');
  assert.equal(resolveExecutionPlanTabFromRoute('plan', 'tab=unknown'), 'graph');
  assert.equal(resolveExecutionPlanTabFromRoute('plan', 'item=bl_42'), 'queue');
  assert.equal(resolveExecutionPlanTabFromRoute('plan', 'item=bl_42&mode=edit'), 'queue');
  assert.equal(resolveExecutionPlanTabFromRoute('plan', 'create=1'), 'queue');
  assert.equal(resolveExecutionPlanTabFromRoute('plan', 'backlogProject=alpha'), 'queue');
  assert.equal(resolveExecutionPlanTabFromRoute('plan', 'backlogStatus=ready'), 'queue');
  assert.equal(resolveExecutionPlanTabFromRoute('plan', 'sort=title&direction=asc'), 'queue');
});

test('buildMultiGraphOverview groups active, planning, and settled graphs with live node pills', () => {
  const mkGraph = (
    id: string,
    status: WorkGraphProjection['graph']['status'],
    updatedAt: string,
    nodes: WorkGraphProjection['nodes'],
  ): WorkGraphProjection => ({
    graph: {
      id,
      version: 1,
      project: 'farmslot-farm',
      title: `Plan ${id}`,
      source: { kind: 'manual' },
      status,
      defaultFailurePolicy: 'isolate',
      scheduler: {},
      createdAt: updatedAt,
      updatedAt,
    },
    nodes,
    edges: [],
    gates: [],
    ledger: [],
  });

  const backlogItems: BacklogItem[] = [
    {
      id: 'bl-1',
      project: 'farmslot-farm',
      title: 'Canvas overview',
      sourceKind: 'manual',
      sourceRef: 'PLAN-1',
      flowType: 'dev',
      status: 'running',
      priority: 10,
      createdAt: '2026-12-17T01:00:00.000Z',
      updatedAt: '2026-12-17T01:00:00.000Z',
    },
  ];
  const graphs = [
    mkGraph('wg_done', 'done', '2026-12-17T03:00:00.000Z', []),
    mkGraph('wg_active_2', 'waiting', '2026-12-17T02:00:00.000Z', [
      {
        id: 'n-2',
        graphId: 'wg_active_2',
        kind: 'reference',
        status: 'waiting',
        waitingOn: [],
        updatedAt: '2026-12-17T02:00:00.000Z',
        reference: { kind: 'github-pr', ref: 'PR #42', title: 'Monitor PR #42', status: 'pending' },
      },
    ]),
    mkGraph('wg_active_1', 'active', '2026-12-17T04:00:00.000Z', [
      {
        id: 'n-1',
        graphId: 'wg_active_1',
        kind: 'backlog',
        backlogItemId: 'bl-1',
        status: 'running',
        waitingOn: [],
        updatedAt: '2026-12-17T04:00:00.000Z',
      },
      {
        id: 'n-done',
        graphId: 'wg_active_1',
        kind: 'reference',
        status: 'succeeded',
        waitingOn: [],
        updatedAt: '2026-12-17T04:00:00.000Z',
        reference: { kind: 'github-pr', ref: 'PR #40', title: 'Merged base', status: 'satisfied' },
      },
    ]),
  ];

  const overview = buildMultiGraphOverview({ graphs, backlogItems });
  assert.equal(isLiveWorkGraphStatus('active'), true);
  assert.equal(isLiveWorkGraphStatus('done'), false);
  assert.equal(overview.activeCount, 2);
  assert.equal(overview.settledCount, 1);
  assert.deepEqual(
    overview.groups.map((group) => group.kind),
    ['active', 'settled'],
  );
  assert.deepEqual(
    overview.groups[0]?.cards.map((card) => card.graph.graph.id),
    ['wg_active_1', 'wg_active_2'],
  );
  const firstCard = overview.groups[0]?.cards[0];
  assert.equal(firstCard?.progressPercent, 50);
  assert.equal(firstCard?.nodePills[0]?.title, 'Canvas overview');
  assert.equal(firstCard?.nodePills[0]?.tone, 'warn');
  assert.equal(firstCard?.nodePills[1]?.tone, 'ok');
});

test('filterWorkGraphsByProjectScope keeps header Active Plans count and canvas graphs aligned under global and local filters', () => {
  const mk = (
    id: string,
    project: string,
    status: WorkGraphProjection['graph']['status'],
  ): WorkGraphProjection => ({
    graph: {
      id,
      version: 1,
      project,
      title: `Plan ${id}`,
      source: { kind: 'manual' },
      status,
      defaultFailurePolicy: 'isolate',
      scheduler: {},
      createdAt: '2026-12-17T01:00:00.000Z',
      updatedAt: '2026-12-17T02:00:00.000Z',
    },
    nodes: [],
    edges: [],
    gates: [],
    ledger: [],
  });

  const all = [
    mk('wg_a1', 'proj-a', 'active'),
    mk('wg_a2', 'proj-a', 'done'),
    mk('wg_b1', 'proj-b', 'waiting'),
    mk('wg_c1', 'proj-c', 'active'),
  ];

  const scopedGlobal = filterWorkGraphsByProjectScope(all, ['proj-a', 'proj-b']);
  assert.deepEqual(
    scopedGlobal.map((entry) => entry.graph.id),
    ['wg_a1', 'wg_a2', 'wg_b1'],
  );
  const overviewGlobal = buildMultiGraphOverview({ graphs: scopedGlobal });
  assert.equal(
    scopedGlobal.filter((entry) => isLiveWorkGraphStatus(entry.graph.status)).length,
    overviewGlobal.activeCount,
  );
  assert.equal(overviewGlobal.activeCount, 2);

  const scopedBoth = filterWorkGraphsByProjectScope(all, ['proj-a', 'proj-b'], 'proj-a');
  assert.deepEqual(
    scopedBoth.map((entry) => entry.graph.id),
    ['wg_a1', 'wg_a2'],
  );
  assert.equal(resolveEffectiveWorkGraphProject(['proj-a', 'proj-b'], 'proj-a'), 'proj-a');
  assert.equal(buildMultiGraphOverview({ graphs: scopedBoth }).activeCount, 1);

  // When global filter narrows to proj-b while local workGraphProject is stale proj-a,
  // effective local project clears to null so both header and canvas resolve to proj-b (never 0).
  assert.equal(resolveEffectiveWorkGraphProject(['proj-b'], 'proj-a'), null);
  const scopedStaleLocal = filterWorkGraphsByProjectScope(all, ['proj-b'], 'proj-a');
  assert.deepEqual(
    scopedStaleLocal.map((entry) => entry.graph.id),
    ['wg_b1'],
  );
  assert.equal(buildMultiGraphOverview({ graphs: scopedStaleLocal }).activeCount, 1);
});

test('AFK state is derived from gateway goals, focused graph first', () => {
  const at = '2026-12-18T10:00:00.000Z';
  const goalGraph = (
    id: string,
    status: WorkGraphProjection['graph']['status'],
    goalState?: 'draft' | 'active' | 'paused',
  ): WorkGraphProjection => ({
    graph: {
      id,
      version: 1,
      project: 'farmslot-farm',
      title: id,
      source: { kind: 'manual' },
      status,
      defaultFailurePolicy: 'isolate',
      scheduler: {},
      createdAt: at,
      updatedAt: at,
      ...(goalState
        ? {
            executionPolicy: {
              maxConcurrentSlots: 1,
              waitPolicy: 'free-slot',
              onFailure: 'isolate',
              state: goalState,
              updatedAt: at,
            },
          }
        : {}),
    },
    nodes: [],
    edges: [],
    gates: [],
    ledger: [],
  });
  const graphs = [
    goalGraph('archived', 'archived', 'active'),
    goalGraph('draft', 'active', 'draft'),
    goalGraph('live', 'active', 'active'),
  ];
  assert.equal(resolveActiveAfkGoalGraph(graphs, '')?.graph.id, 'live');
  assert.equal(resolveActiveAfkGoalGraph(graphs, 'draft'), undefined);
  assert.equal(resolveActiveAfkGoalGraph(graphs, 'live')?.graph.id, 'live');
  assert.equal(resolveActiveAfkGoalGraph(graphs.slice(0, 2), ''), undefined);
  assert.equal(afkGoalBarHash('live'), '#plan?tab=graph&graph=live');
  assert.equal(afkGoalBarHash(undefined), '#plan?tab=graph');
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
