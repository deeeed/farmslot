import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import type { FleetStatus } from '@farmslot/protocol';

import type { WorkOriginator } from '../security/work-originator.js';

const testDir = mkdtempSync(path.join(os.tmpdir(), 'farmslot-graph-live-edit-test-'));
process.env.FARMSLOT_BACKLOG_FILE = path.join(testDir, 'backlog.json');
process.env.FARMSLOT_DISPATCH_QUEUE_FILE = path.join(testDir, 'queue.json');
process.env.FARMSLOT_WORK_GRAPH_DIR = path.join(testDir, 'graphs');
process.env.FARMSLOT_RUNS_DIR = path.join(testDir, 'runs');
process.env.FARMSLOT_BACKLOG_SPEC_DIR = path.join(testDir, 'specs');
process.env.FARMSLOT_POOL_DIR = path.join(testDir, 'pool');
await mkdir(process.env.FARMSLOT_POOL_DIR, { recursive: true });
await mkdir(process.env.FARMSLOT_BACKLOG_SPEC_DIR, { recursive: true });

// Stores persist asynchronously; retry while their last writes land in the temp tree.
test.after(() => rm(testDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

const operator: WorkOriginator = { kind: 'principal', principalId: 'local-admin' };
const project = 'farmslot-farm';
const fleet: FleetStatus = {
  checkedAt: '2026-01-01T00:00:00.000Z',
  slots: ['slot-a', 'slot-b'].map((slot) => ({
    slot,
    machine: 'test-machine',
    platform: 'cli',
    project,
    health: { ssh: 'LOCAL', device: '-', devserver: '-', cdp: '-', fixtures: '-' },
    branch: 'main',
    agent: 'idle',
    enabled: true,
    dispatchable: false,
    lifecycle: 'manual',
    phase: null,
    warm: false,
    taskId: null,
    taskFile: null,
    dispatchedAt: null,
    completedAt: null,
    runner: null,
    model: null,
    deviceName: null,
    taskPhase: null,
    taskStepProgress: null,
  })),
  summary: {
    total: 2,
    ready: 0,
    busy: 0,
    held: 0,
    manual: 2,
    disabled: 0,
    blocked: 0,
    warmCount: 0,
  },
};

const backlog = await import('../backlog/store.js');
const queue = await import('../backlog/dispatch-queue.js');
const runs = await import('../runs/store.js');
const fleetState = await import('../fleet/state.js');
const workGraph = await import('./store.js');
const { archiveWorkGraph } = await import('./lifecycle-dismiss.js');
const { cloneWorkGraph } = await import('./clone-graph.js');

fleetState.setCachedFleetForTests(fleet);
backlog.initBacklogStore(() => {});
workGraph.initWorkGraphStore(() => {});
await queue.loadQueue();
await backlog.loadBacklog();
await workGraph.loadWorkGraphs();
await runs.loadAllRuns();

let counter = 0;
async function readyItem(title: string, extra: { allowedSlots?: string[]; notes?: string } = {}) {
  const created = await backlog.createBacklogItem(
    { project, title, sourceKind: 'manual', flowType: 'dev', status: 'ready', ...extra },
    operator,
  );
  return created.item;
}

/** Draft plan `a -> b -> c`, each step a ready backlog item. */
async function chainPlan() {
  counter += 1;
  const { graph } = await workGraph.createWorkGraph(
    { project, title: `Live plan ${counter}` },
    operator,
  );
  const graphId = graph.graph.id;
  for (const id of ['a', 'b', 'c']) {
    const item = await readyItem(`Step ${id} ${counter}`);
    await workGraph.addWorkGraphNode({ graphId, id, backlogItemId: item.id }, operator);
  }
  for (const [fromNodeId, toNodeId] of [
    ['a', 'b'],
    ['b', 'c'],
  ] as const) {
    await workGraph.upsertWorkGraphEdge(
      { graphId, edge: { fromNodeId, toNodeId, condition: { kind: 'family-done' } } },
      operator,
    );
  }
  return graphId;
}

const graphOf = (graphId: string) => workGraph.getWorkGraph({ graphId }).graph;
const nodeOf = (graphId: string, nodeId: string) =>
  graphOf(graphId).nodes.find((node) => node.id === nodeId);
const queuedNodes = (graphId: string) =>
  queue
    .getQueueSnapshot()
    .filter((row) => row.workGraphId === graphId && row.status === 'queued')
    .map((row) => row.workNodeId);

/** Hands step `a` to a worker the way the dispatcher does. */
async function startStepA(graphId: string) {
  const row = queue
    .getQueueSnapshot()
    .find((item) => item.workGraphId === graphId && item.workNodeId === 'a');
  assert.ok(row);
  const run = runs.createRun({
    flowType: 'dev',
    project,
    ticketOrPr: row.ticketOrPr,
    backlogItemId: row.backlogItemId,
    workGraphId: graphId,
    workNodeId: 'a',
  });
  await backlog.markBacklogRunStarted(row, run);
  queue.removeQueueItemInternal(row.id, 'test-start');
  runs.updateRun(run.id, { status: 'monitoring', slotId: 'slot-a' });
  await workGraph.schedulerTick({ graphId });
  assert.equal(nodeOf(graphId, 'a')?.status, 'running');
  return run;
}

test('a live plan adds and unlinks steps that have not started while a step keeps running', async () => {
  const graphId = await chainPlan();
  await workGraph.activateWorkGraph({ graphId }, operator);
  const run = await startStepA(graphId);

  const added = await readyItem(`Late step ${counter}`);
  const afterAdd = await workGraph.addWorkGraphNode(
    { graphId, id: 'late', backlogItemId: added.id },
    operator,
  );
  assert.equal(afterAdd.graph.nodes.find((node) => node.id === 'late')?.status, 'queued');
  assert.deepEqual(queuedNodes(graphId), ['late']);

  const second = nodeOf(graphId, 'b')!.backlogItemId!;
  const afterRemove = await workGraph.removeWorkGraphNode({ graphId, nodeId: 'b' }, operator);
  assert.deepEqual(
    afterRemove.graph.nodes.map((node) => node.id),
    ['a', 'c', 'late'],
  );
  assert.equal(afterRemove.graph.edges.length, 0);
  assert.equal(backlog.getBacklogItemSnapshot(second)?.workGraphId, undefined);
  // `c` only waited for `b`, so the same call hands it to the queue.
  assert.ok(queuedNodes(graphId).includes('c'));
  assert.equal(nodeOf(graphId, 'a')?.status, 'running');
  assert.equal(runs.getRun(run.id)?.status, 'monitoring');
});

const waitFor = (graphId: string, fromNodeId: string, toNodeId: string) =>
  workGraph.upsertWorkGraphEdge(
    { graphId, edge: { fromNodeId, toNodeId, condition: { kind: 'family-done' } } },
    operator,
  );

test('linking a queued step takes it out of the queue until the new upstream is done', async () => {
  const graphId = await chainPlan();
  await workGraph.activateWorkGraph({ graphId }, operator);
  const run = await startStepA(graphId);
  const added = await readyItem(`Late step ${counter}`);
  await workGraph.addWorkGraphNode({ graphId, id: 'late', backlogItemId: added.id }, operator);
  assert.deepEqual(queuedNodes(graphId), ['late']);
  await waitFor(graphId, 'a', 'late');
  assert.deepEqual(queuedNodes(graphId), []);
  assert.equal(nodeOf(graphId, 'late')?.status, 'waiting');
  assert.equal(backlog.getBacklogItemSnapshot(added.id)?.status, 'ready');
  assert.notEqual(graphOf(graphId).graph.status, 'needs-attention');
  assert.equal(nodeOf(graphId, 'a')?.status, 'running');
  await workGraph.removeWorkGraphEdge({ graphId, fromNodeId: 'a', toNodeId: 'late' }, operator);
  assert.deepEqual(queuedNodes(graphId), ['late']);
  assert.equal(runs.getRun(run.id)?.status, 'monitoring');
});

test('linking a ready step that the plan does not start by itself only makes it wait', async () => {
  const graphId = await chainPlan();
  await workGraph.activateWorkGraph({ graphId }, operator);
  await startStepA(graphId);
  const held = await readyItem(`Held step ${counter}`);
  await backlog.updateBacklogItem({ itemId: held.id, autoDispatch: false }, operator);
  await workGraph.addWorkGraphNode({ graphId, id: 'held', backlogItemId: held.id }, operator);
  assert.equal(nodeOf(graphId, 'held')?.status, 'ready');
  await waitFor(graphId, 'a', 'held');
  assert.equal(nodeOf(graphId, 'held')?.status, 'waiting');
  assert.notEqual(graphOf(graphId).graph.status, 'needs-attention');
});

test('a step whose run was just created refuses a new start link before the next tick', async () => {
  const graphId = await chainPlan();
  await workGraph.activateWorkGraph({ graphId }, operator);
  const row = queue.getQueueSnapshot().find((item) => item.workGraphId === graphId);
  assert.ok(row);
  runs.createRun({
    flowType: 'dev',
    project,
    ticketOrPr: row.ticketOrPr,
    backlogItemId: row.backlogItemId,
    workGraphId: graphId,
    workNodeId: 'a',
  });
  assert.equal(nodeOf(graphId, 'a')?.status, 'queued');
  const other = await readyItem(`Gate ${counter}`);
  await workGraph.pauseWorkGraph({ graphId }, operator);
  await workGraph.addWorkGraphNode({ graphId, id: 'gate', backlogItemId: other.id }, operator);
  await assert.rejects(waitFor(graphId, 'gate', 'a'), /already running/);
  await assert.rejects(
    workGraph.removeWorkGraphNode({ graphId, nodeId: 'a' }, operator),
    /already started/,
  );
});

test('queued steps and steps that failed to queue can still leave a live plan', async () => {
  const graphId = await chainPlan();
  await workGraph.activateWorkGraph({ graphId }, operator);
  const first = nodeOf(graphId, 'a')?.backlogItemId;
  assert.ok(first);
  await workGraph.removeWorkGraphNode({ graphId, nodeId: 'a' }, operator);
  assert.equal(nodeOf(graphId, 'a'), undefined);
  assert.equal(backlog.getBacklogItemSnapshot(first)?.status, 'ready');
  assert.deepEqual(queuedNodes(graphId), ['b']);

  const { item } = await backlog.createBacklogItem(
    { project, title: `Not ready ${counter}`, sourceKind: 'manual', flowType: 'dev' },
    operator,
  );
  await workGraph.addWorkGraphNode({ graphId, id: 'early', backlogItemId: item.id }, operator);
  assert.equal(graphOf(graphId).graph.status, 'needs-attention');
  await workGraph.removeWorkGraphNode({ graphId, nodeId: 'early' }, operator);
  assert.notEqual(graphOf(graphId).graph.status, 'needs-attention');
});

test('a step whose dispatch was refused can still leave a live plan', async () => {
  const graphId = await chainPlan();
  await workGraph.activateWorkGraph({ graphId }, operator);
  const row = queue.getQueueSnapshot().find((item) => item.workGraphId === graphId);
  assert.ok(row?.backlogItemId);
  queue.mutateQueueItemForTests(row.id, (item) => {
    item.status = 'cancelled';
  });
  await backlog.markBacklogItemNeedsAttention({
    itemId: row.backlogItemId,
    reason: 'owner changed',
    clearQueueLink: true,
  });
  await workGraph.removeWorkGraphNode({ graphId, nodeId: 'a' }, operator);
  assert.equal(nodeOf(graphId, 'a'), undefined);
  assert.equal(
    queue.getQueueSnapshot().some((item) => item.id === row.id),
    false,
  );
});

test('running steps cannot be removed or given a new start link', async () => {
  const graphId = await chainPlan();
  await workGraph.activateWorkGraph({ graphId }, operator);
  const run = await startStepA(graphId);
  await assert.rejects(
    workGraph.removeWorkGraphNode({ graphId, nodeId: 'a' }, operator),
    /already started/,
  );
  const other = await readyItem(`Other ${counter}`);
  await workGraph.addWorkGraphNode({ graphId, id: 'other', backlogItemId: other.id }, operator);
  const link = {
    graphId,
    edge: {
      fromNodeId: 'other',
      toNodeId: 'a',
      condition: { kind: 'family-done' as const },
    },
  };
  await assert.rejects(workGraph.upsertWorkGraphEdge(link, operator), /already running/);
  assert.equal(graphOf(graphId).edges.length, 2);
  assert.equal(nodeOf(graphId, 'a')?.status, 'running');
  assert.equal(runs.getRun(run.id)?.status, 'monitoring');
});

test('a paused plan stays paused and dispatches nothing while its steps are edited', async () => {
  const graphId = await chainPlan();
  await workGraph.activateWorkGraph({ graphId }, operator);
  await workGraph.pauseWorkGraph({ graphId }, operator);
  const before = queuedNodes(graphId);
  const item = await readyItem(`Paused step ${counter}`);
  await workGraph.addWorkGraphNode({ graphId, id: 'extra', backlogItemId: item.id }, operator);
  await workGraph.removeWorkGraphNode({ graphId, nodeId: 'b' }, operator);
  assert.equal(graphOf(graphId).graph.status, 'paused');
  assert.equal(nodeOf(graphId, 'extra')?.status, 'waiting');
  assert.deepEqual(queuedNodes(graphId), before);
});

test('reordering a lane leaves a running step on its slot', async () => {
  const graphId = await chainPlan();
  await workGraph.activateWorkGraph({ graphId }, operator);
  await startStepA(graphId);
  await assert.rejects(
    workGraph.reorderWorkGraphLane(
      { graphId, slotId: 'slot-b', orderedNodeIds: ['b', 'a'] },
      operator,
    ),
    /already running/,
  );
  assert.equal(nodeOf(graphId, 'b')?.pinnedSlotId, undefined);
  await workGraph.reorderWorkGraphLane(
    { graphId, slotId: 'slot-b', orderedNodeIds: ['c', 'b'] },
    operator,
  );
  await workGraph.reorderWorkGraphLane(
    { graphId, slotId: null, orderedNodeIds: ['c', 'a'] },
    operator,
  );
  assert.equal(nodeOf(graphId, 'a')?.laneOrder, undefined);
  assert.equal(nodeOf(graphId, 'b')?.pinnedSlotId, 'slot-b');
  assert.equal(nodeOf(graphId, 'c')?.pinnedSlotId, undefined);
});

test('settled and archived plans refuse new steps and point at the clone', async () => {
  const graphId = await chainPlan();
  await archiveWorkGraph({ graphId }, operator);
  const item = await readyItem(`Refused ${counter}`);
  await assert.rejects(
    workGraph.addWorkGraphNode({ graphId, backlogItemId: item.id }, operator),
    /clone it into a new draft/,
  );
  await assert.rejects(
    workGraph.addWorkGraphNodesBatch({ graphId, items: [{ backlogItemId: item.id }] }, operator),
    /clone it into a new draft/,
  );
});

test('clone rebuilds an archived plan as an editable draft with its own items', async () => {
  const graphId = await chainPlan();
  await workGraph.reorderWorkGraphLane(
    { graphId, slotId: 'slot-a', orderedNodeIds: ['b', 'c'] },
    operator,
  );
  await workGraph.addWorkGraphNode(
    {
      graphId,
      id: 'ref',
      reference: { kind: 'manual', title: 'Outside work', ref: 'outside', status: 'pending' },
    },
    operator,
  );
  await workGraph.activateWorkGraph({ graphId }, operator);
  const run = await startStepA(graphId);
  runs.updateRun(run.id, { status: 'done' });
  await archiveWorkGraph({ graphId }, operator);
  const source = structuredClone(graphOf(graphId));

  const cloned = await cloneWorkGraph({ graphId }, operator);
  const draft = cloned.graph;
  assert.equal(draft.graph.status, 'planning');
  assert.equal(draft.graph.title, `${source.graph.title} (copy)`);
  assert.deepEqual(cloned.notices, []);
  assert.deepEqual(
    draft.nodes.map((node) => [node.id, node.status, node.pinnedSlotId, node.latestRunId]),
    [
      ['a', 'planned', undefined, undefined],
      ['b', 'planned', 'slot-a', undefined],
      ['c', 'planned', 'slot-a', undefined],
      ['ref', 'planned', undefined, undefined],
    ],
  );
  assert.deepEqual(
    draft.edges.map((edge) => [edge.fromNodeId, edge.toNodeId, edge.status, edge.evidence]),
    [
      ['a', 'b', 'pending', undefined],
      ['b', 'c', 'pending', undefined],
    ],
  );
  for (const node of draft.nodes.filter((candidate) => candidate.backlogItemId)) {
    const original = source.nodes.find((candidate) => candidate.id === node.id)!;
    assert.notEqual(node.backlogItemId, original.backlogItemId);
    const copy = backlog.getBacklogItemSnapshot(node.backlogItemId!)!;
    const old = backlog.getBacklogItemSnapshot(original.backlogItemId!)!;
    assert.equal(copy.title, old.title);
    assert.notEqual(copy.sourceRef, old.sourceRef);
    assert.equal(copy.status, 'ready');
    assert.equal(copy.workGraphId, draft.graph.id);
    assert.equal(copy.runId, undefined);
  }
  assert.deepEqual(graphOf(graphId), source);
  assert.deepEqual(queuedNodes(draft.graph.id), []);

  // The same plan can be cloned twice, and the draft is a normal editable plan.
  const again = await cloneWorkGraph({ graphId, title: 'Second try' }, operator);
  assert.notEqual(again.graph.graph.id, draft.graph.id);
  assert.equal(again.graph.graph.title, 'Second try');
  await workGraph.removeWorkGraphNode({ graphId: draft.graph.id, nodeId: 'a' }, operator);
  await workGraph.activateWorkGraph({ graphId: draft.graph.id }, operator);
  assert.deepEqual(queuedNodes(draft.graph.id), ['b']);
});

test('graph steps and their clones hand their own domain and run policies to run.create', async () => {
  const graphId = await chainPlan();
  const reviewSequence = [
    { runner: 'codex', model: 'gpt-6-astra', effort: 'high', mode: 'cold' as const },
  ];
  const shape = {
    domain: 'trading',
    allowedSlots: ['slot-b'],
    completionPolicy: 'hold-for-promotion' as const,
    reviewSequence,
  };
  await backlog.updateBacklogItem(
    { itemId: nodeOf(graphId, 'a')!.backlogItemId!, mode: 'autonomous', ...shape },
    operator,
  );
  await backlog.updateBacklogItem(
    { itemId: nodeOf(graphId, 'b')!.backlogItemId!, domain: 'earn' },
    operator,
  );
  const dispatched = (id: string) => {
    const row = queue
      .getQueueSnapshot()
      .find((item) => item.workGraphId === id && item.status === 'queued');
    assert.equal(row?.workNodeId, 'a');
    const { domain, allowedSlots, completionPolicy, ...request } = queue.queuedRunCreateParams(
      row,
      'sandboxed',
    );
    return { domain, allowedSlots, completionPolicy, reviewSequence: request.reviewSequence };
  };
  await workGraph.activateWorkGraph({ graphId }, operator);
  assert.deepEqual(dispatched(graphId), shape);

  await archiveWorkGraph({ graphId }, operator);
  const { graph: copy } = await cloneWorkGraph({ graphId }, operator);
  const domains = copy.nodes.map(
    (node) => backlog.getBacklogItemSnapshot(node.backlogItemId!)?.domain,
  );
  assert.deepEqual(domains, ['trading', 'earn', undefined]);
  await workGraph.activateWorkGraph({ graphId: copy.graph.id }, operator);
  assert.deepEqual(dispatched(copy.graph.id), shape);
});

test('clone reports steps it skips or unpins and refuses a live plan', async () => {
  const graphId = await chainPlan();
  await assert.rejects(cloneWorkGraph({ graphId }, operator), /can be edited directly/);
  await workGraph.reorderWorkGraphLane(
    { graphId, slotId: 'slot-b', orderedNodeIds: ['a'] },
    operator,
  );
  await archiveWorkGraph({ graphId }, operator);
  const lost = nodeOf(graphId, 'b')!.backlogItemId!;
  await backlog.detachBacklogItemFromWorkNode({ itemId: lost, graphId, nodeId: 'b' }, operator);
  await backlog.deleteBacklogItem(lost);
  fleetState.setCachedFleetForTests({ ...fleet, slots: fleet.slots.slice(0, 1) });
  try {
    const cloned = await cloneWorkGraph({ graphId }, operator);
    assert.deepEqual(
      cloned.notices.map((notice) => [notice.nodeId, notice.kind]),
      [
        ['a', 'unpinned'],
        ['b', 'skipped'],
      ],
    );
    assert.deepEqual(
      cloned.graph.nodes.map((node) => [node.id, node.pinnedSlotId]),
      [
        ['a', undefined],
        ['c', undefined],
      ],
    );
    assert.deepEqual(cloned.graph.edges, []);
  } finally {
    fleetState.setCachedFleetForTests(fleet);
  }
});

test('a clone keeps a step whose spec file is gone and reports it as not ready', async () => {
  const graphId = await chainPlan();
  const specPath = path.join(testDir, 'specs', 'gone.md');
  await writeFile(specPath, '## Acceptance Criteria\n\n- Present\n');
  for (const nodeId of ['a', 'b']) {
    await backlog.updateBacklogItem({ itemId: nodeOf(graphId, nodeId)!.backlogItemId!, specPath });
  }
  backlog.mutateBacklogItemForTests(nodeOf(graphId, 'b')!.backlogItemId!, (item) => {
    item.status = 'candidate';
  });
  await archiveWorkGraph({ graphId }, operator);
  await rm(specPath);
  const cloned = await cloneWorkGraph({ graphId }, operator);
  assert.deepEqual(
    cloned.notices.map((notice) => [notice.nodeId, notice.kind]),
    [
      ['a', 'not-ready'],
      ['b', 'not-ready'],
    ],
  );
  const copied = cloned.graph.nodes.find((node) => node.id === 'a')!.backlogItemId!;
  assert.equal(backlog.getBacklogItemSnapshot(copied)?.status, 'candidate');
});

test('a clone that fails part way leaves no items or draft behind', async () => {
  const graphId = await chainPlan();
  const last = nodeOf(graphId, 'c')!.backlogItemId!;
  backlog.mutateBacklogItemForTests(last, (item) => {
    item.title = ' ';
  });
  await archiveWorkGraph({ graphId }, operator);
  const items = backlog.listBacklogItemSnapshots().length;
  const graphs = workGraph.listWorkGraphs({ includeArchived: true }).graphs.length;
  await assert.rejects(cloneWorkGraph({ graphId }, operator), /title is required/);
  assert.equal(backlog.listBacklogItemSnapshots().length, items);
  assert.equal(workGraph.listWorkGraphs({ includeArchived: true }).graphs.length, graphs);
});
