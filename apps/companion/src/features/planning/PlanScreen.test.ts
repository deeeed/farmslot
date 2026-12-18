import assert from 'node:assert/strict';
import test from 'node:test';

import {
  type BacklogItem,
  buildAfkDigest,
  buildSlotMultiplexerSummary,
  DEFAULT_EXECUTION_PLAN_TAB,
  type ParkedRunSummary,
  type QueueItem,
  resolveActiveAfkGoalGraph,
  type RoadmapItem,
  type RunListRow,
  type SlotStatus,
  viewStateParams,
  type WorkGraphProjection,
} from '@farmslot/protocol';

import {
  buildCompanionGraphOverview,
  buildPlanListItems,
  COMPANION_MAX_NODE_PILLS,
  companionParkedCategoryLabel,
  companionRestoreTriggerLabel,
  filterCompanionPlanInputs,
  formatCompanionSpend,
  PLAN_GRAPH_FIELD,
  PLAN_SEGMENTS,
  PLAN_TAB_FIELD,
  planListItemKey,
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

test('Companion PlanScreen exposes Graph | Queue | Ideas segments, defaults to Graph, and restores graph focus from URL state', () => {
  assert.equal(DEFAULT_EXECUTION_PLAN_TAB, 'graph');
  assert.deepEqual(
    PLAN_SEGMENTS.map((segment) => segment.id),
    ['graph', 'queue', 'ideas'],
  );

  // URL view-state round-trip for focused graph selection (#work-graphs?graph=wg_1 & #plan?graph=wg_1&view=dag).
  assert.equal(PLAN_TAB_FIELD.read(new URLSearchParams()), 'graph');
  assert.equal(PLAN_GRAPH_FIELD.read(new URLSearchParams()), null);
  assert.equal(PLAN_GRAPH_FIELD.read(new URLSearchParams('graph=wg_1&view=dag')), 'wg_1');
  assert.equal(PLAN_GRAPH_FIELD.read(new URLSearchParams('tab=graph&graph=wg_1')), 'wg_1');

  const written = viewStateParams(new URLSearchParams('projects=acme-mobile'), (state) => {
    state.set(PLAN_GRAPH_FIELD, 'wg_1');
  });
  assert.equal(written.get('graph'), 'wg_1');
  assert.equal(written.get('projects'), 'acme-mobile');

  const cleared = viewStateParams(written, (state) => {
    state.set(PLAN_GRAPH_FIELD, null);
  });
  assert.equal(cleared.has('graph'), false);
  assert.equal(cleared.get('projects'), 'acme-mobile');
});

test('buildCompanionGraphOverview resolves backlog titles for node pills, enforces mobile pill cap, and matches project scope', () => {
  const backlogItems: BacklogItem[] = [
    {
      id: 'bl_1',
      project: 'acme-mobile',
      title: 'Fix login spinner',
      sourceKind: 'manual',
      sourceRef: 'ACME-1',
      flowType: 'fix-bug',
      status: 'running',
      priority: 10,
      createdAt: '2026-12-05T01:00:00.000Z',
      updatedAt: '2026-12-05T02:00:00.000Z',
    },
  ];
  const makeGraph = (id: string, project: string, nodeCount: number): WorkGraphProjection => ({
    graph: {
      id,
      version: 1,
      project,
      title: `Plan ${id}`,
      source: { kind: 'manual' },
      status: 'active',
      defaultFailurePolicy: 'isolate',
      scheduler: {},
      createdAt: '2026-12-05T01:00:00.000Z',
      updatedAt: '2026-12-05T02:00:00.000Z',
    },
    nodes: Array.from({ length: nodeCount }, (_, index) =>
      index === 0
        ? {
            id: `${id}-n0`,
            graphId: id,
            kind: 'backlog' as const,
            backlogItemId: 'bl_1',
            status: 'running' as const,
            laneOrder: 0,
            waitingOn: [],
            updatedAt: '2026-12-05T02:00:00.000Z',
          }
        : {
            id: `${id}-n${index}`,
            graphId: id,
            kind: 'reference' as const,
            status: 'waiting' as const,
            laneOrder: index,
            waitingOn: [],
            updatedAt: '2026-12-05T02:00:00.000Z',
            reference: {
              kind: 'github-pr' as const,
              ref: `PR #${index}`,
              title: `Review PR #${index}`,
              status: 'pending' as const,
            },
          },
    ),
    edges: [],
    gates: [],
    ledger: [],
  });

  const overview = buildCompanionGraphOverview({
    graphs: [makeGraph('wg_mobile', 'acme-mobile', 6), makeGraph('wg_web', 'acme-web', 2)],
    selectedProjects: ['acme-mobile'],
    backlogItems,
  });

  assert.equal(overview.activeCount, 1);
  assert.equal(overview.cards.length, 1);
  const card = overview.cards[0]!;
  assert.equal(card.graph.graph.id, 'wg_mobile');
  assert.equal(card.nodePills.length, COMPANION_MAX_NODE_PILLS);
  assert.equal(card.hiddenNodeCount, 2);
  assert.equal(card.nodePills[0]?.title, 'Fix login spinner');
  assert.equal(card.nodePills[1]?.title, 'Review PR #1');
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
  const digest = buildAfkDigest({ runs: filtered.runs, nowMs });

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

test('buildPlanListItems projects sticky segment bar and typed FlashList rows across segments', () => {
  const parkedRun: ParkedRunSummary = {
    runId: 'run-parked',
    project: 'acme-mobile',
    machine: 'laptop-1',
    slotId: null,
    title: 'Parked PR review',
    status: 'needs-decision',
    category: 'needsDecision',
    detachedCiWatch: false,
    restorePending: false,
    restoreQueueItemId: null,
    restoreTrigger: null,
    prNumber: null,
    prUrl: null,
    parkedAt: '2026-12-05T04:00:00.000Z',
    generation: 1,
  };
  const summary = {
    restorePending: [makeQueue({ id: 'q-restore', kind: 'restore', restoreRunId: 'run-parked' })],
    queuedDispatches: [makeQueue({ id: 'q-normal', kind: 'dispatch' })],
    parkedRuns: {
      total: 1,
      detachedCiWatch: [],
      needsDecision: [parkedRun],
      paused: [],
      all: [parkedRun],
    },
  };

  const backlogItem = {
    id: 'bl-1',
    project: 'acme-mobile',
    title: 'Add collapsible headers',
    status: 'ready',
    createdAt: '2026-12-05T01:00:00.000Z',
    updatedAt: '2026-12-05T02:00:00.000Z',
  } as BacklogItem;

  const workGraph: WorkGraphProjection = {
    graph: {
      id: 'wg-1',
      version: 1,
      project: 'acme-mobile',
      title: 'Companion UX overhaul',
      source: { kind: 'manual' },
      status: 'active',
      defaultFailurePolicy: 'isolate',
      scheduler: {},
      createdAt: '2026-12-05T01:00:00.000Z',
      updatedAt: '2026-12-05T02:00:00.000Z',
    },
    nodes: [],
    edges: [],
    gates: [],
    ledger: [],
  };
  const graphCards = buildCompanionGraphOverview({
    graphs: [workGraph],
    selectedProjects: ['acme-mobile'],
    backlogItems: [backlogItem],
  }).cards;

  const roadmapItem: RoadmapItem = {
    id: 'rm-1',
    kind: 'roadmap-item',
    project: 'acme-mobile',
    title: '120fps scroll polish',
    stage: 'rough',
    source: { kind: 'manual' },
    body: '',
    filePath: '.roadmap/rm-1.md',
    fileHash: 'sha256:demo',
    createdAt: '2026-12-05T01:00:00.000Z',
    updatedAt: '2026-12-05T02:00:00.000Z',
  };

  const queueRows = buildPlanListItems({
    segment: 'queue',
    summary,
    backlogItems: [backlogItem],
    backlogLoading: false,
    graphCards,
    graphsLoading: false,
    roadmapItems: [roadmapItem],
    roadmapLoading: false,
  });
  assert.deepEqual(
    queueRows.map((row) => row.kind),
    [
      'segment-bar',
      'read-status',
      'section-header',
      'restore-item',
      'section-header',
      'queue-item',
      'section-header',
      'parked-run',
      'section-header',
      'backlog-item',
    ],
  );
  assert.equal(new Set(queueRows.map(planListItemKey)).size, queueRows.length);

  const graphRows = buildPlanListItems({
    segment: 'graph',
    summary,
    backlogItems: [],
    backlogLoading: false,
    graphCards,
    graphsLoading: false,
    roadmapItems: [],
    roadmapLoading: false,
  });
  assert.deepEqual(
    graphRows.map((row) => row.kind),
    ['segment-bar', 'read-status', 'work-graph'],
  );
  assert.equal(planListItemKey(graphRows[2]), 'graph:wg-1');

  const emptyIdeasRows = buildPlanListItems({
    segment: 'ideas',
    summary,
    backlogItems: [],
    backlogLoading: false,
    graphCards: [],
    graphsLoading: false,
    roadmapItems: [],
    roadmapLoading: false,
  });
  assert.deepEqual(
    emptyIdeasRows.map((row) => row.kind),
    ['segment-bar', 'read-status', 'empty'],
  );

  const loadingIdeasRows = buildPlanListItems({
    segment: 'ideas',
    summary,
    backlogItems: [],
    backlogLoading: false,
    graphCards: [],
    graphsLoading: false,
    roadmapItems: [],
    roadmapLoading: true,
  });
  assert.deepEqual(
    loadingIdeasRows.map((row) => row.kind),
    ['segment-bar', 'read-status', 'loading'],
  );
});

test('AFK state follows the gateway goal: focused graph first, else any non-archived active goal', () => {
  const graph = (
    id: string,
    goal: 'active' | 'paused' | undefined,
    status: WorkGraphProjection['graph']['status'] = 'active',
  ): WorkGraphProjection => ({
    graph: {
      id,
      version: 1,
      project: 'acme-mobile',
      title: id,
      source: { kind: 'manual' },
      status,
      defaultFailurePolicy: 'isolate',
      scheduler: {},
      createdAt: '2026-12-05T01:00:00.000Z',
      updatedAt: '2026-12-05T02:00:00.000Z',
      ...(goal
        ? {
            executionPolicy: {
              state: goal,
              maxConcurrentSlots: 1,
              waitPolicy: 'free-slot' as const,
              onFailure: 'isolate' as const,
              updatedAt: '2026-12-05T02:00:00.000Z',
            },
          }
        : {}),
    },
    nodes: [],
    edges: [],
    gates: [],
    ledger: [],
  });
  const archived = graph('archived', 'active', 'archived');
  const paused = graph('paused', 'paused');
  const active = graph('active', 'active');
  assert.equal(resolveActiveAfkGoalGraph([archived, paused, active], null)?.graph.id, 'active');
  assert.equal(resolveActiveAfkGoalGraph([archived, paused], null), undefined);
  assert.equal(resolveActiveAfkGoalGraph([paused, active], 'paused'), undefined);
  assert.equal(resolveActiveAfkGoalGraph([paused, active], 'active')?.graph.id, 'active');
});
