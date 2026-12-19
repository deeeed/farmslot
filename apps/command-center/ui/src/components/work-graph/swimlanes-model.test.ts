import assert from 'node:assert/strict';
import { test } from 'node:test';

import type {
  BacklogItem,
  MachineParkRecord,
  RunListRow,
  SlotStatus,
  WorkGraphProjection,
} from '@farmslot/protocol';
import { WORK_GRAPH_ERROR_CODES } from '@farmslot/protocol';

import {
  AUTO_SWIMLANE_ID,
  buildEdgeUpsertInput,
  buildSwimlanesBoardModel,
  computeCardMoveStep,
  computeLaneReorderPlan,
  edgeRelationPresetForEdge,
  formatGraphMutationError,
} from './swimlanes-model.js';
import { buildWorkGraphExecutionOverlay } from './work-graph-execution-overlay.js';

const NOW = '2026-12-08T10:00:00.000Z';

function makeSlot(overrides: Partial<SlotStatus> & { slot: string }): SlotStatus {
  return {
    machine: 'laptop-1',
    platform: 'mac',
    project: 'acme-app',
    health: { ssh: 'LOCAL', device: '-', devserver: 'OK', cdp: '-', fixtures: 'OK' },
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

function makeBacklog(overrides: Partial<BacklogItem> & { id: string }): BacklogItem {
  return {
    project: 'acme-app',
    title: `Task ${overrides.id}`,
    sourceKind: 'jira',
    sourceRef: overrides.id.toUpperCase(),
    flowType: 'dev',
    status: 'ready',
    priority: 10,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeRun(overrides: Partial<RunListRow> & { id: string }): RunListRow {
  return {
    familyId: overrides.id,
    lane: 'production',
    flowType: 'dev',
    status: 'monitoring',
    project: 'acme-app',
    ticketOrPr: 'PROJ-1',
    slotId: 'slot-1',
    branch: 'feat/demo',
    taskFile: null,
    steps: [],
    decisions: [],
    metrics: { nudgeCount: 0, model: 'sonnet', runner: 'claude' },
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makePark(runId: string, overrides: Partial<MachineParkRecord> = {}): MachineParkRecord {
  return {
    version: 1,
    operationId: `op-${runId}`,
    previewId: `prev-${runId}`,
    runId,
    generation: 1,
    machine: 'laptop-1',
    slotId: 'slot-1',
    mode: 'release',
    phase: 'parked',
    prePauseStatus: 'ci-watching',
    prePauseCurrentStep: null,
    resourceManifest: { capturedAt: NOW, resources: [], capabilityLeases: [] },
    recoveryHandle: null,
    slotDisposition: 'freed',
    errors: [],
    residuals: { runner: 'stopped', resources: [] },
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeGraph(overrides: Partial<WorkGraphProjection> = {}): WorkGraphProjection {
  return {
    graph: {
      id: 'wg-1',
      version: 1,
      project: 'acme-app',
      title: 'Overnight Release Train',
      source: { kind: 'manual' },
      status: 'active',
      defaultFailurePolicy: 'isolate',
      scheduler: {},
      createdAt: NOW,
      updatedAt: NOW,
    },
    nodes: [],
    edges: [],
    gates: [],
    ledger: [],
    ...overrides,
  };
}

test('groups pinned cards into physical slot lanes, unpinned into Auto, and preserves laneOrder', () => {
  const backlogItems = [
    makeBacklog({ id: 'b-1', title: 'Auth refactor', sourceRef: 'PROJ-101', priority: 20 }),
    makeBacklog({
      id: 'b-2',
      title: 'Session polish',
      sourceRef: 'PROJ-102',
      priority: 10,
      flowType: 'fix-bug',
    }),
    makeBacklog({
      id: 'b-3',
      title: 'Metrics sweep',
      sourceRef: 'PROJ-103',
      priority: 30,
      flowType: 'review-pr',
    }),
  ];
  const graph = makeGraph({
    nodes: [
      {
        id: 'n-1',
        graphId: 'wg-1',
        kind: 'backlog',
        backlogItemId: 'b-1',
        pinnedSlotId: 'slot-1',
        laneOrder: 20,
        status: 'ready',
        waitingOn: [],
        updatedAt: NOW,
      },
      {
        id: 'n-2',
        graphId: 'wg-1',
        kind: 'backlog',
        backlogItemId: 'b-2',
        pinnedSlotId: 'slot-1',
        laneOrder: 10,
        status: 'waiting',
        waitingOn: [{ kind: 'upstream', detail: 'Waiting on PROJ-101' }],
        updatedAt: NOW,
      },
      {
        id: 'n-3',
        graphId: 'wg-1',
        kind: 'backlog',
        backlogItemId: 'b-3',
        status: 'ready',
        waitingOn: [],
        updatedAt: NOW,
      },
      {
        id: 'n-ref',
        graphId: 'wg-1',
        kind: 'reference',
        reference: { kind: 'manual', ref: 'EXT-1', title: 'Design signoff', status: 'pending' },
        status: 'waiting',
        waitingOn: [],
        updatedAt: NOW,
      },
    ],
    edges: [
      {
        id: 'e-1',
        graphId: 'wg-1',
        fromNodeId: 'n-1',
        toNodeId: 'n-2',
        condition: { kind: 'published', trigger: 'pr-opened' },
        blocks: 'start',
        required: true,
        status: 'pending',
        unlock: { kind: 'enqueue' },
      },
    ],
  });
  const slots = [
    makeSlot({ slot: 'slot-1' }),
    makeSlot({ slot: 'slot-2' }),
    makeSlot({ slot: 'other-slot', project: 'other-project' }),
  ];
  const overlay = buildWorkGraphExecutionOverlay({
    graph,
    backlogItems,
    queueItems: [],
    runs: [],
    slots,
  });

  const board = buildSwimlanesBoardModel({ graph, overlay, backlogItems, runs: [], slots });
  assert.deepEqual(board.eligibleSlotIds, ['slot-1', 'slot-2']);
  assert.deepEqual(
    board.lanes.map((lane) => lane.id),
    ['slot-1', 'slot-2', AUTO_SWIMLANE_ID],
  );

  // slot-1 cards ordered by laneOrder ascending: n-2 (10) then n-1 (20)
  assert.deepEqual(
    board.lanes[0]!.cards.map((card) => card.nodeId),
    ['n-2', 'n-1'],
  );
  assert.equal(board.lanes[0]!.cards[0]!.flowType, 'fix-bug');
  assert.match(board.lanes[0]!.cards[0]!.primaryDependencyLabel, /^↳ Stack /);

  // Auto lane contains unpinned backlog item and non-draggable reference node
  assert.deepEqual(
    board.lanes[2]!.cards.map((card) => ({ id: card.nodeId, draggable: card.draggable })),
    [
      { id: 'n-3', draggable: true },
      { id: 'n-ref', draggable: false },
    ],
  );
});

test('computeLaneReorderPlan and computeCardMoveStep handle intra-lane reorder, cross-lane pinning, and Auto unpinning', () => {
  const backlogItems = [
    makeBacklog({ id: 'b-1', priority: 10 }),
    makeBacklog({ id: 'b-2', priority: 20 }),
    makeBacklog({ id: 'b-3', priority: 30 }),
  ];
  const graph = makeGraph({
    nodes: [
      {
        id: 'n-1',
        graphId: 'wg-1',
        kind: 'backlog',
        backlogItemId: 'b-1',
        pinnedSlotId: 'slot-1',
        laneOrder: 10,
        status: 'ready',
        waitingOn: [],
        updatedAt: NOW,
      },
      {
        id: 'n-2',
        graphId: 'wg-1',
        kind: 'backlog',
        backlogItemId: 'b-2',
        pinnedSlotId: 'slot-1',
        laneOrder: 20,
        status: 'ready',
        waitingOn: [],
        updatedAt: NOW,
      },
      {
        id: 'n-3',
        graphId: 'wg-1',
        kind: 'backlog',
        backlogItemId: 'b-3',
        status: 'ready',
        waitingOn: [],
        updatedAt: NOW,
      },
    ],
  });
  const slots = [makeSlot({ slot: 'slot-1' }), makeSlot({ slot: 'slot-2' })];
  const overlay = buildWorkGraphExecutionOverlay({
    graph,
    backlogItems,
    queueItems: [],
    runs: [],
    slots,
  });
  const board = buildSwimlanesBoardModel({ graph, overlay, backlogItems, runs: [], slots });

  // Move n-2 left ahead of n-1 in slot-1
  const stepLeft = computeCardMoveStep({ lane: board.lanes[0]!, nodeId: 'n-2', direction: 'left' });
  assert.deepEqual(stepLeft, { slotId: 'slot-1', orderedNodeIds: ['n-2', 'n-1'], changed: true });

  // No-op moving first item left
  const noOpLeft = computeCardMoveStep({ lane: board.lanes[0]!, nodeId: 'n-1', direction: 'left' });
  assert.equal(noOpLeft.changed, false);

  // Drag n-3 from Auto into slot-1 at index 1
  const pinToSlot1 = computeLaneReorderPlan({
    lanes: board.lanes,
    draggedNodeId: 'n-3',
    targetSlotId: 'slot-1',
    targetIndex: 1,
  });
  assert.deepEqual(pinToSlot1, {
    slotId: 'slot-1',
    orderedNodeIds: ['n-1', 'n-3', 'n-2'],
    changed: true,
  });

  // Drag n-1 from slot-1 back to Auto (slotId: null)
  const unpinToAuto = computeLaneReorderPlan({
    lanes: board.lanes,
    draggedNodeId: 'n-1',
    targetSlotId: null,
  });
  assert.deepEqual(unpinToAuto, {
    slotId: null,
    orderedNodeIds: ['n-3', 'n-1'],
    changed: true,
  });
});

test('parked tray collects Detached CI watch and Restore queued runs holding 0 slots while filtering terminal and other-project runs', () => {
  const backlogItems = [makeBacklog({ id: 'b-1', title: 'Checkout PR', sourceRef: 'PROJ-10' })];
  const graph = makeGraph({
    nodes: [
      {
        id: 'n-1',
        graphId: 'wg-1',
        kind: 'backlog',
        backlogItemId: 'b-1',
        latestRunId: 'run-ci',
        status: 'running',
        waitingOn: [],
        updatedAt: NOW,
      },
    ],
  });
  const runs: RunListRow[] = [
    makeRun({
      id: 'run-ci',
      backlogItemId: 'b-1',
      workGraphId: 'wg-1',
      workNodeId: 'n-1',
      slotId: null,
      prNumber: 412,
      detachedCiWatch: true,
      park: makePark('run-ci', { detachedCiWatch: true }),
    }),
    makeRun({
      id: 'run-restore',
      ticketOrPr: 'PROJ-11',
      summary: 'Follow-up restore',
      slotId: null,
      prNumber: 413,
      park: makePark('run-restore', { restorePending: true }),
    }),
    makeRun({
      id: 'run-done',
      status: 'done',
      detachedCiWatch: true,
    }),
    makeRun({
      id: 'run-other-project',
      project: 'unrelated-repo',
      detachedCiWatch: true,
    }),
  ];
  const slots = [makeSlot({ slot: 'slot-1' })];
  const overlay = buildWorkGraphExecutionOverlay({
    graph,
    backlogItems,
    queueItems: [],
    runs,
    slots,
  });
  const board = buildSwimlanesBoardModel({ graph, overlay, backlogItems, runs, slots });

  assert.equal(board.parkedTray.length, 2);
  assert.deepEqual(
    board.parkedTray.map((entry) => ({
      runId: entry.runId,
      statusLabel: entry.statusLabel,
      tone: entry.tone,
      prNumber: entry.prNumber,
    })),
    [
      { runId: 'run-ci', statusLabel: 'Detached CI Watch', tone: 'ci', prNumber: 412 },
      { runId: 'run-restore', statusLabel: 'Restore queued', tone: 'restore', prNumber: 413 },
    ],
  );
  // Node n-1 card shows Parked · 0 slots lifecycle badge
  const autoCard = board.lanes[1]!.cards[0]!;
  assert.deepEqual(autoCard.lifecycleBadge, { label: 'Parked · 0 slots', tone: 'parked' });
});

test('reorder keeps running cards in place and counts drop positions without them', () => {
  const card = (nodeId: string, draggable = true) => ({ nodeId, draggable });
  const lane = (slotId: string, cards: ReturnType<typeof card>[]) => ({ slotId, cards });
  const lanes = [
    lane('slot-1', [card('running', false), card('a'), card('b')]),
    lane('slot-2', [card('c')]),
  ];
  // Dropped on card "a" (index 1 in the lane, 0 among movable cards).
  assert.deepEqual(
    computeLaneReorderPlan({
      lanes,
      draggedNodeId: 'c',
      targetSlotId: 'slot-1',
      targetIndex: 1,
    }),
    { slotId: 'slot-1', orderedNodeIds: ['c', 'a', 'b'], changed: true },
  );
  assert.equal(
    computeLaneReorderPlan({ lanes, draggedNodeId: 'running', targetSlotId: 'slot-2' }).changed,
    false,
  );
});

test('edge preset builder and cycle error formatter produce canonical RPC payloads and feedback', () => {
  const stackInput = buildEdgeUpsertInput({
    graphId: 'wg-1',
    fromNodeId: 'n-1',
    toNodeId: 'n-2',
    preset: 'stack',
  });
  assert.deepEqual(stackInput.edge.condition, { kind: 'published', trigger: 'pr-opened' });
  assert.equal(stackInput.edge.blocks, 'start');
  assert.equal(
    edgeRelationPresetForEdge({
      id: 'e-1',
      graphId: 'wg-1',
      fromNodeId: 'n-1',
      toNodeId: 'n-2',
      condition: stackInput.edge.condition,
      blocks: stackInput.edge.blocks,
      required: true,
      status: 'pending',
      unlock: stackInput.edge.unlock!,
    }),
    'stack',
  );

  const rebaseInput = buildEdgeUpsertInput({
    graphId: 'wg-1',
    fromNodeId: 'n-1',
    toNodeId: 'n-2',
    preset: 'rebase',
    edgeId: 'e-existing',
  });
  assert.equal(rebaseInput.edge.id, 'e-existing');
  assert.equal(rebaseInput.edge.blocks, 'completion');
  assert.deepEqual(rebaseInput.edge.unlock, { kind: 'rebase-onto', flow: 'pr-complete' });

  const cycleErr = Object.assign(new Error('Work graph contains a cycle: n-2 -> n-1'), {
    code: WORK_GRAPH_ERROR_CODES.CYCLE,
  });
  const formatted = formatGraphMutationError(cycleErr);
  assert.equal(formatted.isCycle, true);
  assert.match(formatted.message, /Cycle rejected:/);
});
