import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import type { BacklogItem, RunListRow, SlotStatus, WorkGraphProjection } from '@farmslot/protocol';
import { Methods, WORK_GRAPH_ERROR_CODES } from '@farmslot/protocol';

import { litText } from '../../testing/lit-text.js';

interface RecordedRpcCall {
  method: string;
  params: unknown;
}

if (typeof globalThis.location === 'undefined') {
  Object.defineProperty(globalThis, 'location', {
    value: { hash: '#plan?tab=graph' },
    writable: true,
    configurable: true,
  });
}

const recordedCalls: RecordedRpcCall[] = [];
let rpcHandler: (method: string, params: unknown) => Promise<unknown> = async () => ({});

mock.module('../../gateway-client.js', {
  namedExports: {
    gateway: {
      connectionEpoch: 1,
      connectionState: 'connected',
      request: async (method: string, params?: unknown) => {
        recordedCalls.push({ method, params });
        return rpcHandler(method, params);
      },
      subscribe: () => () => undefined,
    },
  },
});

mock.module('../../resource-cache.js', {
  namedExports: {
    getResourceCache: () => null,
    getResourceWorkspaceAccess: () => 'farm',
    getResourceWorkspaceKey: () => 'ws://test',
    subscribeResourceCache: () => () => undefined,
  },
});

mock.module('../../state.js', {
  namedExports: {
    backlogQuery: { method: Methods.BACKLOG_LIST },
    getState: () => ({
      fleet: null,
      runs: [],
      globalFilters: { projects: [], machines: [] },
    }),
    queueQuery: { method: Methods.DISPATCH_QUEUE_LIST },
    subscribe: () => () => undefined,
    workGraphsQuery: { method: Methods.WORK_GRAPH_LIST },
  },
});

mock.module('../shared/dispatch-config-editor.js', { namedExports: {} });
mock.module('../shared/linked-run-summary.js', { namedExports: {} });
mock.module('../shared/slot-choice-row.js', { namedExports: {} });
mock.module('../shared/slot-choice-list.js', { namedExports: {} });

const { WorkGraphPanel } = await import('./work-graph-panel.js');
const { WorkGraphDismissController } = await import('./work-graph-dismiss-actions.js');
const { WorkGraphStepRemovalController } = await import('./work-graph-step-removal.js');
const { gateway } = await import('../../gateway-client.js');
const { parseQuickDropInput } = await import('./quick-drop-parser.js');

const testHost = {
  addController: () => undefined,
  removeController: () => undefined,
  requestUpdate: () => undefined,
  updateComplete: Promise.resolve(true),
};

const NOW = '2026-12-08T10:00:00.000Z';

function makeSlot(slot: string, project = 'acme-app'): SlotStatus {
  return {
    slot,
    machine: 'laptop-1',
    platform: 'mac',
    project,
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

function makeGraph(): WorkGraphProjection {
  return {
    graph: {
      id: 'wg-live',
      version: 1,
      project: 'acme-app',
      title: 'Overnight Train',
      source: { kind: 'manual' },
      status: 'active',
      defaultFailurePolicy: 'isolate',
      scheduler: {},
      createdAt: NOW,
      updatedAt: NOW,
    },
    nodes: [
      {
        id: 'n-1',
        graphId: 'wg-live',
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
        graphId: 'wg-live',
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
        graphId: 'wg-live',
        kind: 'backlog',
        backlogItemId: 'b-3',
        status: 'ready',
        waitingOn: [],
        updatedAt: NOW,
      },
    ],
    edges: [
      {
        id: 'we-1',
        graphId: 'wg-live',
        fromNodeId: 'n-1',
        toNodeId: 'n-2',
        condition: { kind: 'family-done', outcome: 'success' },
        blocks: 'start',
        required: true,
        status: 'pending',
        unlock: { kind: 'enqueue' },
      },
    ],
    gates: [],
    ledger: [],
  };
}

function createPanelFixture(overrides: Record<string, unknown> = {}) {
  const readyQuery = {
    ready: true,
    state: { status: 'ready', data: null },
    requireReady: () => undefined,
  };
  const panel = Object.create(WorkGraphPanel.prototype) as Record<string, unknown>;
  const graph = makeGraph();
  const backlogItems = [
    makeBacklog({ id: 'b-1', title: 'Core API', sourceRef: 'PROJ-101', priority: 10 }),
    makeBacklog({
      id: 'b-2',
      title: 'UI Wiring',
      sourceRef: 'PROJ-102',
      priority: 20,
      flowType: 'fix-bug',
    }),
    makeBacklog({
      id: 'b-3',
      title: 'PR Review Sweep',
      sourceRef: 'PROJ-103',
      priority: 30,
      flowType: 'review-pr',
    }),
  ];
  const fields: Record<string, unknown> = {
    demoGraphs: [graph],
    demoBacklogItems: backlogItems,
    demoRuns: [] as RunListRow[],
    graphs: [],
    backlogItems: [],
    queueItems: [],
    runs: [],
    slots: [makeSlot('slot-1'), makeSlot('slot-2')],
    globalFilters: { projects: [], machines: [] },
    configBusyItemId: '',
    configError: '',
    configModalItemId: '',
    configProjectConfigs: [],
    configTemplateOptions: {},
    configTemplateOptionsError: {},
    configTemplateOptionsLoading: {},
    selectedProject: '',
    selectedGraphId: 'wg-live',
    selectedNodeKey: 'wg-live:n-2',
    viewMode: 'swimlanes',
    sortKey: 'updated',
    sortDirection: 'desc',
    fullBoard: false,
    runPanelOpen: false,
    split: { narrow: false },
    quickDropOpen: false,
    quickDropInput: '',
    quickDropProject: 'acme-app',
    quickDropFlow: 'fix-bug',
    quickDropSlotId: '',
    quickDropBusy: false,
    quickDropError: '',
    quickDropNotice: '',
    draggingNodeId: '',
    dragOverLaneId: '',
    stackTargetNodeId: '',
    quickEdgeNodeId: '',
    quickEdgeUpstreamId: '',
    quickEdgePreset: 'stack',
    edgeDraftUpstreamId: '',
    edgeDraftPreset: 'stack',
    mutationBusy: false,
    mutationError: '',
    schedulerBusyKey: '',
    schedulerMessage: '',
    schedulerError: '',
    graphQuery: readyQuery,
    backlogQuery: readyQuery,
    queueQuery: readyQuery,
    stepRemoval: new WorkGraphStepRemovalController(
      testHost,
      (graphId, nodeId) =>
        void (Reflect.get(panel, 'removeStep') as (g: string, n: string) => Promise<void>).call(
          panel,
          graphId,
          nodeId,
        ),
    ),
    ...overrides,
  };
  for (const [key, value] of Object.entries(fields)) {
    Object.defineProperty(panel, key, { value, writable: true, configurable: true });
  }
  return panel;
}

function renderPanel(panel: Record<string, unknown>): string {
  return litText((Reflect.get(panel, 'render') as (this: unknown) => unknown).call(panel));
}

test('Swimlanes view renders physical slots, Auto lane, parked tray, and toggles cleanly to DAG view', () => {
  const parkedRun: RunListRow = {
    id: 'run-ci-9',
    familyId: 'run-ci-9',
    lane: 'production',
    flowType: 'dev',
    status: 'monitoring',
    project: 'acme-app',
    ticketOrPr: 'PROJ-99',
    summary: 'Multiplexed PR Watch',
    slotId: null,
    prNumber: 77,
    branch: 'feat/ci-watch',
    taskFile: null,
    steps: [],
    decisions: [],
    metrics: { nudgeCount: 0, model: 'sonnet', runner: 'claude' },
    detachedCiWatch: true,
    park: {
      version: 1,
      operationId: 'op-ci-9',
      previewId: 'prev-ci-9',
      runId: 'run-ci-9',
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
      detachedCiWatch: true,
      errors: [],
      residuals: { runner: 'stopped', resources: [] },
      createdAt: NOW,
      updatedAt: NOW,
    },
    createdAt: NOW,
    updatedAt: NOW,
  };

  const panel = createPanelFixture({ demoRuns: [parkedRun], viewMode: 'swimlanes' });
  const swimlanesMarkup = renderPanel(panel);
  assert.match(swimlanesMarkup, /data-testid="?work-graph-swimlanes"?/);
  assert.match(swimlanesMarkup, /data-testid="?swimlane-lane-slot-1"?/);
  assert.match(swimlanesMarkup, /data-testid="?swimlane-lane-slot-2"?/);
  assert.match(swimlanesMarkup, /data-testid="?swimlane-lane-auto"?/);
  assert.match(swimlanesMarkup, /Auto \/ Any Eligible Slot/);
  assert.match(swimlanesMarkup, /data-testid="?swimlanes-parked-tray"?/);
  assert.match(swimlanesMarkup, /Multiplexed PR Watch/);
  assert.match(swimlanesMarkup, /Detached CI Watch/);
  assert.match(swimlanesMarkup, /data-testid="?work-graph-edge-controls"?/);

  panel.viewMode = 'dag';
  const dagMarkup = renderPanel(panel);
  assert.match(dagMarkup, /data-testid="work-graph-dag"/);
  assert.match(dagMarkup, /data-testid="work-graph-edge-controls"/);
});

test('Quick Drop drawer previews bulk tickets and submits workGraph.addNodesBatch RPC', async () => {
  recordedCalls.length = 0;
  const graph = makeGraph();
  rpcHandler = async (method, params) => {
    assert.equal(method, Methods.WORK_GRAPH_ADD_NODES_BATCH);
    const payload = params as { graphId: string; items: unknown[] };
    assert.equal(payload.graphId, 'wg-live');
    assert.equal(payload.items.length, 3);
    return { graph, createdNodeIds: ['wn-a', 'wn-b', 'wn-c'] };
  };

  const panel = createPanelFixture({
    quickDropOpen: true,
    quickDropInput: 'PROJ-201, PROJ-202\nhttps://github.com/acme/app/pull/55',
    quickDropFlow: 'fix-bug',
    quickDropSlotId: 'slot-2',
  });
  const markup = renderPanel(panel);
  assert.match(markup, /data-testid="work-graph-quick-drop-drawer"/);
  assert.match(markup, /Parsed items \(3\)/);
  assert.match(markup, /PROJ-201/);
  assert.match(markup, /PR #55 \(acme\/app\)/);

  const parsed = parseQuickDropInput(panel.quickDropInput as string);
  const submitQuickDrop = Reflect.get(panel, 'submitQuickDrop') as (
    this: unknown,
    g: WorkGraphProjection,
    items: typeof parsed.items,
  ) => Promise<void>;
  await submitQuickDrop.call(panel, graph, parsed.items);

  assert.equal(recordedCalls.length, 1);
  assert.equal(recordedCalls[0]!.method, Methods.WORK_GRAPH_ADD_NODES_BATCH);
  assert.deepEqual(recordedCalls[0]!.params, {
    graphId: 'wg-live',
    items: [
      {
        kind: 'backlog',
        pinnedSlotId: 'slot-2',
        laneOrder: 30,
        createBacklog: {
          project: 'acme-app',
          title: 'PROJ-201',
          sourceKind: 'jira',
          sourceRef: 'PROJ-201',
          flowType: 'fix-bug',
          status: 'ready',
        },
      },
      {
        kind: 'backlog',
        pinnedSlotId: 'slot-2',
        laneOrder: 40,
        createBacklog: {
          project: 'acme-app',
          title: 'PROJ-202',
          sourceKind: 'jira',
          sourceRef: 'PROJ-202',
          flowType: 'fix-bug',
          status: 'ready',
        },
      },
      {
        kind: 'backlog',
        pinnedSlotId: 'slot-2',
        laneOrder: 50,
        createBacklog: {
          project: 'acme-app',
          title: 'PR #55 (acme/app)',
          sourceKind: 'github',
          sourceRef: 'acme/app#55',
          sourceUrl: 'https://github.com/acme/app/pull/55',
          flowType: 'fix-bug',
          status: 'ready',
        },
      },
    ],
  });
  assert.equal(panel.quickDropInput, '');
  assert.match(String(panel.quickDropNotice), /Added 3 item\(s\)/);
});

test('Swimlanes reorder and slot pinning invoke workGraph.reorderLane with exact lane payloads', async () => {
  recordedCalls.length = 0;
  const graph = makeGraph();
  rpcHandler = async () => ({ graph, slotId: 'slot-1', orderedNodeIds: ['n-2', 'n-1'] });

  const panel = createPanelFixture();
  const reorderLane = Reflect.get(panel, 'reorderLane') as (
    this: unknown,
    g: WorkGraphProjection,
    slotId: string | null,
    orderedNodeIds: string[],
  ) => Promise<void>;

  // Reorder left <-> right within slot-1
  await reorderLane.call(panel, graph, 'slot-1', ['n-2', 'n-1']);
  // Unpin back to Auto (slotId: null)
  await reorderLane.call(panel, graph, null, ['n-3', 'n-1']);

  assert.equal(recordedCalls.length, 2);
  assert.deepEqual(recordedCalls[0], {
    method: Methods.WORK_GRAPH_REORDER_LANE,
    params: { graphId: 'wg-live', slotId: 'slot-1', orderedNodeIds: ['n-2', 'n-1'] },
  });
  assert.deepEqual(recordedCalls[1], {
    method: Methods.WORK_GRAPH_REORDER_LANE,
    params: { graphId: 'wg-live', slotId: null, orderedNodeIds: ['n-3', 'n-1'] },
  });
});

test('Stack drop, edge toggle, edge removal, and cycle errors wire workGraph.upsertEdge and removeEdge', async () => {
  recordedCalls.length = 0;
  const graph = makeGraph();
  rpcHandler = async (method, params) => {
    if (method === Methods.WORK_GRAPH_UPSERT_EDGE) {
      const p = params as { edge: { fromNodeId: string; toNodeId: string } };
      if (p.edge.fromNodeId === 'n-2' && p.edge.toNodeId === 'n-1') {
        throw Object.assign(new Error('Work graph contains a cycle: n-2 -> n-1'), {
          code: WORK_GRAPH_ERROR_CODES.CYCLE,
        });
      }
      return { graph, edge: graph.edges[0], created: true };
    }
    return { graph };
  };

  const panel = createPanelFixture();
  const upsertEdge = Reflect.get(panel, 'upsertEdge') as (
    this: unknown,
    g: WorkGraphProjection,
    fromId: string,
    toId: string,
    preset: 'stack' | 'after' | 'merge' | 'rebase',
    edgeId?: string,
  ) => Promise<void>;
  const removeEdge = Reflect.get(panel, 'removeEdge') as (
    this: unknown,
    g: WorkGraphProjection,
    edge: WorkGraphProjection['edges'][number],
  ) => Promise<void>;

  // 1. Drop n-3 onto n-2 stack dropzone -> upsertEdge stacked PR via drag handler
  panel.draggingNodeId = 'n-3';
  const handleStackDrop = Reflect.get(panel, 'handleSwimlaneStackDrop') as (
    this: unknown,
    g: WorkGraphProjection,
    targetId: string,
    event: DragEvent,
  ) => void;
  handleStackDrop.call(panel, graph, 'n-2', {
    preventDefault: () => undefined,
  } as DragEvent);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(recordedCalls[0], {
    method: Methods.WORK_GRAPH_UPSERT_EDGE,
    params: {
      graphId: 'wg-live',
      edge: {
        fromNodeId: 'n-2',
        toNodeId: 'n-3',
        required: true,
        condition: { kind: 'published', trigger: 'pr-opened' },
        blocks: 'start',
        unlock: { kind: 'enqueue' },
      },
    },
  });

  // 2. Toggle existing edge we-1 to merge
  await upsertEdge.call(panel, graph, 'n-1', 'n-2', 'merge', 'we-1');
  assert.deepEqual(recordedCalls[1], {
    method: Methods.WORK_GRAPH_UPSERT_EDGE,
    params: {
      graphId: 'wg-live',
      edge: {
        id: 'we-1',
        fromNodeId: 'n-1',
        toNodeId: 'n-2',
        required: true,
        condition: { kind: 'merged' },
        blocks: 'start',
        unlock: { kind: 'enqueue' },
      },
    },
  });

  // 3. Remove edge we-1
  await removeEdge.call(panel, graph, graph.edges[0]!);
  assert.deepEqual(recordedCalls[2], {
    method: Methods.WORK_GRAPH_REMOVE_EDGE,
    params: { graphId: 'wg-live', edgeId: 'we-1' },
  });

  // 4. Reject cyclic edge with inline error feedback
  await upsertEdge.call(panel, graph, 'n-2', 'n-1', 'stack');
  assert.match(String(panel.mutationError), /Cycle rejected:/);
  const errorMarkup = renderPanel(panel);
  assert.match(errorMarkup, /data-testid="work-graph-mutation-error"/);
  assert.match(errorMarkup, /Cycle rejected:/);
});

test('Remove step needs two presses, then unlinks the step and clears its selection', async () => {
  recordedCalls.length = 0;
  const graph = makeGraph();
  const without = { ...graph, nodes: graph.nodes.filter((node) => node.id !== 'n-2') };
  rpcHandler = async () => ({ graph: without });
  const panel = createPanelFixture();
  assert.match(renderPanel(panel), /data-testid="?swimlane-remove-n-2"?/);
  assert.match(renderPanel(panel), /data-testid="?work-graph-remove-step"?/);

  const removal = panel.stepRemoval as InstanceType<typeof WorkGraphStepRemovalController>;
  removal.press('wg-live', 'n-2');
  assert.equal(recordedCalls.length, 0);
  assert.match(renderPanel(panel), /Click again to remove/);
  removal.press('wg-live', 'n-2');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(recordedCalls, [
    { method: Methods.WORK_GRAPH_REMOVE_NODE, params: { graphId: 'wg-live', nodeId: 'n-2' } },
  ]);
  assert.equal(panel.selectedNodeKey, '');
  assert.doesNotMatch(renderPanel(panel), /swimlane-card-n-2/);
});

test('a running step is locked on the board and a settled plan offers Clone instead of edits', () => {
  const graph = makeGraph();
  graph.nodes[1]!.status = 'running';
  const running = renderPanel(createPanelFixture({ demoGraphs: [graph] }));
  assert.match(running, /swimlane-locked-n-2/);
  assert.doesNotMatch(running, /swimlane-(remove|move-left|assign-slot)-n-2/);
  assert.match(running, /swimlane-move-left-n-1/);

  const done = makeGraph();
  done.graph.status = 'done';
  const dismiss = new WorkGraphDismissController(testHost, gateway, () => undefined);
  const settled = renderPanel(
    createPanelFixture({ demoGraphs: null, graphs: [done], dismiss, quickDropOpen: true }),
  );
  assert.match(settled, /work-graph-header-clone/);
  const live = renderPanel(createPanelFixture({ demoGraphs: null, graphs: [graph], dismiss }));
  assert.doesNotMatch(live, /work-graph-header-clone/);
});

test('Clone opens the new draft, reports changed steps and shows a refusal', async () => {
  recordedCalls.length = 0;
  const source = makeGraph();
  source.graph.status = 'archived';
  const draft = makeGraph();
  draft.graph.id = 'wg-copy';
  draft.graph.title = 'Overnight Train (copy)';
  rpcHandler = async () => ({
    graph: draft,
    sourceGraphId: 'wg-live',
    notices: [{ nodeId: 'n-9', title: 'Old task', kind: 'skipped', detail: 'gone' }],
  });
  const opened: string[] = [];
  const dismiss = new WorkGraphDismissController(
    testHost,
    gateway,
    () => undefined,
    (graph) => void opened.push(graph.graph.id),
  );
  await dismiss.clone(source);
  assert.deepEqual(recordedCalls, [
    { method: Methods.WORK_GRAPH_CLONE, params: { graphId: 'wg-live' } },
  ]);
  assert.deepEqual(opened, ['wg-copy']);
  assert.match(dismiss.notice, /"Overnight Train \(copy\)".*Old task: skipped \(gone\)/);

  rpcHandler = async () => {
    throw new Error('clone refused');
  };
  await dismiss.clone(source);
  assert.equal(dismiss.failure?.message, 'clone refused');
  assert.deepEqual(opened, ['wg-copy']);
});
