import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { FleetStatus, SlotStatus } from '@farmslot/protocol';

import { resourceRevisions } from '../resources/revisions.js';

const testDir = mkdtempSync(path.join(os.tmpdir(), 'farmslot-work-graph-test-'));
// A fresh legacy home: a migrated farm home ignores the file overrides below.
process.env.FARMSLOT_HOME = path.join(testDir, 'home');
process.env.FARMSLOT_BACKLOG_FILE = path.join(testDir, 'backlog.json');
process.env.FARMSLOT_DISPATCH_QUEUE_FILE = path.join(testDir, 'queue.json');
process.env.FARMSLOT_WORK_GRAPH_DIR = path.join(testDir, 'graphs');
process.env.FARMSLOT_RUNS_DIR = path.join(testDir, 'runs');
// Slot ownership must use the fixture fleet, never checkout/operator pool files.
process.env.FARMSLOT_POOL_DIR = path.join(testDir, 'pool');
await mkdir(process.env.FARMSLOT_POOL_DIR, { recursive: true });
await import('../runtime/mock-pty.test-support.js');
const { buildCollisionSuccessorParams } = await import('../run-engine/engine-decisions.js');

test.after(() => rm(testDir, { recursive: true, force: true }));

function testSlot(slot: string, project = 'farmslot-farm'): SlotStatus {
  return {
    slot,
    machine: 'test-machine',
    platform: 'cli',
    project,
    health: { ssh: 'OK', devserver: 'OK', device: 'OK', cdp: 'OK', fixtures: 'OK' },
    branch: 'main',
    session: slot,
    repo: '.',
    linkedWorktree: false,
    agent: 'idle',
    enabled: true,
    dispatchable: false,
    lifecycle: 'manual',
    phase: null,
    warm: false,
    taskId: null,
    taskFile: null,
    currentRunId: null,
    currentFlowType: null,
    currentTicketOrPr: null,
    currentMode: null,
    currentFamilyId: null,
    currentLane: null,
    currentVariant: null,
    dispatchedAt: null,
    completedAt: null,
    runner: null,
    model: null,
    deviceName: null,
    taskPhase: null,
    taskStepProgress: null,
    resourceRollup: 'none',
  };
}

function testFleet(): FleetStatus {
  const slots = [testSlot('macwork-ff-1'), testSlot('macwork-ff-2'), testSlot('macwork-ff-3')];
  return {
    checkedAt: '2026-01-01T00:00:00.000Z',
    slots,
    summary: {
      total: slots.length,
      ready: 0,
      busy: 0,
      held: 0,
      manual: slots.length,
      disabled: 0,
      blocked: 0,
      warmCount: 0,
    },
  };
}

async function freshStores() {
  const backlog = await import('../backlog/store.js');
  const queue = await import('../backlog/dispatch-queue.js');
  const runs = await import('../runs/store.js');
  const fleetState = await import('../fleet/state.js');
  const backlogMethods = await import('../methods/backlog.js');
  const workGraph = await import('./store.js');
  fleetState.setCachedFleetForTests(testFleet());
  // The previous test's queued writes must land before rm, or a late rename restores its rows.
  await backlog.flushBacklogForTests();
  await queue.persistQueueNow();
  await workGraph.flushWorkGraphWritesForTests();
  await rm(process.env.FARMSLOT_BACKLOG_FILE!, { force: true });
  await rm(process.env.FARMSLOT_DISPATCH_QUEUE_FILE!, { force: true });
  await rm(process.env.FARMSLOT_WORK_GRAPH_DIR!, { recursive: true, force: true });
  await rm(process.env.FARMSLOT_RUNS_DIR!, { recursive: true, force: true });
  backlog.initBacklogStore(() => {});
  queue.initDispatchQueue(
    () => {},
    async () => {},
  );
  workGraph.initWorkGraphStore(() => {});
  // Never ask real GitHub: PR numbers here name real PRs on the project repo.
  workGraph.setUpstreamObserverForTests(async () => ({
    state: 'open',
    merged: false,
    headRef: 'feat/upstream',
    sameRepo: true,
    url: 'https://github.invalid/pr',
  }));
  await queue.loadQueue();
  await backlog.loadBacklog();
  await workGraph.loadWorkGraphs();
  await runs.loadAllRuns();
  return { backlog, backlogMethods, queue, runs, workGraph };
}

async function createReadyBacklogItem(
  backlog: Awaited<ReturnType<typeof freshStores>>['backlog'],
  title: string,
  project = 'farmslot-farm',
) {
  return backlog.createBacklogItem(
    {
      project,
      title,
      sourceKind: 'manual',
      flowType: 'dev',
      status: 'ready',
    },
    { kind: 'system' },
  );
}

async function retainedRetryFixture() {
  const stores = await freshStores();
  const item = await createReadyBacklogItem(stores.backlog, 'Retained objective');
  const created = await stores.workGraph.createWorkGraph(
    { project: 'farmslot-farm', title: 'Retained plan' },
    { kind: 'system' },
  );
  const graphId = created.graph.graph.id;
  await stores.workGraph.addWorkGraphNode({ graphId, id: 'retained', backlogItemId: item.item.id });
  const liveRun = stores.runs.createRun({
    project: 'farmslot-farm',
    flowType: 'dev',
    ticketOrPr: 'Retained objective',
    mode: 'autonomous',
  });
  stores.runs.updateRun(liveRun.id, { status: 'monitoring' });
  await stores.runs.persistRunNow(stores.runs.getRun(liveRun.id)!, 'retry fixture');
  const snapshot = stores.workGraph.getWorkGraph({ graphId }).graph;
  snapshot.graph.status = 'paused';
  snapshot.nodes[0] = {
    ...snapshot.nodes[0],
    status: 'running',
    currentRootRunId: liveRun.id,
    currentFamilyId: liveRun.familyId,
    latestRunId: liveRun.id,
  };
  snapshot.gates.push({
    graphId,
    gateId: 'published',
    reason: 'Recorded approval',
    decision: 'approved',
    resolvedAt: '2026-01-01T00:00:00.000Z',
  });
  snapshot.ledger.push({
    key: 'recorded-enqueue',
    graphId,
    nodeId: 'retained',
    actionKind: 'enqueue',
    readinessVersion: 'recorded',
    status: 'completed',
    startedAt: '2026-01-01T00:00:00.000Z',
    completedAt: '2026-01-01T00:00:00.000Z',
  });
  await writeFile(
    path.join(process.env.FARMSLOT_WORK_GRAPH_DIR!, `${graphId}.json`),
    JSON.stringify(snapshot),
  );
  await stores.workGraph.loadWorkGraphs();
  return { ...stores, graphId, item, before: stores.workGraph.getWorkGraph({ graphId }).graph };
}

test('graph retry retains recorded work, one-live-graph membership and restart history', async () => {
  const { workGraph, backlog, queue, runs, graphId, item, before } = await retainedRetryFixture();
  const backlogBefore = JSON.stringify(backlog.getBacklogItemSnapshot(item.item.id));
  const runsBefore = JSON.stringify(runs.getAllRuns());
  const retried = (
    await workGraph.retryWorkGraph({ graphId, reason: '  Revise the dependency plan  ' })
  ).graph;
  assert.equal(retried.graph.status, 'planning');
  for (const field of ['nodes', 'edges', 'gates', 'ledger'] as const)
    assert.deepEqual(retried[field], before[field]);
  assert.deepEqual(retried.graph.source, before.graph.source);
  assert.deepEqual(retried.graph.scheduler, before.graph.scheduler);
  assert.equal(retried.graph.retryHistory?.[0].reason, 'Revise the dependency plan');
  assert.equal(retried.graph.retryHistory?.[0].previousStatus, 'paused');
  assert.equal(JSON.stringify(backlog.getBacklogItemSnapshot(item.item.id)), backlogBefore);
  assert.equal(JSON.stringify(runs.getAllRuns()), runsBefore);
  assert.equal(queue.getQueueSnapshot().length, 0);
  const repeated = (await workGraph.retryWorkGraph({ graphId, reason: 'Network retry' })).graph;
  assert.deepEqual(repeated, retried);
  retried.graph.retryHistory![0].reason = 'Caller mutation';
  assert.equal(
    workGraph.getWorkGraph({ graphId }).graph.graph.retryHistory![0].reason,
    'Revise the dependency plan',
  );
  await workGraph.loadWorkGraphs();
  assert.deepEqual(workGraph.getWorkGraph({ graphId }).graph, repeated);
  const other = await workGraph.createWorkGraph(
    { project: 'farmslot-farm', title: 'Other plan' },
    { kind: 'system' },
  );
  await assert.rejects(
    workGraph.addWorkGraphNode({
      graphId: other.graph.graph.id,
      id: 'duplicate',
      backlogItemId: item.item.id,
    }),
    /already.*(graph|attached)|linked/i,
  );
  await assert.rejects(
    workGraph.removeWorkGraphNode({ graphId, nodeId: 'retained' }),
    /retained execution facts/,
  );
  const added = await createReadyBacklogItem(backlog, 'New planning objective');
  await workGraph.addWorkGraphNode({ graphId, id: 'new-plan', backlogItemId: added.item.id });
  await workGraph.addWorkGraphEdge({
    graphId,
    fromNodeId: 'retained',
    toNodeId: 'new-plan',
    condition: { kind: 'family-done' },
  });
  await workGraph.removeWorkGraphNode({ graphId, nodeId: 'new-plan' });
  assert.deepEqual(workGraph.getWorkGraph({ graphId }).graph.nodes, before.nodes);
});

test('planning and paused ticks cannot dispatch or rewrite retained snapshots', async () => {
  const { workGraph, queue, graphId, before } = await retainedRetryFixture();
  await workGraph.schedulerTick({ graphId, forceEnqueue: true, operator: true });
  assert.deepEqual(workGraph.getWorkGraph({ graphId }).graph, before);
  await workGraph.retryWorkGraph({ graphId, reason: 'Plan revision' });
  const planning = workGraph.getWorkGraph({ graphId }).graph;
  await Promise.all([
    workGraph.schedulerTick({ graphId, forceEnqueue: true, operator: true }),
    workGraph.schedulerTick(),
  ]);
  assert.deepEqual(workGraph.getWorkGraph({ graphId }).graph, planning);
  assert.equal(queue.getQueueSnapshot().length, 0);
});

test('graph retry refuses scheduling and archived states and requires a reason', async () => {
  const { workGraph, graphId, before } = await retainedRetryFixture();
  await assert.rejects(workGraph.retryWorkGraph({ graphId, reason: ' ' }), /nonempty reason/);
  assert.deepEqual(workGraph.getWorkGraph({ graphId }).graph, before);
  for (const status of ['active', 'waiting', 'archived'] as const) {
    const snapshot = structuredClone(before);
    snapshot.graph.status = status;
    await writeFile(
      path.join(process.env.FARMSLOT_WORK_GRAPH_DIR!, `${graphId}.json`),
      JSON.stringify(snapshot),
    );
    await workGraph.loadWorkGraphs();
    await assert.rejects(workGraph.retryWorkGraph({ graphId, reason: 'Revise' }), /Pause|archived/);
    assert.equal(workGraph.getWorkGraph({ graphId }).graph.graph.status, status);
  }
  for (const status of ['needs-attention', 'done', 'failed'] as const) {
    const snapshot = structuredClone(before);
    snapshot.graph.status = status;
    await writeFile(
      path.join(process.env.FARMSLOT_WORK_GRAPH_DIR!, `${graphId}.json`),
      JSON.stringify(snapshot),
    );
    await workGraph.loadWorkGraphs();
    assert.equal(
      (await workGraph.retryWorkGraph({ graphId, reason: 'Revise' })).graph.graph.status,
      'planning',
    );
  }
});

test('failed retry persistence keeps the old paused state visible', async () => {
  const { workGraph, graphId, before } = await retainedRetryFixture();
  const file = path.join(process.env.FARMSLOT_WORK_GRAPH_DIR!, `${graphId}.json`);
  await rm(file);
  await mkdir(file);
  await assert.rejects(
    workGraph.retryWorkGraph({ graphId, reason: 'Revise' }),
    /EISDIR|ENOTDIR|directory/i,
  );
  assert.deepEqual(workGraph.getWorkGraph({ graphId }).graph, before);
  await rm(file, { recursive: true });
  assert.equal(
    (await workGraph.retryWorkGraph({ graphId, reason: 'Retry after storage repair' })).graph.graph
      .status,
    'planning',
  );
});

test('retry and targeted tick share the graph mutation owner; activation alone admits new work', async () => {
  const { backlog, workGraph, queue } = await freshStores();
  const item = await createReadyBacklogItem(backlog, 'Unexecuted objective');
  const created = await workGraph.createWorkGraph(
    {
      project: 'farmslot-farm',
      title: 'Retry race',
    },
    { kind: 'system' },
  );
  const graphId = created.graph.graph.id;
  await workGraph.addWorkGraphNode({ graphId, id: 'unexecuted', backlogItemId: item.item.id });
  await workGraph.pauseWorkGraph({ graphId });
  await Promise.all([
    workGraph.retryWorkGraph({ graphId, reason: 'Plan revision' }),
    workGraph.schedulerTick({ graphId, forceEnqueue: true, operator: true }),
  ]);
  assert.equal(workGraph.getWorkGraph({ graphId }).graph.graph.status, 'planning');
  assert.equal(queue.getQueueSnapshot().length, 0);
  await workGraph.activateWorkGraph({ graphId });
  await workGraph.schedulerTick({ graphId, forceEnqueue: true, operator: true });
  assert.equal(
    queue.getQueueSnapshot().filter((entry) => entry.workGraphId === graphId).length,
    1,
    JSON.stringify(workGraph.getWorkGraph({ graphId }).graph),
  );
});

test('work graph rejects cycles while authoring edges', async () => {
  const { backlog, workGraph } = await freshStores();
  const first = await createReadyBacklogItem(backlog, 'First graph task');
  const second = await createReadyBacklogItem(backlog, 'Second graph task');
  const graph = await workGraph.createWorkGraph(
    { project: 'farmslot-farm', title: 'Cycle graph' },
    { kind: 'system' },
  );
  await workGraph.addWorkGraphNode({
    graphId: graph.graph.graph.id,
    id: 'wn_first',
    backlogItemId: first.item.id,
  });
  await workGraph.addWorkGraphNode({
    graphId: graph.graph.graph.id,
    id: 'wn_second',
    backlogItemId: second.item.id,
  });
  await workGraph.addWorkGraphEdge({
    graphId: graph.graph.graph.id,
    fromNodeId: 'wn_first',
    toNodeId: 'wn_second',
    condition: { kind: 'family-done' },
  });

  await assert.rejects(
    () =>
      workGraph.addWorkGraphEdge({
        graphId: graph.graph.graph.id,
        fromNodeId: 'wn_second',
        toNodeId: 'wn_first',
        condition: { kind: 'family-done' },
      }),
    /cycle/i,
  );
});

test('closed partial execution keeps backlog attention and cannot satisfy a downstream dependency', async () => {
  const { backlog, queue, runs, workGraph } = await freshStores();
  const upstream = await createReadyBacklogItem(backlog, 'Validation with gaps');
  const downstream = await createReadyBacklogItem(backlog, 'Depends on successful validation');
  const result = await workGraph.createWorkGraph(
    { project: 'farmslot-farm', title: 'Partial closeout' },
    { kind: 'system' },
  );
  const graphId = result.graph.graph.id;
  await workGraph.addWorkGraphNode({ graphId, id: 'wn_partial', backlogItemId: upstream.item.id });
  await workGraph.addWorkGraphNode({
    graphId,
    id: 'wn_downstream',
    backlogItemId: downstream.item.id,
  });
  await workGraph.addWorkGraphEdge({
    graphId,
    fromNodeId: 'wn_partial',
    toNodeId: 'wn_downstream',
    condition: { kind: 'family-done' },
  });
  await workGraph.activateWorkGraph({ graphId });
  const queued = queue
    .getQueueSnapshot()
    .find((item) => item.workGraphId === graphId && item.workNodeId === 'wn_partial')!;
  assert.ok(queued);
  const run = runs.createRun({
    flowType: 'dev',
    project: 'farmslot-farm',
    ticketOrPr: upstream.item.sourceRef,
    backlogItemId: upstream.item.id,
    workGraphId: graphId,
    workNodeId: 'wn_partial',
  });
  await backlog.markBacklogRunStarted(queued, run);
  queue.removeQueueItemInternal(queued.id, 'test-started');
  const closed = runs.updateRun(run.id, {
    status: 'done',
    completedAt: new Date().toISOString(),
    metrics: { ...run.metrics, outcome: 'partial' },
  });
  await backlog.markBacklogRunObserved(closed);
  await workGraph.schedulerTick({ graphId });
  assert.equal(backlog.getBacklogItemSnapshot(upstream.item.id)?.status, 'needs-attention');
  const graph = workGraph.getWorkGraph({ graphId }).graph;
  assert.equal(graph.nodes.find((node) => node.id === 'wn_partial')?.status, 'needs-attention');
  assert.notEqual(graph.nodes.find((node) => node.id === 'wn_downstream')?.status, 'succeeded');
  assert.ok(
    !queue
      .getQueueSnapshot()
      .some((item) => item.workGraphId === graphId && item.workNodeId === 'wn_downstream'),
  );
  const sibling = runs.createRun({
    flowType: 'dev',
    project: 'farmslot-farm',
    ticketOrPr: upstream.item.sourceRef,
    parentRunId: run.id,
    familyId: run.familyId,
    backlogItemId: upstream.item.id,
    workGraphId: graphId,
    workNodeId: 'wn_partial',
  });
  const succeeded = runs.updateRun(sibling.id, {
    status: 'done',
    completedAt: new Date().toISOString(),
    metrics: { ...sibling.metrics, outcome: 'success' },
  });
  await backlog.markBacklogRunObserved(succeeded);
  await workGraph.schedulerTick({ graphId });
  assert.ok(
    queue
      .getQueueSnapshot()
      .some((item) => item.workGraphId === graphId && item.workNodeId === 'wn_downstream'),
    'A successful sibling satisfies family completion without rewriting the partial attempt',
  );
  assert.equal(runs.getRun(run.id)?.metrics.outcome, 'partial');
});

test('a family-done edge waits while a failed run still holds its resources', async () => {
  const { backlog, queue, runs, workGraph } = await freshStores();
  const upstream = await createReadyBacklogItem(backlog, 'Held completion');
  const downstream = await createReadyBacklogItem(backlog, 'Runs after any terminal outcome');
  const result = await workGraph.createWorkGraph(
    { project: 'farmslot-farm', title: 'Held family outcome' },
    { kind: 'system' },
  );
  const graphId = result.graph.graph.id;
  await workGraph.addWorkGraphNode({ graphId, id: 'wn_held', backlogItemId: upstream.item.id });
  await workGraph.addWorkGraphNode({ graphId, id: 'wn_after', backlogItemId: downstream.item.id });
  await workGraph.addWorkGraphEdge({
    graphId,
    fromNodeId: 'wn_held',
    toNodeId: 'wn_after',
    condition: { kind: 'family-done', outcome: 'terminal' },
  });
  await workGraph.activateWorkGraph({ graphId });
  const queued = queue
    .getQueueSnapshot()
    .find((item) => item.workGraphId === graphId && item.workNodeId === 'wn_held')!;
  const run = runs.createRun({
    flowType: 'dev',
    project: 'farmslot-farm',
    ticketOrPr: upstream.item.sourceRef,
    backlogItemId: upstream.item.id,
    workGraphId: graphId,
    workNodeId: 'wn_held',
  });
  await backlog.markBacklogRunStarted(queued, run);
  queue.removeQueueItemInternal(queued.id, 'test-started');
  const downstreamQueued = () =>
    queue
      .getQueueSnapshot()
      .some((item) => item.workGraphId === graphId && item.workNodeId === 'wn_after');

  const held = runs.updateRun(run.id, {
    status: 'failed',
    steps: [{ name: 'complete', status: 'failed', outputs: { gatePrerequisiteRefusal: {} } }],
  });
  await backlog.markBacklogRunObserved(held);
  await workGraph.schedulerTick({ graphId });
  assert.equal(downstreamQueued(), false, 'a retained failure is still active');

  // The operator discards the retained workspace. The discard itself settles the
  // family edge: slot.release's own emit reaches only its caller.
  const { markCompletionFailureDiscarded } =
    await import('../methods/slot/release-run-ownership.js');
  const published: string[] = [];
  await markCompletionFailureDiscarded(run.id, (event) => published.push(event));
  assert.deepEqual(published, ['run.updated']);
  assert.equal(downstreamQueued(), true, 'the discarded failure is a terminal outcome');
});

test('work graph can use an owner scope different from backlog project', async () => {
  const { backlog, workGraph } = await freshStores();
  const upstream = await createReadyBacklogItem(backlog, 'Gateway projection');
  const downstream = await createReadyBacklogItem(backlog, 'Client integration');
  const graph = await workGraph.createWorkGraph(
    {
      project: 'cross-project-epic',
      title: 'Cross project graph',
    },
    { kind: 'system' },
  );
  const graphId = graph.graph.graph.id;

  await workGraph.addWorkGraphNode({ graphId, id: 'wn_gateway', backlogItemId: upstream.item.id });
  const linked = await workGraph.addWorkGraphNode({
    graphId,
    id: 'wn_client',
    backlogItemId: downstream.item.id,
  });

  assert.equal(linked.graph.nodes.length, 2);
  assert.equal(linked.graph.graph.project, 'cross-project-epic');
});

test('work graph keeps launch-plan backlog item as one node and queues baseline only', async () => {
  const { backlog, queue, workGraph } = await freshStores();
  const item = await backlog.createBacklogItem(
    {
      project: 'farmslot-farm',
      title: 'Compare launch candidates',
      sourceKind: 'manual',
      flowType: 'dev',
      status: 'ready',
      launchPlan: {
        id: 'lp_graph',
        version: 1,
        candidates: [
          {
            id: 'baseline',
            role: 'baseline',
            runner: 'claude',
            model: 'opus',
            slotPolicy: { kind: 'exact', slotId: 'macwork-ff-1' },
          },
          {
            id: 'comparison',
            role: 'comparison',
            runner: 'claude',
            model: 'sonnet',
            variant: 'claude-sonnet',
            slotPolicy: { kind: 'spread' },
          },
        ],
      },
    },
    { kind: 'system' },
  );
  const graph = await workGraph.createWorkGraph(
    {
      project: 'farmslot-farm',
      title: 'Launch plan graph',
    },
    { kind: 'system' },
  );
  const graphId = graph.graph.graph.id;
  await workGraph.addWorkGraphNode({ graphId, id: 'wn_launch', backlogItemId: item.item.id });

  await workGraph.activateWorkGraph({ graphId });
  await workGraph.schedulerTick({ graphId });

  const projection = workGraph.getWorkGraph({ graphId }).graph;
  assert.equal(projection.nodes.length, 1);
  assert.equal(projection.nodes[0]?.backlogItemId, item.item.id);
  const queued = queue.getQueueSnapshot().filter((entry) => entry.backlogItemId === item.item.id);
  assert.equal(queued.length, 1);
  assert.equal(queued[0]?.launchCandidateId, 'baseline');
});

test('reference blockers are v1 graph nodes but never dispatchable', async () => {
  const { backlog, queue, workGraph } = await freshStores();
  const downstream = await createReadyBacklogItem(backlog, 'Client release task');
  const graph = await workGraph.createWorkGraph(
    {
      project: 'cross-project-epic',
      title: 'External blocker graph',
    },
    { kind: 'system' },
  );
  const graphId = graph.graph.graph.id;
  await workGraph.addWorkGraphNode({
    graphId,
    id: 'wn_external_pr',
    kind: 'reference',
    reference: {
      kind: 'github-pr',
      title: 'External controller PR',
      ref: 'metamask/core#1842',
      status: 'pending',
      project: 'metamask-core',
      labels: ['external', 'pr'],
    },
  });
  await workGraph.addWorkGraphNode({
    graphId,
    id: 'wn_client_release',
    backlogItemId: downstream.item.id,
  });
  await workGraph.addWorkGraphEdge({
    graphId,
    id: 'we_pr_to_release',
    fromNodeId: 'wn_external_pr',
    toNodeId: 'wn_client_release',
    condition: { kind: 'reference-status' },
    unlock: { kind: 'enqueue' },
  });

  await workGraph.activateWorkGraph({ graphId });
  await workGraph.schedulerTick({ graphId });

  let projection = workGraph.getWorkGraph({ graphId }).graph;
  assert.equal(projection.nodes.find((node) => node.id === 'wn_external_pr')?.kind, 'reference');
  assert.equal(projection.nodes.find((node) => node.id === 'wn_external_pr')?.status, 'waiting');
  assert.equal(projection.nodes.find((node) => node.id === 'wn_client_release')?.status, 'waiting');
  assert.equal(queue.getQueueSnapshot().length, 0);

  await workGraph.updateWorkGraphNode({
    graphId,
    nodeId: 'wn_external_pr',
    reference: {
      kind: 'github-pr',
      title: 'External controller PR',
      ref: 'metamask/core#1842',
      status: 'satisfied',
      project: 'metamask-core',
      evidence: 'Merged upstream',
      updatedAt: new Date().toISOString(),
    },
  });
  projection = workGraph.getWorkGraph({ graphId }).graph;
  assert.equal(
    projection.edges.find((edge) => edge.id === 'we_pr_to_release')?.status,
    'satisfied',
  );
  assert.equal(projection.nodes.find((node) => node.id === 'wn_client_release')?.status, 'queued');
  assert.equal(
    projection.ledger.some(
      (entry) => entry.nodeId === 'wn_client_release' && entry.actionKind === 'enqueue',
    ),
    true,
  );

  await workGraph.updateWorkGraphNode({
    graphId,
    nodeId: 'wn_external_pr',
    reference: {
      kind: 'github-pr',
      title: 'External controller PR',
      ref: 'metamask/core#1842',
      status: 'pending',
      project: 'metamask-core',
      updatedAt: new Date().toISOString(),
    },
  });
  projection = workGraph.getWorkGraph({ graphId }).graph;
  assert.equal(projection.edges.find((edge) => edge.id === 'we_pr_to_release')?.status, 'pending');
  assert.equal(
    projection.nodes.find((node) => node.id === 'wn_client_release')?.status,
    'needs-attention',
  );
  assert.equal(projection.graph.status, 'needs-attention');
});

/* Reference evidence can change after a graph looked complete. Re-evaluate instead of leaving stale done state. */
test('reference updates reactivate done graphs and surface regressed dependencies', async () => {
  const { backlog, queue, runs, workGraph } = await freshStores();
  const downstream = await createReadyBacklogItem(backlog, 'Client already completed');
  const graph = await workGraph.createWorkGraph(
    {
      project: 'cross-project-epic',
      title: 'Completed reference graph',
    },
    { kind: 'system' },
  );
  const graphId = graph.graph.graph.id;
  await workGraph.addWorkGraphNode({
    graphId,
    id: 'wn_external_pr',
    kind: 'reference',
    reference: {
      kind: 'github-pr',
      title: 'External controller PR',
      ref: 'metamask/core#1842',
      status: 'satisfied',
      project: 'metamask-core',
    },
  });
  await workGraph.addWorkGraphNode({
    graphId,
    id: 'wn_client_release',
    backlogItemId: downstream.item.id,
  });
  await workGraph.addWorkGraphEdge({
    graphId,
    id: 'we_pr_to_release',
    fromNodeId: 'wn_external_pr',
    toNodeId: 'wn_client_release',
    condition: { kind: 'reference-status' },
    unlock: { kind: 'enqueue' },
  });
  await workGraph.activateWorkGraph({ graphId });

  const queued = queue
    .getQueueSnapshot()
    .find((item) => item.workGraphId === graphId && item.workNodeId === 'wn_client_release');
  assert.ok(queued);
  const run = runs.createRun({
    flowType: 'dev',
    project: 'farmslot-farm',
    ticketOrPr: downstream.item.sourceRef,
    backlogItemId: downstream.item.id,
    workGraphId: graphId,
    workNodeId: 'wn_client_release',
  });
  await backlog.markBacklogRunStarted(queued, run);
  queue.removeQueueItemInternal(queued.id, 'test-dispatch-started');
  runs.updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
  await workGraph.schedulerTick({ graphId });

  let projection = workGraph.getWorkGraph({ graphId }).graph;
  assert.equal(projection.graph.status, 'done');
  assert.ok(
    projection.nodes.find((node) => node.id === 'wn_client_release')?.schedulerAuthorizedAt,
  );

  // Simulate a snapshot written before schedulerAuthorizedAt existed. The
  // completed enqueue ledger must restore scheduler ownership on reload so a
  // later prerequisite regression is still surfaced.
  const graphFile = path.join(process.env.FARMSLOT_WORK_GRAPH_DIR!, `${graphId}.json`);
  const persisted = JSON.parse(await readFile(graphFile, 'utf-8')) as {
    nodes: Array<{ id: string; schedulerAuthorizedAt?: string }>;
  };
  const persistedNode = persisted.nodes.find((node) => node.id === 'wn_client_release');
  assert.ok(persistedNode);
  delete persistedNode.schedulerAuthorizedAt;
  await writeFile(graphFile, JSON.stringify(persisted, null, 2), 'utf-8');
  workGraph.initWorkGraphStore(() => {});
  await workGraph.loadWorkGraphs();
  assert.equal(
    workGraph.getWorkGraph({ graphId }).graph.nodes.find((node) => node.id === 'wn_client_release')
      ?.schedulerAuthorizedAt,
    undefined,
  );

  await workGraph.updateWorkGraphNode({
    graphId,
    nodeId: 'wn_external_pr',
    reference: {
      kind: 'github-pr',
      title: 'External controller PR',
      ref: 'metamask/core#1842',
      status: 'pending',
      project: 'metamask-core',
      updatedAt: new Date().toISOString(),
    },
  });

  projection = workGraph.getWorkGraph({ graphId }).graph;
  assert.equal(projection.graph.status, 'needs-attention');
  assert.equal(projection.edges.find((edge) => edge.id === 'we_pr_to_release')?.status, 'pending');
  assert.equal(
    projection.nodes.find((node) => node.id === 'wn_client_release')?.status,
    'needs-attention',
  );
  assert.ok(
    projection.nodes.find((node) => node.id === 'wn_client_release')?.schedulerAuthorizedAt,
  );
});

test('completed runs stay succeeded when historical reconciliation bypassed a start dependency', async () => {
  const { backlog, runs, workGraph } = await freshStores();
  const downstream = await createReadyBacklogItem(backlog, 'Historically completed work');
  const graph = await workGraph.createWorkGraph(
    {
      project: 'cross-project-epic',
      title: 'Historical reconciliation graph',
    },
    { kind: 'system' },
  );
  const graphId = graph.graph.graph.id;
  await workGraph.addWorkGraphNode({
    graphId,
    id: 'wn_external_pr',
    kind: 'reference',
    reference: {
      kind: 'github-pr',
      title: 'Pending prerequisite',
      ref: 'metamask/core#1842',
      status: 'pending',
      project: 'metamask-core',
    },
  });
  await workGraph.addWorkGraphNode({
    graphId,
    id: 'wn_historical_run',
    backlogItemId: downstream.item.id,
  });
  await workGraph.addWorkGraphEdge({
    graphId,
    id: 'we_pr_to_historical_run',
    fromNodeId: 'wn_external_pr',
    toNodeId: 'wn_historical_run',
    condition: { kind: 'reference-status' },
    unlock: { kind: 'enqueue' },
  });
  await workGraph.activateWorkGraph({ graphId });

  const run = runs.createRun({
    flowType: 'dev',
    project: 'farmslot-farm',
    ticketOrPr: downstream.item.sourceRef,
    backlogItemId: downstream.item.id,
    workGraphId: graphId,
    workNodeId: 'wn_historical_run',
  });
  runs.updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });

  const projection = await workGraph.schedulerTick({ graphId });
  const node = projection.graphs[0]?.nodes.find(
    (candidate) => candidate.id === 'wn_historical_run',
  );
  assert.equal(node?.status, 'succeeded');
  assert.deepEqual(node?.waitingOn, []);
  assert.equal(node?.schedulerAuthorizedAt, undefined);
  assert.equal(projection.graphs[0]?.graph.status, 'waiting');
});

test('failed required edges targeting reference nodes keep graph attention visible', async () => {
  const { workGraph } = await freshStores();
  const graph = await workGraph.createWorkGraph(
    {
      project: 'cross-project-epic',
      title: 'Failed reference dependency graph',
    },
    { kind: 'system' },
  );
  const graphId = graph.graph.graph.id;
  for (const id of ['wn_reference_upstream', 'wn_reference_downstream']) {
    await workGraph.addWorkGraphNode({
      graphId,
      id,
      kind: 'reference',
      reference: {
        kind: 'github-pr',
        title: id,
        ref: `metamask/core#${id === 'wn_reference_upstream' ? '1842' : '1843'}`,
        status: 'satisfied',
        project: 'metamask-core',
      },
    });
  }
  await workGraph.addWorkGraphEdge({
    graphId,
    id: 'we_failed_reference_gate',
    fromNodeId: 'wn_reference_upstream',
    toNodeId: 'wn_reference_downstream',
    condition: { kind: 'manual', gateId: 'reference-gate' },
  });
  const collectionKey = { family: 'planning', collection: 'work-graphs' } as const;
  const detailKey = { ...collectionKey, itemId: graphId };
  const beforeGate = {
    collection: resourceRevisions.revision(collectionKey),
    detail: resourceRevisions.revision(detailKey),
  };
  await workGraph.gateResolve({
    graphId,
    edgeId: 'we_failed_reference_gate',
    gateId: 'reference-gate',
    reason: 'reference dependency rejected',
    decision: 'rejected',
  });
  assert(
    resourceRevisions.revision(collectionKey) > beforeGate.collection,
    'Gate decisions invalidate the open graph collection',
  );
  assert(
    resourceRevisions.revision(detailKey) > beforeGate.detail,
    'Gate decisions invalidate the selected graph',
  );
  await workGraph.activateWorkGraph({ graphId });

  const projection = await workGraph.schedulerTick({ graphId });
  assert.equal(projection.graphs[0]?.graph.status, 'needs-attention');
  assert.equal(
    projection.graphs[0]?.nodes.find((node) => node.id === 'wn_reference_downstream')?.status,
    'needs-attention',
  );
});

test('completion edges do not block downstream start enqueue', async () => {
  const { backlog, workGraph } = await freshStores();
  const contract = await createReadyBacklogItem(backlog, 'Shared contract');
  const gateway = await createReadyBacklogItem(backlog, 'Gateway projection');
  const client = await createReadyBacklogItem(backlog, 'Client can start early');
  const graph = await workGraph.createWorkGraph(
    {
      project: 'cross-project-epic',
      title: 'Completion blocker graph',
    },
    { kind: 'system' },
  );
  const graphId = graph.graph.graph.id;
  await workGraph.addWorkGraphNode({ graphId, id: 'wn_contract', backlogItemId: contract.item.id });
  await workGraph.addWorkGraphNode({ graphId, id: 'wn_gateway', backlogItemId: gateway.item.id });
  await workGraph.addWorkGraphNode({ graphId, id: 'wn_client', backlogItemId: client.item.id });
  await workGraph.addWorkGraphEdge({
    graphId,
    id: 'we_contract_to_client_start',
    fromNodeId: 'wn_contract',
    toNodeId: 'wn_client',
    condition: { kind: 'manual', gateId: 'start-approved' },
    unlock: { kind: 'enqueue' },
  });
  await workGraph.addWorkGraphEdge({
    graphId,
    id: 'we_gateway_to_client_completion',
    fromNodeId: 'wn_gateway',
    toNodeId: 'wn_client',
    condition: { kind: 'merged', targetRef: 'main' },
    blocks: 'completion',
    unlock: { kind: 'rebase-onto', flow: 'update-branch' },
  });
  await workGraph.gateResolve({
    graphId,
    edgeId: 'we_contract_to_client_start',
    gateId: 'start-approved',
    reason: 'start dependency is satisfied',
    decision: 'approved',
  });

  await workGraph.activateWorkGraph({ graphId });
  await workGraph.schedulerTick({ graphId });

  const projection = workGraph.getWorkGraph({ graphId }).graph;
  assert.equal(projection.nodes.find((node) => node.id === 'wn_client')?.status, 'queued');
  assert.equal(
    projection.edges.find((edge) => edge.id === 'we_gateway_to_client_completion')?.status,
    'pending',
  );
  assert.equal(projection.graph.status, 'waiting');
});

test('satisfied completion rebase edges surface operator attention', async () => {
  const { backlog, workGraph } = await freshStores();
  const gateway = await createReadyBacklogItem(backlog, 'Gateway projection');
  const client = await createReadyBacklogItem(backlog, 'Client already started');
  const graph = await workGraph.createWorkGraph(
    {
      project: 'cross-project-epic',
      title: 'Completion rebase graph',
    },
    { kind: 'system' },
  );
  const graphId = graph.graph.graph.id;
  await workGraph.addWorkGraphNode({ graphId, id: 'wn_gateway', backlogItemId: gateway.item.id });
  await workGraph.addWorkGraphNode({ graphId, id: 'wn_client', backlogItemId: client.item.id });
  await workGraph.addWorkGraphEdge({
    graphId,
    id: 'we_gateway_to_client_rebase',
    fromNodeId: 'wn_gateway',
    toNodeId: 'wn_client',
    condition: { kind: 'manual', gateId: 'gateway-merged' },
    blocks: 'completion',
    unlock: { kind: 'rebase-onto', flow: 'update-branch' },
  });
  await workGraph.updateWorkGraphNode({ graphId, nodeId: 'wn_client', status: 'succeeded' });
  await workGraph.gateResolve({
    graphId,
    edgeId: 'we_gateway_to_client_rebase',
    gateId: 'gateway-merged',
    reason: 'upstream merged after client started',
    decision: 'approved',
  });

  await workGraph.activateWorkGraph({ graphId });
  await workGraph.schedulerTick({ graphId });

  const projection = workGraph.getWorkGraph({ graphId }).graph;
  assert.equal(projection.graph.status, 'needs-attention');
  assert.equal(projection.nodes.find((node) => node.id === 'wn_client')?.status, 'needs-attention');
  assert.match(
    projection.nodes.find((node) => node.id === 'wn_client')?.waitingOn[0]?.detail ?? '',
    /rebase-onto unlock requires/,
  );
  assert.equal(
    projection.ledger.find((entry) => entry.nodeId === 'wn_client')?.actionKind,
    'rebase-onto',
  );

  await workGraph.gateResolve({
    graphId,
    edgeId: 'we_gateway_to_client_rebase',
    gateId: 'gateway-merged',
    reason: 'operator re-opened the same completion gate',
    decision: 'approved',
  });
  const afterReopen = workGraph.getWorkGraph({ graphId }).graph;
  assert.equal(
    afterReopen.ledger.filter(
      (entry) => entry.nodeId === 'wn_client' && entry.actionKind === 'rebase-onto',
    ).length,
    1,
  );
});

test('failed completion edges move dependents to needs-attention', async () => {
  const { backlog, workGraph } = await freshStores();
  const gateway = await createReadyBacklogItem(backlog, 'Gateway projection');
  const client = await createReadyBacklogItem(backlog, 'Client blocked at completion');
  const graph = await workGraph.createWorkGraph(
    {
      project: 'cross-project-epic',
      title: 'Failed completion graph',
    },
    { kind: 'system' },
  );
  const graphId = graph.graph.graph.id;
  await workGraph.addWorkGraphNode({ graphId, id: 'wn_gateway', backlogItemId: gateway.item.id });
  await workGraph.addWorkGraphNode({ graphId, id: 'wn_client', backlogItemId: client.item.id });
  await workGraph.addWorkGraphEdge({
    graphId,
    id: 'we_gateway_to_client_completion_gate',
    fromNodeId: 'wn_gateway',
    toNodeId: 'wn_client',
    condition: { kind: 'manual', gateId: 'completion-rejected' },
    blocks: 'completion',
    unlock: { kind: 'rebase-onto', flow: 'update-branch' },
  });
  await workGraph.updateWorkGraphNode({ graphId, nodeId: 'wn_client', status: 'succeeded' });
  await workGraph.gateResolve({
    graphId,
    edgeId: 'we_gateway_to_client_completion_gate',
    gateId: 'completion-rejected',
    reason: 'completion gate rejected',
    decision: 'rejected',
  });

  await workGraph.activateWorkGraph({ graphId });
  await workGraph.schedulerTick({ graphId });

  const projection = workGraph.getWorkGraph({ graphId }).graph;
  const clientNode = projection.nodes.find((node) => node.id === 'wn_client');
  assert.equal(projection.graph.status, 'needs-attention');
  assert.equal(clientNode?.status, 'needs-attention');
  assert.equal(clientNode?.waitingOn[0]?.edgeId, 'we_gateway_to_client_completion_gate');
});

test('work graph rejects unsafe explicit ids', async () => {
  const { workGraph } = await freshStores();

  await assert.rejects(
    () =>
      workGraph.createWorkGraph(
        {
          id: '../escape',
          project: 'farmslot-farm',
          title: 'Unsafe graph id',
        },
        { kind: 'system' },
      ),
    /Invalid identifier/,
  );
});

test('scheduler ignores stale backlog runs that were not graph-authorized', async () => {
  const { backlog, runs, workGraph } = await freshStores();
  const upstream = await createReadyBacklogItem(backlog, 'Previously run task');
  const downstream = await createReadyBacklogItem(backlog, 'Dependent task');
  const staleRun = runs.createRun({
    flowType: 'dev',
    project: 'farmslot-farm',
    ticketOrPr: upstream.item.sourceRef,
    backlogItemId: upstream.item.id,
  });
  runs.updateRun(staleRun.id, { status: 'done', completedAt: new Date().toISOString() });
  const graph = await workGraph.createWorkGraph(
    {
      project: 'farmslot-farm',
      title: 'Stale run graph',
    },
    { kind: 'system' },
  );
  const graphId = graph.graph.graph.id;
  await workGraph.addWorkGraphNode({
    graphId,
    id: 'wn_stale_upstream',
    backlogItemId: upstream.item.id,
  });
  await workGraph.addWorkGraphNode({
    graphId,
    id: 'wn_stale_downstream',
    backlogItemId: downstream.item.id,
  });
  await workGraph.addWorkGraphEdge({
    graphId,
    id: 'we_requires_fresh_graph_run',
    fromNodeId: 'wn_stale_upstream',
    toNodeId: 'wn_stale_downstream',
    condition: { kind: 'family-done' },
  });

  await workGraph.activateWorkGraph({ graphId });

  const projection = workGraph.getWorkGraph({ graphId }).graph;
  assert.notEqual(
    projection.nodes.find((node) => node.id === 'wn_stale_upstream')?.status,
    'succeeded',
  );
  assert.equal(
    projection.edges.find((edge) => edge.id === 'we_requires_fresh_graph_run')?.status,
    'pending',
  );
  assert.equal(
    projection.nodes.find((node) => node.id === 'wn_stale_downstream')?.status,
    'waiting',
  );
});

test('graph-linked backlog items reject manual enqueue and auto-dispatch skips them', async () => {
  const { backlog, queue, workGraph } = await freshStores();
  const item = await createReadyBacklogItem(backlog, 'Graph owned task');
  const graph = await workGraph.createWorkGraph(
    {
      project: 'farmslot-farm',
      title: 'Protected graph',
    },
    { kind: 'system' },
  );
  await workGraph.addWorkGraphNode({
    graphId: graph.graph.graph.id,
    id: 'wn_owned',
    backlogItemId: item.item.id,
  });

  await assert.rejects(
    () => backlog.enqueueBacklogItem({ itemId: item.item.id }),
    /linked to a work graph/,
  );
  const tick = await backlog.autoDispatchBacklogReady({ project: 'farmslot-farm' });
  assert.equal(tick.enqueued.length, 0);
  assert.equal(
    queue.getQueueSnapshot().filter((entry) => entry.backlogItemId === item.item.id).length,
    0,
  );
});

test('scheduler respects graph node auto-dispatch opt-out until re-enabled', async () => {
  const { backlog, queue, workGraph } = await freshStores();
  const item = await createReadyBacklogItem(backlog, 'Operator staged graph task');
  const graph = await workGraph.createWorkGraph(
    {
      project: 'farmslot-farm',
      title: 'Operator controlled graph',
    },
    { kind: 'system' },
  );
  const graphId = graph.graph.graph.id;
  await workGraph.addWorkGraphNode({
    graphId,
    id: 'wn_staged',
    backlogItemId: item.item.id,
  });
  await backlog.updateBacklogItem({ itemId: item.item.id, autoDispatch: false });
  await workGraph.activateWorkGraph({ graphId });

  await workGraph.schedulerTick({ graphId });

  let projection = workGraph.getWorkGraph({ graphId }).graph;
  assert.equal(projection.nodes.find((node) => node.id === 'wn_staged')?.status, 'ready');
  assert.equal(queue.getQueueSnapshot().length, 0);

  await backlog.updateBacklogItem({ itemId: item.item.id, autoDispatch: true });
  await workGraph.schedulerTick({ graphId });

  projection = workGraph.getWorkGraph({ graphId }).graph;
  assert.equal(projection.nodes.find((node) => node.id === 'wn_staged')?.status, 'queued');
});

test('manual schedulerTick forceEnqueue bypasses auto-dispatch opt-out', async () => {
  const { backlog, queue, workGraph } = await freshStores();
  const item = await createReadyBacklogItem(backlog, 'Manual force enqueue graph task');
  const graph = await workGraph.createWorkGraph(
    {
      project: 'farmslot-farm',
      title: 'Manual force enqueue graph',
    },
    { kind: 'system' },
  );
  const graphId = graph.graph.graph.id;
  await workGraph.addWorkGraphNode({
    graphId,
    id: 'wn_force',
    backlogItemId: item.item.id,
  });
  await backlog.updateBacklogItem({ itemId: item.item.id, autoDispatch: false });
  await workGraph.activateWorkGraph({ graphId });

  await workGraph.schedulerTick({ graphId });
  assert.equal(
    workGraph.getWorkGraph({ graphId }).graph.nodes.find((node) => node.id === 'wn_force')?.status,
    'ready',
  );
  assert.equal(queue.getQueueSnapshot().length, 0);

  await workGraph.schedulerTick({ graphId, forceEnqueue: true });
  assert.equal(
    workGraph.getWorkGraph({ graphId }).graph.nodes.find((node) => node.id === 'wn_force')?.status,
    'queued',
  );
  assert.equal(queue.getQueueSnapshot().length, 1);
});

test('scheduler reconciles restart/idempotency and does not duplicate graph enqueues', async () => {
  const { backlog, runs, workGraph } = await freshStores();
  const upstream = await createReadyBacklogItem(backlog, 'Upstream task');
  const downstream = await createReadyBacklogItem(backlog, 'Downstream task');
  const graph = await workGraph.createWorkGraph(
    {
      project: 'farmslot-farm',
      title: 'Fan out graph',
    },
    { kind: 'system' },
  );
  const graphId = graph.graph.graph.id;
  await workGraph.addWorkGraphNode({ graphId, id: 'wn_upstream', backlogItemId: upstream.item.id });
  await workGraph.addWorkGraphNode({
    graphId,
    id: 'wn_downstream',
    backlogItemId: downstream.item.id,
  });
  await workGraph.addWorkGraphEdge({
    graphId,
    fromNodeId: 'wn_upstream',
    toNodeId: 'wn_downstream',
    condition: { kind: 'family-done' },
  });
  await workGraph.activateWorkGraph({ graphId });

  const upstreamRun = runs.createRun({
    flowType: 'dev',
    project: 'farmslot-farm',
    ticketOrPr: upstream.item.sourceRef,
    backlogItemId: upstream.item.id,
    workGraphId: graphId,
    workNodeId: 'wn_upstream',
  });
  runs.updateRun(upstreamRun.id, { status: 'done', completedAt: new Date().toISOString() });

  const collectionKey = { family: 'planning', collection: 'work-graphs' } as const;
  const detailKey = { ...collectionKey, itemId: graphId };
  const beforeSchedule = {
    collection: resourceRevisions.revision(collectionKey),
    detail: resourceRevisions.revision(detailKey),
  };
  await workGraph.schedulerTick({ graphId });
  assert(
    resourceRevisions.revision(collectionKey) > beforeSchedule.collection,
    'Scheduler commits invalidate collection projections',
  );
  assert(
    resourceRevisions.revision(detailKey) > beforeSchedule.detail,
    'Scheduler commits invalidate the selected graph',
  );
  await workGraph.schedulerTick({ graphId });

  const projection = workGraph.getWorkGraph({ graphId }).graph;
  assert.equal(projection.nodes.find((node) => node.id === 'wn_downstream')?.status, 'queued');
  assert.equal(
    projection.ledger.filter(
      (entry) =>
        entry.nodeId === 'wn_downstream' &&
        entry.actionKind === 'enqueue' &&
        entry.status === 'completed',
    ).length,
    1,
  );
  assert.match(
    projection.ledger.find(
      (entry) =>
        entry.nodeId === 'wn_downstream' &&
        entry.actionKind === 'enqueue' &&
        entry.status === 'completed',
    )?.result ?? '',
    /^queue:/,
  );
});

test('scheduler isolates an unenqueueable node and continues scheduling siblings', async () => {
  const { backlog, workGraph } = await freshStores();
  const blocked = await backlog.createBacklogItem(
    {
      project: 'farmslot-farm',
      title: 'Candidate task',
      sourceKind: 'manual',
      flowType: 'dev',
      status: 'candidate',
    },
    { kind: 'system' },
  );
  const ready = await createReadyBacklogItem(backlog, 'Ready sibling task');
  const graph = await workGraph.createWorkGraph(
    {
      project: 'farmslot-farm',
      title: 'Isolation graph',
    },
    { kind: 'system' },
  );
  const graphId = graph.graph.graph.id;
  await workGraph.addWorkGraphNode({ graphId, id: 'wn_blocked', backlogItemId: blocked.item.id });
  await workGraph.addWorkGraphNode({ graphId, id: 'wn_ready', backlogItemId: ready.item.id });

  await workGraph.activateWorkGraph({ graphId });

  const projection = workGraph.getWorkGraph({ graphId }).graph;
  assert.equal(projection.graph.status, 'needs-attention');
  assert.equal(
    projection.nodes.find((node) => node.id === 'wn_blocked')?.status,
    'needs-attention',
  );
  assert.equal(projection.nodes.find((node) => node.id === 'wn_ready')?.status, 'queued');
  assert.equal(
    projection.ledger.filter(
      (entry) =>
        entry.nodeId === 'wn_ready' &&
        entry.actionKind === 'enqueue' &&
        entry.status === 'completed',
    ).length,
    1,
  );
  assert.match(
    projection.ledger.find(
      (entry) =>
        entry.nodeId === 'wn_blocked' &&
        entry.actionKind === 'enqueue' &&
        entry.status === 'failed',
    )?.result ?? '',
    /Cannot enqueue backlog item in status candidate/,
  );
});

test('scheduler retries enqueue when completed ledger is stale after backlog reset', async () => {
  const { backlog, queue, runs, workGraph } = await freshStores();
  const created = await createReadyBacklogItem(backlog, 'Retry stale ledger');
  const graph = await workGraph.createWorkGraph(
    {
      project: 'farmslot-farm',
      title: 'Retry stale ledger graph',
    },
    { kind: 'system' },
  );
  const graphId = graph.graph.graph.id;
  const nodeId = 'wn_retry';
  await workGraph.addWorkGraphNode({ graphId, id: nodeId, backlogItemId: created.item.id });
  await workGraph.activateWorkGraph({ graphId });

  const queued = queue
    .getQueueSnapshot()
    .find((item) => item.workGraphId === graphId && item.workNodeId === nodeId);
  assert.ok(queued);

  const run = runs.createRun({
    flowType: 'dev',
    project: 'farmslot-farm',
    ticketOrPr: created.item.sourceRef,
    backlogItemId: created.item.id,
    workGraphId: graphId,
    workNodeId: nodeId,
  });
  await backlog.markBacklogRunStarted(queued, run);
  queue.removeQueueItemInternal(queued.id, 'test-dispatch-started');
  runs.updateRun(run.id, { status: 'failed', completedAt: new Date().toISOString() });
  await backlog.markBacklogRunObserved({ ...run, status: 'failed' } as never);
  await runs.deleteRun(run.id);
  await backlog.markBacklogRunReleased(run.id);

  const retick = await workGraph.schedulerTick({ graphId });
  const node = retick.graphs[0]?.nodes.find((candidate) => candidate.id === nodeId);
  assert.equal(node?.status, 'queued');
  assert.equal(
    backlog.listBacklogItems().items.find((item) => item.id === created.item.id)?.status,
    'queued',
  );
});

test('scheduler resets an orphaned running node once its run is deleted', async () => {
  const { backlog, queue, runs, workGraph } = await freshStores();
  const created = await createReadyBacklogItem(backlog, 'Orphaned running node');
  const graph = await workGraph.createWorkGraph(
    {
      project: 'farmslot-farm',
      title: 'Orphan running graph',
    },
    { kind: 'system' },
  );
  const graphId = graph.graph.graph.id;
  const nodeId = 'wn_orphan_running';
  await workGraph.addWorkGraphNode({ graphId, id: nodeId, backlogItemId: created.item.id });
  await workGraph.activateWorkGraph({ graphId });

  const queued = queue
    .getQueueSnapshot()
    .find((item) => item.workGraphId === graphId && item.workNodeId === nodeId);
  assert.ok(queued);
  const run = runs.createRun({
    flowType: 'dev',
    project: 'farmslot-farm',
    ticketOrPr: created.item.sourceRef,
    backlogItemId: created.item.id,
    workGraphId: graphId,
    workNodeId: nodeId,
  });
  await backlog.markBacklogRunStarted(queued, run);
  queue.removeQueueItemInternal(queued.id, 'test-dispatch-started');
  runs.updateRun(run.id, { status: 'monitoring' });

  // While the run is active the node reads running.
  const started = await workGraph.schedulerTick({ graphId });
  assert.equal(started.graphs[0]?.nodes.find((n) => n.id === nodeId)?.status, 'running');

  // Deleting the run releases the backlog item and makes the node orphaned.
  runs.updateRun(run.id, { status: 'failed', completedAt: new Date().toISOString() });
  await runs.deleteRun(run.id);
  await backlog.markBacklogRunReleased(run.id);

  // The orphaned running node must not stay stuck — it is actually re-enqueued
  // and drops the dead run reference. Asserting `ready || queued` would pass on
  // a node that reconciled but never redispatched, which is the stall itself.
  const retick = await workGraph.schedulerTick({ graphId });
  const node = retick.graphs[0]?.nodes.find((n) => n.id === nodeId);
  assert.equal(node?.status, 'queued');
  assert.equal(node?.latestRunId, undefined);
  assert.ok(
    queue
      .getQueueSnapshot()
      .some((item) => item.workGraphId === graphId && item.workNodeId === nodeId),
  );
});

test('operator cancellation holds graph work until an explicit retry', async () => {
  const { backlog, backlogMethods, queue, runs, workGraph } = await freshStores();
  const created = await createReadyBacklogItem(backlog, 'Cancelled graph node');
  const graph = await workGraph.createWorkGraph(
    {
      project: 'farmslot-farm',
      title: 'Cancelled graph',
    },
    { kind: 'system' },
  );
  const graphId = graph.graph.graph.id;
  const nodeId = 'wn_cancelled';
  await workGraph.addWorkGraphNode({ graphId, id: nodeId, backlogItemId: created.item.id });
  await workGraph.activateWorkGraph({ graphId });

  const queued = queue
    .getQueueSnapshot()
    .find((item) => item.workGraphId === graphId && item.workNodeId === nodeId);
  assert.ok(queued);
  const prior = runs.createRun({
    flowType: 'dev',
    project: 'farmslot-farm',
    ticketOrPr: created.item.sourceRef,
    backlogItemId: created.item.id,
    workGraphId: graphId,
    workNodeId: nodeId,
  });
  // Pin the earlier attempt strictly older. `nodeRuns` sorts on createdAt then
  // updatedAt at millisecond resolution and falls back to comparing run ids, so
  // two runs created inside the same millisecond order non-deterministically.
  runs.updateRun(prior.id, {
    status: 'failed',
    createdAt: '2026-01-01T00:00:00.000Z',
    completedAt: '2026-01-01T00:00:01.000Z',
  });
  const run = runs.createRun({
    flowType: 'dev',
    project: 'farmslot-farm',
    ticketOrPr: created.item.sourceRef,
    backlogItemId: created.item.id,
    workGraphId: graphId,
    workNodeId: nodeId,
  });
  await backlog.markBacklogRunStarted(queued, run);
  queue.removeQueueItemInternal(queued.id, 'test-dispatch-started');
  const cancelled = runs.updateRun(run.id, {
    status: 'cancelled',
    completedAt: new Date().toISOString(),
  });
  await backlog.markBacklogRunObserved(cancelled);

  const held = await workGraph.schedulerTick({ graphId });
  const heldNode = held.graphs[0]?.nodes.find((node) => node.id === nodeId);
  assert.equal(heldNode?.status, 'needs-attention');
  assert.equal(heldNode?.latestRunId, run.id);
  assert.equal(held.graphs[0]?.graph.status, 'waiting');
  assert.equal(
    queue.getQueueSnapshot().some((item) => item.workNodeId === nodeId),
    false,
  );
  assert.equal(
    backlog.listBacklogItems().items.find((item) => item.id === created.item.id)?.status,
    'needs-attention',
  );

  await backlogMethods.backlogMarkReady({ itemId: created.item.id });
  const retried = workGraph.getWorkGraph({ graphId });
  assert.equal(retried.graph.nodes.find((node) => node.id === nodeId)?.status, 'queued');
  assert.ok(queue.getQueueSnapshot().some((item) => item.workNodeId === nodeId));
});

test('collision redirect keeps the successor authoritative for the graph node', async () => {
  const { backlog, queue, runs, workGraph } = await freshStores();
  const created = await createReadyBacklogItem(backlog, 'Redirected graph node');
  const graph = await workGraph.createWorkGraph(
    {
      project: 'farmslot-farm',
      title: 'Redirected graph',
    },
    { kind: 'system' },
  );
  const graphId = graph.graph.graph.id;
  const nodeId = 'wn_redirected';
  await workGraph.addWorkGraphNode({ graphId, id: nodeId, backlogItemId: created.item.id });
  await workGraph.activateWorkGraph({ graphId });

  const queued = queue
    .getQueueSnapshot()
    .find((item) => item.workGraphId === graphId && item.workNodeId === nodeId);
  assert.ok(queued);
  const parent = runs.createRun({
    flowType: 'dev',
    project: 'farmslot-farm',
    ticketOrPr: created.item.sourceRef,
    backlogItemId: created.item.id,
    workGraphId: graphId,
    workNodeId: nodeId,
  });
  await backlog.markBacklogRunStarted(queued, parent);
  queue.removeQueueItemInternal(queued.id, 'test-dispatch-started');
  const successor = runs.createRun(
    buildCollisionSuccessorParams(parent, parent.familyId, 'collision-test'),
  );
  assert.equal(successor.workGraphId, graphId);
  assert.equal(successor.workNodeId, nodeId);
  runs.updateRun(parent.id, {
    status: 'cancelled',
    completedAt: new Date().toISOString(),
    redirectedToRunId: successor.id,
  });
  const runningSuccessor = runs.updateRun(successor.id, { status: 'monitoring' });
  await backlog.markBacklogRunObserved(runningSuccessor);

  const projected = await workGraph.schedulerTick({ graphId });
  const node = projected.graphs[0]?.nodes.find((candidate) => candidate.id === nodeId);
  assert.equal(node?.status, 'running');
  assert.equal(node?.latestRunId, successor.id);
});

test('manual gate resolution rejects ambiguous gate ids and can disambiguate by graph and edge', async () => {
  const { backlog, workGraph } = await freshStores();
  const firstUpstream = await createReadyBacklogItem(backlog, 'First upstream');
  const firstDownstream = await createReadyBacklogItem(backlog, 'First downstream');
  const secondUpstream = await createReadyBacklogItem(backlog, 'Second upstream');
  const secondDownstream = await createReadyBacklogItem(backlog, 'Second downstream');
  const firstGraph = await workGraph.createWorkGraph(
    {
      project: 'farmslot-farm',
      title: 'First gated graph',
    },
    { kind: 'system' },
  );
  const secondGraph = await workGraph.createWorkGraph(
    {
      project: 'farmslot-farm',
      title: 'Second gated graph',
    },
    { kind: 'system' },
  );
  const firstGraphId = firstGraph.graph.graph.id;
  const secondGraphId = secondGraph.graph.graph.id;
  await workGraph.addWorkGraphNode({
    graphId: firstGraphId,
    id: 'wn_first_upstream',
    backlogItemId: firstUpstream.item.id,
  });
  await workGraph.addWorkGraphNode({
    graphId: firstGraphId,
    id: 'wn_first_downstream',
    backlogItemId: firstDownstream.item.id,
  });
  await workGraph.addWorkGraphNode({
    graphId: secondGraphId,
    id: 'wn_second_upstream',
    backlogItemId: secondUpstream.item.id,
  });
  await workGraph.addWorkGraphNode({
    graphId: secondGraphId,
    id: 'wn_second_downstream',
    backlogItemId: secondDownstream.item.id,
  });
  await workGraph.addWorkGraphEdge({
    graphId: firstGraphId,
    id: 'we_first_gate',
    fromNodeId: 'wn_first_upstream',
    toNodeId: 'wn_first_downstream',
    condition: { kind: 'manual', gateId: 'shared-gate' },
  });
  await workGraph.addWorkGraphEdge({
    graphId: secondGraphId,
    id: 'we_second_gate',
    fromNodeId: 'wn_second_upstream',
    toNodeId: 'wn_second_downstream',
    condition: { kind: 'manual', gateId: 'shared-gate' },
  });

  await assert.rejects(
    () =>
      workGraph.gateResolve({
        gateId: 'shared-gate',
        reason: 'operator approval',
        decision: 'approved',
      }),
    /ambiguous/,
  );

  const resolved = await workGraph.gateResolve({
    graphId: secondGraphId,
    edgeId: 'we_second_gate',
    gateId: 'shared-gate',
    reason: 'operator approval',
    decision: 'approved',
  });

  assert.equal(resolved.graph.graph.id, secondGraphId);
  assert.equal(workGraph.getWorkGraph({ graphId: firstGraphId }).graph.gates.length, 0);
  assert.equal(
    workGraph.getWorkGraph({ graphId: secondGraphId }).graph.gates[0]?.edgeId,
    'we_second_gate',
  );
});

test('manual gate evaluation uses the latest resolution for the edge', async () => {
  const { backlog, workGraph } = await freshStores();
  const upstream = await createReadyBacklogItem(backlog, 'Gate upstream');
  const downstream = await createReadyBacklogItem(backlog, 'Gate downstream');
  const graph = await workGraph.createWorkGraph(
    {
      project: 'farmslot-farm',
      title: 'Corrected gate graph',
    },
    { kind: 'system' },
  );
  const graphId = graph.graph.graph.id;
  await workGraph.addWorkGraphNode({
    graphId,
    id: 'wn_gate_upstream',
    backlogItemId: upstream.item.id,
  });
  await workGraph.addWorkGraphNode({
    graphId,
    id: 'wn_gate_downstream',
    backlogItemId: downstream.item.id,
  });
  await workGraph.addWorkGraphEdge({
    graphId,
    id: 'we_corrected_gate',
    fromNodeId: 'wn_gate_upstream',
    toNodeId: 'wn_gate_downstream',
    condition: { kind: 'manual', gateId: 'corrected-gate' },
  });
  await workGraph.activateWorkGraph({ graphId });

  await workGraph.gateResolve({
    graphId,
    edgeId: 'we_corrected_gate',
    gateId: 'corrected-gate',
    reason: 'not yet',
    decision: 'rejected',
  });
  assert.equal(
    workGraph.getWorkGraph({ graphId }).graph.edges.find((edge) => edge.id === 'we_corrected_gate')
      ?.status,
    'failed',
  );

  await workGraph.gateResolve({
    graphId,
    edgeId: 'we_corrected_gate',
    gateId: 'corrected-gate',
    reason: 'approved after correction',
    decision: 'approved',
  });
  const projection = workGraph.getWorkGraph({ graphId }).graph;
  assert.equal(
    projection.edges.find((edge) => edge.id === 'we_corrected_gate')?.status,
    'satisfied',
  );
  assert.equal(projection.nodes.find((node) => node.id === 'wn_gate_downstream')?.status, 'queued');
  assert.equal(
    projection.ledger.some(
      (entry) => entry.nodeId === 'wn_gate_downstream' && entry.actionKind === 'enqueue',
    ),
    true,
  );
  assert.equal(projection.gates.length, 2);
  assert.equal(projection.gates[1]?.decision, 'approved');
});

test('mark-ready unlock is idempotent across repeated scheduler ticks', async () => {
  const { backlog, runs, workGraph } = await freshStores();
  const upstream = await createReadyBacklogItem(backlog, 'Mark ready upstream');
  const downstream = await backlog.createBacklogItem(
    {
      project: 'farmslot-farm',
      title: 'Mark ready downstream',
      sourceKind: 'manual',
      flowType: 'dev',
      status: 'candidate',
    },
    { kind: 'system' },
  );
  const graph = await workGraph.createWorkGraph(
    {
      project: 'farmslot-farm',
      title: 'Mark ready graph',
    },
    { kind: 'system' },
  );
  const graphId = graph.graph.graph.id;
  await workGraph.addWorkGraphNode({
    graphId,
    id: 'wn_mark_upstream',
    backlogItemId: upstream.item.id,
  });
  await workGraph.addWorkGraphNode({
    graphId,
    id: 'wn_mark_downstream',
    backlogItemId: downstream.item.id,
  });
  await workGraph.addWorkGraphEdge({
    graphId,
    id: 'we_mark_ready',
    fromNodeId: 'wn_mark_upstream',
    toNodeId: 'wn_mark_downstream',
    condition: { kind: 'family-done' },
    unlock: { kind: 'mark-ready' },
  });
  await workGraph.activateWorkGraph({ graphId });
  const upstreamRun = runs.createRun({
    flowType: 'dev',
    project: 'farmslot-farm',
    ticketOrPr: upstream.item.sourceRef,
    backlogItemId: upstream.item.id,
    workGraphId: graphId,
    workNodeId: 'wn_mark_upstream',
  });
  runs.updateRun(upstreamRun.id, { status: 'done', completedAt: new Date().toISOString() });

  await workGraph.schedulerTick({ graphId });
  await workGraph.schedulerTick({ graphId });

  const projection = workGraph.getWorkGraph({ graphId }).graph;
  assert.equal(projection.nodes.find((node) => node.id === 'wn_mark_downstream')?.status, 'ready');
  assert.equal(
    projection.ledger.filter(
      (entry) =>
        entry.nodeId === 'wn_mark_downstream' &&
        entry.actionKind === 'mark-ready' &&
        entry.status === 'completed',
    ).length,
    1,
  );
});

test('failed required upstream edges move dependents to needs-attention', async () => {
  const { backlog, runs, workGraph } = await freshStores();
  const upstream = await createReadyBacklogItem(backlog, 'Failed upstream task');
  const downstream = await createReadyBacklogItem(backlog, 'Blocked downstream task');
  const graph = await workGraph.createWorkGraph(
    {
      project: 'farmslot-farm',
      title: 'Failure graph',
    },
    { kind: 'system' },
  );
  const graphId = graph.graph.graph.id;
  await workGraph.addWorkGraphNode({
    graphId,
    id: 'wn_failed_upstream',
    backlogItemId: upstream.item.id,
  });
  await workGraph.addWorkGraphNode({
    graphId,
    id: 'wn_blocked_downstream',
    backlogItemId: downstream.item.id,
  });
  await workGraph.addWorkGraphEdge({
    graphId,
    id: 'we_failed_dependency',
    fromNodeId: 'wn_failed_upstream',
    toNodeId: 'wn_blocked_downstream',
    condition: { kind: 'family-done' },
  });
  await workGraph.activateWorkGraph({ graphId });
  const upstreamRun = runs.createRun({
    flowType: 'dev',
    project: 'farmslot-farm',
    ticketOrPr: upstream.item.sourceRef,
    backlogItemId: upstream.item.id,
    workGraphId: graphId,
    workNodeId: 'wn_failed_upstream',
  });
  runs.updateRun(upstreamRun.id, { status: 'failed', completedAt: new Date().toISOString() });

  await workGraph.schedulerTick({ graphId });

  const projection = workGraph.getWorkGraph({ graphId }).graph;
  assert.equal(projection.graph.status, 'needs-attention');
  assert.equal(
    projection.edges.find((edge) => edge.id === 'we_failed_dependency')?.status,
    'failed',
  );
  const blocked = projection.nodes.find((node) => node.id === 'wn_blocked_downstream');
  assert.equal(blocked?.status, 'needs-attention');
  assert.equal(blocked?.waitingOn[0]?.edgeId, 'we_failed_dependency');
});

test('implicit backlog node ids stay unique for long similar titles', async () => {
  const { backlog, workGraph } = await freshStores();
  const first = await createReadyBacklogItem(
    backlog,
    'Roadmap graph composer implementation shared prefix API slice',
  );
  const second = await createReadyBacklogItem(
    backlog,
    'Roadmap graph composer implementation shared prefix UI slice',
  );
  const graph = await workGraph.createWorkGraph(
    {
      project: 'farmslot-farm',
      title: 'Implicit node id graph',
    },
    { kind: 'system' },
  );
  const graphId = graph.graph.graph.id;

  await workGraph.addWorkGraphNode({ graphId, backlogItemId: first.item.id });
  const projection = await workGraph.addWorkGraphNode({ graphId, backlogItemId: second.item.id });

  assert.equal(projection.graph.nodes.length, 2);
  assert.equal(new Set(projection.graph.nodes.map((node) => node.id)).size, 2);
});

test('planning graph removal detaches backlog nodes and removes incident edges', async () => {
  const { backlog, workGraph } = await freshStores();
  const first = await createReadyBacklogItem(backlog, 'Composable first task');
  const second = await createReadyBacklogItem(backlog, 'Composable second task');
  const graph = await workGraph.createWorkGraph(
    {
      project: 'farmslot-farm',
      title: 'Editable planning graph',
    },
    { kind: 'system' },
  );
  const graphId = graph.graph.graph.id;

  await workGraph.addWorkGraphNode({ graphId, id: 'wn_first', backlogItemId: first.item.id });
  await workGraph.addWorkGraphNode({ graphId, id: 'wn_second', backlogItemId: second.item.id });
  await workGraph.addWorkGraphEdge({
    graphId,
    id: 'we_first_second',
    fromNodeId: 'wn_first',
    toNodeId: 'wn_second',
    condition: { kind: 'family-done' },
  });

  let linked = backlog.getBacklogItemSnapshot(first.item.id);
  assert.equal(linked?.workGraphId, graphId);
  assert.equal(linked?.workNodeId, 'wn_first');
  await assert.rejects(() => backlog.deleteBacklogItem(first.item.id), /linked to a work graph/);

  const withoutEdge = await workGraph.removeWorkGraphEdge({ graphId, edgeId: 'we_first_second' });
  assert.equal(withoutEdge.graph.edges.length, 0);

  await workGraph.addWorkGraphEdge({
    graphId,
    id: 'we_first_second_again',
    fromNodeId: 'wn_first',
    toNodeId: 'wn_second',
    condition: { kind: 'family-done' },
  });
  const withoutNode = await workGraph.removeWorkGraphNode({ graphId, nodeId: 'wn_first' });
  assert.equal(
    withoutNode.graph.nodes.some((node) => node.id === 'wn_first'),
    false,
  );
  assert.equal(withoutNode.graph.edges.length, 0);
  linked = backlog.getBacklogItemSnapshot(first.item.id);
  assert.equal(linked?.workGraphId, undefined);
  assert.equal(linked?.workNodeId, undefined);
});

test('removing a queued step from an active graph takes it off the queue', async () => {
  const { backlog, queue, workGraph } = await freshStores();
  const item = await createReadyBacklogItem(backlog, 'Active graph task');
  const graph = await workGraph.createWorkGraph(
    {
      project: 'farmslot-farm',
      title: 'Active graph',
    },
    { kind: 'system' },
  );
  const graphId = graph.graph.graph.id;
  await workGraph.addWorkGraphNode({ graphId, id: 'wn_active', backlogItemId: item.item.id });
  await workGraph.activateWorkGraph({ graphId });

  const queued = () => queue.getQueueSnapshot().filter((row) => row.workGraphId === graphId);
  assert.equal(queued().length, 1);
  const removed = await workGraph.removeWorkGraphNode({ graphId, nodeId: 'wn_active' });
  assert.equal(removed.graph.nodes.length, 0);
  assert.equal(queued().length, 0);
  assert.equal(backlog.getBacklogItemSnapshot(item.item.id)?.status, 'ready');
  await assert.rejects(
    () => workGraph.removeWorkGraphEdge({ graphId, edgeId: 'we_missing' }),
    /Work edge not found: we_missing/,
  );
});

test('a succeeded node is reclaimed once its run is deleted and the item reopened', async () => {
  const { backlog, queue, runs, workGraph } = await freshStores();
  const created = await createReadyBacklogItem(backlog, 'Redispatch after delete');
  const graph = await workGraph.createWorkGraph(
    {
      project: 'farmslot-farm',
      title: 'Redispatch graph',
    },
    { kind: 'system' },
  );
  const graphId = graph.graph.graph.id;
  const nodeId = 'wn_succeeded_reclaim';
  await workGraph.addWorkGraphNode({ graphId, id: nodeId, backlogItemId: created.item.id });
  await workGraph.activateWorkGraph({ graphId });

  const queued = queue
    .getQueueSnapshot()
    .find((item) => item.workGraphId === graphId && item.workNodeId === nodeId);
  assert.ok(queued);
  const run = runs.createRun({
    flowType: 'dev',
    project: 'farmslot-farm',
    ticketOrPr: created.item.sourceRef,
    backlogItemId: created.item.id,
    workGraphId: graphId,
    workNodeId: nodeId,
  });
  await backlog.markBacklogRunStarted(queued, run);
  queue.removeQueueItemInternal(queued.id, 'test-dispatch-started');
  runs.updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
  await workGraph.schedulerTick({ graphId });

  // The run is deleted and the operator reopens the item to run it again — the
  // exact recovery after a run that finished wrongly.
  await runs.deleteRun(run.id);
  await backlog.markBacklogItemReady({ itemId: created.item.id });

  // Without reclaiming a succeeded node this returns nothing to do, and the UI
  // reports only that the node succeeded while no run is ever created.
  const retick = await workGraph.schedulerTick({ graphId });
  const node = retick.graphs[0]?.nodes.find((n) => n.id === nodeId);
  assert.notEqual(node?.status, 'succeeded');
  assert.equal(node?.latestRunId, undefined);
  assert.equal(node?.currentFamilyId, undefined);

  // The tick's snapshot write is fire-and-forget; let it land before the suite's
  // after-hook removes the temp dir, or the write races rmdir into ENOTEMPTY.
  await queue.persistQueueNow();
  await new Promise((resolve) => setTimeout(resolve, 25));
});

test('waiting node after fail+delete reclaims and re-enqueues despite completed ledger', async () => {
  // Live bug: TAT-3214 stayed status=waiting with empty waitingOn after the run
  // was deleted. Upstream edges were satisfied and enqueue ledger was completed,
  // so Dispatch reported "still waiting on upstream" and never re-queued.
  const { backlog, queue, runs, workGraph } = await freshStores();
  const created = await createReadyBacklogItem(backlog, 'Waiting stuck after delete');
  const graph = await workGraph.createWorkGraph(
    {
      project: 'farmslot-farm',
      title: 'Waiting reclaim graph',
    },
    { kind: 'system' },
  );
  const graphId = graph.graph.graph.id;
  const nodeId = 'wn_waiting_reclaim';
  await workGraph.addWorkGraphNode({ graphId, id: nodeId, backlogItemId: created.item.id });
  await workGraph.activateWorkGraph({ graphId });

  const queued = queue
    .getQueueSnapshot()
    .find((item) => item.workGraphId === graphId && item.workNodeId === nodeId);
  assert.ok(queued);
  const run = runs.createRun({
    flowType: 'dev',
    project: 'farmslot-farm',
    ticketOrPr: created.item.sourceRef,
    backlogItemId: created.item.id,
    workGraphId: graphId,
    workNodeId: nodeId,
  });
  await backlog.markBacklogRunStarted(queued, run);
  queue.removeQueueItemInternal(queued.id, 'test-dispatch-started');
  runs.updateRun(run.id, { status: 'failed', completedAt: new Date().toISOString() });
  await backlog.markBacklogRunObserved({ ...run, status: 'failed' } as never);
  await runs.deleteRun(run.id);
  await backlog.markBacklogRunReleased(run.id);
  await backlog.markBacklogItemReady({ itemId: created.item.id });

  // Force the stuck shape: waiting + empty waitingOn + no latestRunId, while the
  // completed enqueue ledger from the first dispatch remains.
  await new Promise((resolve) => setTimeout(resolve, 25));
  const graphFile = path.join(process.env.FARMSLOT_WORK_GRAPH_DIR!, `${graphId}.json`);
  const snapshot = JSON.parse(await readFile(graphFile, 'utf-8')) as {
    nodes: Array<{
      id: string;
      status: string;
      waitingOn?: unknown[];
      latestRunId?: string;
      currentFamilyId?: string;
      currentRootRunId?: string;
    }>;
    ledger: Array<{ nodeId: string; actionKind: string; status: string }>;
  };
  const persisted = snapshot.nodes.find((node) => node.id === nodeId);
  assert.ok(persisted);
  persisted.status = 'waiting';
  persisted.waitingOn = [];
  delete persisted.latestRunId;
  delete persisted.currentFamilyId;
  delete persisted.currentRootRunId;
  assert.ok(
    snapshot.ledger.some(
      (entry) =>
        entry.nodeId === nodeId && entry.actionKind === 'enqueue' && entry.status === 'completed',
    ),
    'expected completed enqueue ledger from the first dispatch',
  );
  await writeFile(graphFile, JSON.stringify(snapshot, null, 2), 'utf-8');
  await workGraph.loadWorkGraphs();

  const retick = await workGraph.schedulerTick({ graphId, forceEnqueue: true });
  const node = retick.graphs[0]?.nodes.find((candidate) => candidate.id === nodeId);
  assert.equal(node?.status, 'queued');
  assert.equal(node?.latestRunId, undefined);
  assert.ok(
    queue
      .getQueueSnapshot()
      .some((item) => item.workGraphId === graphId && item.workNodeId === nodeId),
  );
  await queue.persistQueueNow();
  await new Promise((resolve) => setTimeout(resolve, 25));
});

test('a merged upstream unblocks its dependent', async () => {
  // The evidence check used to cast Run to a shape carrying prState/mergedAt.
  // Run declared neither and nothing wrote them, so this edge stayed pending no
  // matter what shipped — every `merged` edge in every graph was unsatisfiable.
  const { backlog, runs, workGraph } = await freshStores();
  const upstream = await createReadyBacklogItem(backlog, 'Upstream that ships');
  const downstream = await createReadyBacklogItem(backlog, 'Dependent waiting on the merge');
  const graph = await workGraph.createWorkGraph(
    {
      project: 'cross-project-epic',
      title: 'Merged evidence graph',
    },
    { kind: 'system' },
  );
  const graphId = graph.graph.graph.id;
  await workGraph.addWorkGraphNode({ graphId, id: 'wn_upstream', backlogItemId: upstream.item.id });
  await workGraph.addWorkGraphNode({
    graphId,
    id: 'wn_downstream',
    backlogItemId: downstream.item.id,
  });
  await workGraph.addWorkGraphEdge({
    graphId,
    id: 'we_upstream_merged',
    fromNodeId: 'wn_upstream',
    toNodeId: 'wn_downstream',
    condition: { kind: 'merged', targetRef: 'main' },
    unlock: { kind: 'enqueue' },
  });
  await workGraph.activateWorkGraph({ graphId });

  const upstreamRun = runs.createRun({
    flowType: 'dev',
    project: 'farmslot-farm',
    ticketOrPr: upstream.item.sourceRef,
    backlogItemId: upstream.item.id,
    workGraphId: graphId,
    workNodeId: 'wn_upstream',
  });

  runs.updateRun(upstreamRun.id, { status: 'done', completedAt: new Date().toISOString() });
  await workGraph.schedulerTick({ graphId });
  assert.equal(
    workGraph.getWorkGraph({ graphId }).graph.edges.find((e) => e.id === 'we_upstream_merged')
      ?.status,
    'pending',
    'a done run is not evidence of a merge on its own',
  );

  runs.updateRun(upstreamRun.id, {
    prNumber: 404,
    prState: 'MERGED',
    mergedAt: new Date().toISOString(),
  });
  await workGraph.schedulerTick({ graphId });
  await workGraph.schedulerTick({ graphId });

  const projection = workGraph.getWorkGraph({ graphId }).graph;
  const edge = projection.edges.find((e) => e.id === 'we_upstream_merged');
  assert.equal(edge?.status, 'satisfied');
  assert.equal(edge?.evidence?.prNumber, 404);
  assert.notEqual(
    projection.nodes.find((node) => node.id === 'wn_downstream')?.status,
    'waiting',
    'the dependent must not still be waiting on an upstream that merged',
  );
});

test('a targeted tick recomputes a graph stranded in needs-attention', async () => {
  // needs-attention was excluded from every tick, so a graph that reached it
  // could never be reprocessed — not even after the flagged condition cleared.
  const { backlog, workGraph } = await freshStores();
  const upstream = await createReadyBacklogItem(backlog, 'Upstream');
  const downstream = await createReadyBacklogItem(backlog, 'Dependent');
  const graph = await workGraph.createWorkGraph(
    {
      project: 'cross-project-epic',
      title: 'Stranded graph',
    },
    { kind: 'system' },
  );
  const graphId = graph.graph.graph.id;
  await workGraph.addWorkGraphNode({ graphId, id: 'wn_upstream', backlogItemId: upstream.item.id });
  await workGraph.addWorkGraphNode({
    graphId,
    id: 'wn_downstream',
    backlogItemId: downstream.item.id,
  });
  await workGraph.addWorkGraphEdge({
    graphId,
    id: 'we_upstream_gate',
    fromNodeId: 'wn_upstream',
    toNodeId: 'wn_downstream',
    condition: { kind: 'manual', gateId: 'needs-approval' },
    unlock: { kind: 'enqueue' },
  });
  await workGraph.activateWorkGraph({ graphId });

  // Force the regression the scheduler punishes: a blocked node that had already
  // gone active. This flags both node and graph needs-attention.
  await workGraph.updateWorkGraphNode({ graphId, nodeId: 'wn_downstream', status: 'ready' });
  await workGraph.schedulerTick({ graphId });
  assert.equal(workGraph.getWorkGraph({ graphId }).graph.graph.status, 'needs-attention');

  await workGraph.schedulerTick({ graphId });
  const stranded = workGraph.getWorkGraph({ graphId }).graph;
  assert.equal(
    stranded.nodes
      .find((node) => node.id === 'wn_downstream')
      ?.waitingOn.filter((entry) => entry.kind === 'policy').length,
    0,
    'a targeted tick must recompute the node instead of leaving the policy strand pinned',
  );
  assert.equal(stranded.graph.status, 'waiting');
});

test('a run queued behind a scoped resource claim reports the node as waiting on a resource', async () => {
  const { backlog, queue, runs, workGraph } = await freshStores();
  const created = await createReadyBacklogItem(backlog, 'Waiting on a shared device');
  const graph = await workGraph.createWorkGraph(
    { project: 'farmslot-farm', title: 'Resource wait graph' },
    { kind: 'system' },
  );
  const graphId = graph.graph.graph.id;
  const nodeId = 'wn_resource_wait';
  await workGraph.addWorkGraphNode({ graphId, id: nodeId, backlogItemId: created.item.id });
  await workGraph.activateWorkGraph({ graphId });
  const queued = queue
    .getQueueSnapshot()
    .find((item) => item.workGraphId === graphId && item.workNodeId === nodeId);
  assert.ok(queued);
  const run = runs.createRun({
    flowType: 'dev',
    project: 'farmslot-farm',
    ticketOrPr: created.item.sourceRef,
    backlogItemId: created.item.id,
    workGraphId: graphId,
    workNodeId: nodeId,
  });
  await backlog.markBacklogRunStarted(queued, run);
  queue.removeQueueItemInternal(queued.id, 'test-dispatch-started');

  runs.updateRun(run.id, {
    status: 'monitoring',
    resourcePosture: {
      posture: 'active',
      policySource: 'framework-default',
      capabilities: [],
      workerRetained: true,
      resourceWait: {
        capabilityId: 'recording',
        claimId: 'capture-helper',
        scope: 'fleet',
        phase: 'queued',
        blockingOwner: { runId: 'run-holder' },
        queuedLeaseId: 'cap-queued',
        position: 2,
        since: new Date().toISOString(),
        reason: "Resource 'capture-helper' is claimed at fleet scope",
      },
      updatedAt: new Date().toISOString(),
    },
  });

  const waiting = await workGraph.schedulerTick({ graphId });
  const blocked = waiting.graphs[0]?.nodes.find((candidate) => candidate.id === nodeId);
  assert.equal(blocked?.status, 'waiting');
  assert.equal(blocked?.waitingOn[0]?.kind, 'resource');
  assert.match(blocked?.waitingOn[0]?.detail ?? '', /capture-helper/);
  assert.match(blocked?.waitingOn[0]?.detail ?? '', /run-holder/);
  // A non-empty reason is what keeps this node clear of the stuck-shape
  // reclaim: a waiting node with an empty `waitingOn` is reset to `ready` and
  // re-dispatched, which would abandon the place this run holds in the queue.
  assert.equal(blocked?.latestRunId, run.id);
  assert.ok(
    !queue
      .getQueueSnapshot()
      .some((item) => item.workGraphId === graphId && item.workNodeId === nodeId),
    'a node waiting on a resource is not re-enqueued',
  );

  // A gate outranks the queue place, and both reconciliation passes must agree:
  // reading them in different orders made the node flip between `gated` and
  // `waiting` on alternating ticks.
  runs.updateRun(run.id, { status: 'human-gating' });
  const gated = await workGraph.schedulerTick({ graphId });
  const gatedNode = gated.graphs[0]?.nodes.find((candidate) => candidate.id === nodeId);
  assert.equal(gatedNode?.status, 'gated');
  assert.deepEqual(
    gatedNode?.waitingOn.filter((reason) => reason.kind === 'resource'),
    [],
    'a gate needs a person; a queue place does not, so it must not mask the gate',
  );
  runs.updateRun(run.id, { status: 'monitoring' });

  // A RESERVATION is still a wait, and the one that matters most: the claim is
  // held for this run with no provider behind it, so a node that stops here is
  // a fleet device nobody can use. Reporting nothing would make it read as
  // ordinary running work.
  runs.updateRun(run.id, {
    resourcePosture: {
      posture: 'active',
      policySource: 'framework-default',
      capabilities: [],
      workerRetained: true,
      resourceWait: {
        capabilityId: 'recording',
        claimId: 'capture-helper',
        scope: 'fleet',
        phase: 'granted',
        blockingOwner: { runId: 'run-holder' },
        queuedLeaseId: 'cap-queued',
        position: 0,
        since: new Date().toISOString(),
        reason: "Resource 'capture-helper' is reserved for this run",
      },
      updatedAt: new Date().toISOString(),
    },
  });
  const granted = await workGraph.schedulerTick({ graphId });
  const grantedNode = granted.graphs[0]?.nodes.find((candidate) => candidate.id === nodeId);
  assert.equal(grantedNode?.status, 'waiting');
  assert.equal(grantedNode?.waitingOn[0]?.kind, 'resource');
  assert.match(grantedNode?.waitingOn[0]?.detail ?? '', /granted 'capture-helper'/);

  // Granted and completed: the wait must not survive on the node.
  runs.updateRun(run.id, {
    resourcePosture: {
      posture: 'active',
      policySource: 'framework-default',
      capabilities: [],
      workerRetained: true,
      updatedAt: new Date().toISOString(),
    },
  });
  const served = await workGraph.schedulerTick({ graphId });
  const running = served.graphs[0]?.nodes.find((candidate) => candidate.id === nodeId);
  assert.equal(running?.status, 'running');
  assert.deepEqual(running?.waitingOn, []);

  await queue.persistQueueNow();
  await new Promise((resolve) => setTimeout(resolve, 25));
});

async function stackedGraph(title: string) {
  const stores = await freshStores();
  const { backlog, queue, runs, workGraph } = stores;
  const upstream = await createReadyBacklogItem(backlog, `${title} upstream`);
  const downstream = await createReadyBacklogItem(backlog, `${title} downstream`);
  const graph = await workGraph.createWorkGraph(
    { project: 'farmslot-farm', title },
    { kind: 'system' },
  );
  const graphId = graph.graph.graph.id;
  await workGraph.addWorkGraphNode({ graphId, id: 'wn_up', backlogItemId: upstream.item.id });
  await workGraph.addWorkGraphNode({ graphId, id: 'wn_down', backlogItemId: downstream.item.id });
  await workGraph.addWorkGraphEdge({
    graphId,
    id: 'we_stack',
    fromNodeId: 'wn_up',
    toNodeId: 'wn_down',
    condition: { kind: 'published' },
  });
  await workGraph.addWorkGraphEdge({
    graphId,
    id: 'we_rebase',
    fromNodeId: 'wn_up',
    toNodeId: 'wn_down',
    condition: { kind: 'merged' },
    blocks: 'completion',
    unlock: { kind: 'rebase-onto', flow: 'update-branch' },
  });
  await workGraph.activateWorkGraph({ graphId });
  const startRun = async (nodeId: string, itemId: string, ticket: string) => {
    const queued = queue
      .getQueueSnapshot()
      .find((item) => item.workGraphId === graphId && item.workNodeId === nodeId);
    assert.ok(queued, `${nodeId} must be queued before it starts`);
    const run = runs.createRun({
      flowType: 'dev',
      project: 'farmslot-farm',
      ticketOrPr: ticket,
      backlogItemId: itemId,
      workGraphId: graphId,
      workNodeId: nodeId,
    });
    await backlog.markBacklogRunStarted(queued, run);
    queue.removeQueueItemInternal(queued.id, 'test-dispatch-started');
    return run;
  };
  return { ...stores, graphId, upstream, downstream, startRun };
}

test('a published edge holds the stacked node until the upstream PR is pushed', async () => {
  const { graphId, runs, upstream, workGraph, startRun } = await stackedGraph('Stack wait');
  const planned = workGraph.getWorkGraph({ graphId }).graph;
  assert.deepEqual(
    planned.nodes.find((node) => node.id === 'wn_down')?.upstreamBaseNodeIds,
    ['wn_up'],
    'the published edge records the stack base on the downstream node',
  );

  const upstreamRun = await startRun('wn_up', upstream.item.id, upstream.item.sourceRef!);
  runs.updateRun(upstreamRun.id, { branch: 'feat/upstream', status: 'monitoring' });
  let projection = (await workGraph.schedulerTick({ graphId })).graphs[0]!;
  assert.equal(projection.edges.find((edge) => edge.id === 'we_stack')?.status, 'pending');
  assert.equal(projection.nodes.find((node) => node.id === 'wn_down')?.status, 'waiting');
  assert.throws(
    () => workGraph.stackBaseForNode(graphId, 'wn_down'),
    /no published PR/,
    'an unpublished upstream is never a stack base',
  );

  runs.updateRun(upstreamRun.id, { prNumber: 41, prState: 'OPEN' });
  projection = (await workGraph.schedulerTick({ graphId })).graphs[0]!;
  const edge = projection.edges.find((candidate) => candidate.id === 'we_stack');
  assert.equal(edge?.status, 'satisfied');
  assert.equal(edge?.evidence?.prNumber, 41);
  assert.equal(projection.nodes.find((node) => node.id === 'wn_down')?.status, 'queued');
  assert.deepEqual(workGraph.stackBaseForNode(graphId, 'wn_down'), {
    upstreamNodeId: 'wn_up',
    upstreamRunId: upstreamRun.id,
    baseBranch: 'feat/upstream',
    upstreamPrNumber: 41,
  });
  assert.equal(workGraph.stackBaseForNode(graphId, 'wn_up'), null, 'the bottom has no base');

  runs.updateRun(upstreamRun.id, { prState: 'MERGED', mergedAt: new Date().toISOString() });
  assert.equal(
    workGraph.stackBaseForNode(graphId, 'wn_down'),
    null,
    'a run starting after the upstream merged starts from the default branch',
  );
});

test('a node takes one stack base and removing the edge clears it', async () => {
  const { backlog, workGraph } = await freshStores();
  const items = await Promise.all(
    ['First base', 'Second base', 'Stacked'].map((title) => createReadyBacklogItem(backlog, title)),
  );
  const graph = await workGraph.createWorkGraph(
    { project: 'farmslot-farm', title: 'One base' },
    { kind: 'system' },
  );
  const graphId = graph.graph.graph.id;
  for (const [index, id] of ['wn_a', 'wn_b', 'wn_c'].entries()) {
    await workGraph.addWorkGraphNode({ graphId, id, backlogItemId: items[index]!.item.id });
  }
  await workGraph.addWorkGraphEdge({
    graphId,
    id: 'we_a_c',
    fromNodeId: 'wn_a',
    toNodeId: 'wn_c',
    condition: { kind: 'published' },
  });
  await assert.rejects(
    workGraph.addWorkGraphEdge({
      graphId,
      fromNodeId: 'wn_b',
      toNodeId: 'wn_c',
      condition: { kind: 'published' },
    }),
    /already stacks on wn_a/,
  );
  await workGraph.removeWorkGraphEdge({ graphId, edgeId: 'we_a_c' });
  assert.equal(
    workGraph.getWorkGraph({ graphId }).graph.nodes.find((node) => node.id === 'wn_c')
      ?.upstreamBaseNodeIds,
    undefined,
  );
});

test('after the upstream merges, rebase-onto retargets the stacked PR to the default branch', async (t) => {
  const { downstream, graphId, runs, upstream, workGraph, startRun } =
    await stackedGraph('Stack retarget');
  const retargeted: string[] = [];
  workGraph.setStackRetargeterForTests(async (run) => {
    retargeted.push(run.id);
    return { base: 'main', result: `retargeted:#${run.prNumber}->main; updated from main` };
  });
  t.after(() => workGraph.setStackRetargeterForTests(null));

  const upstreamPr = nextPairPr++;
  const downstreamPr = nextPairPr++;
  const upstreamRun = await startRun('wn_up', upstream.item.id, upstream.item.sourceRef!);
  runs.updateRun(upstreamRun.id, {
    branch: 'feat/upstream',
    prNumber: upstreamPr,
    prState: 'OPEN',
    status: 'monitoring',
  });
  await workGraph.schedulerTick({ graphId });
  const downstreamRun = await startRun('wn_down', downstream.item.id, downstream.item.sourceRef!);
  runs.updateRun(downstreamRun.id, {
    branch: 'feat/downstream',
    prNumber: downstreamPr,
    status: 'monitoring',
    stack: {
      upstreamNodeId: 'wn_up',
      upstreamRunId: upstreamRun.id,
      baseBranch: 'feat/upstream',
      upstreamPrNumber: upstreamPr,
    },
  });
  await workGraph.schedulerTick({ graphId });
  assert.deepEqual(retargeted, [], 'nothing moves while the upstream PR is open');

  runs.updateRun(upstreamRun.id, { prState: 'MERGED', mergedAt: new Date().toISOString() });
  await workGraph.schedulerTick({ graphId });
  const projection = (await workGraph.schedulerTick({ graphId })).graphs[0]!;

  assert.deepEqual(retargeted, [downstreamRun.id], 'retargeted exactly once across ticks');
  assert.equal(runs.getRun(downstreamRun.id)?.stack?.retargetedTo, 'main');
  const node = projection.nodes.find((candidate) => candidate.id === 'wn_down');
  assert.equal(node?.status, 'running', 'the stacked node keeps tracking its run');
  assert.notEqual(projection.graph.status, 'needs-attention');
  const ledger = projection.ledger.filter(
    (entry) => entry.nodeId === 'wn_down' && entry.actionKind === 'rebase-onto',
  );
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0]?.status, 'completed');
  assert.equal(ledger[0]?.result, `retargeted:#${downstreamPr}->main; updated from main`);
});

test('a manual rebase edge from a non-base node keeps operator attention on a stacked node', async (t) => {
  const { backlog, workGraph } = await freshStores();
  const items = await Promise.all(
    ['Base', 'Other', 'Stacked'].map((title) => createReadyBacklogItem(backlog, title)),
  );
  const graph = await workGraph.createWorkGraph(
    { project: 'farmslot-farm', title: 'Mixed rebase edges' },
    { kind: 'system' },
  );
  const graphId = graph.graph.graph.id;
  for (const [index, id] of ['wn_base', 'wn_other', 'wn_stacked'].entries()) {
    await workGraph.addWorkGraphNode({ graphId, id, backlogItemId: items[index]!.item.id });
  }
  await workGraph.addWorkGraphEdge({
    graphId,
    fromNodeId: 'wn_base',
    toNodeId: 'wn_stacked',
    condition: { kind: 'published' },
  });
  await workGraph.addWorkGraphEdge({
    graphId,
    id: 'we_other_rebase',
    fromNodeId: 'wn_other',
    toNodeId: 'wn_stacked',
    condition: { kind: 'manual', gateId: 'other-merged' },
    blocks: 'completion',
    unlock: { kind: 'rebase-onto', flow: 'update-branch' },
  });
  const retargeted: string[] = [];
  workGraph.setStackRetargeterForTests(async (run) => {
    retargeted.push(run.id);
    return { base: 'main', result: 'retargeted' };
  });
  t.after(() => workGraph.setStackRetargeterForTests(null));
  await workGraph.updateWorkGraphNode({ graphId, nodeId: 'wn_stacked', status: 'succeeded' });
  await workGraph.gateResolve({
    graphId,
    edgeId: 'we_other_rebase',
    gateId: 'other-merged',
    reason: 'other merged',
    decision: 'approved',
  });
  await workGraph.activateWorkGraph({ graphId });
  const projection = (await workGraph.schedulerTick({ graphId })).graphs[0]!;
  const node = projection.nodes.find((candidate) => candidate.id === 'wn_stacked');
  assert.equal(node?.status, 'needs-attention');
  assert.match(node?.waitingOn[0]?.detail ?? '', /rebase-onto unlock requires/);
  assert.deepEqual(retargeted, []);
});

test('upstreamBaseNodeIds without a published edge does not stack and keeps operator attention', async () => {
  const { backlog, runs, workGraph } = await freshStores();
  const items = await Promise.all(
    ['Legacy base', 'Legacy dependent'].map((title) => createReadyBacklogItem(backlog, title)),
  );
  const graph = await workGraph.createWorkGraph(
    { project: 'farmslot-farm', title: 'Legacy base field' },
    { kind: 'system' },
  );
  const graphId = graph.graph.graph.id;
  await workGraph.addWorkGraphNode({ graphId, id: 'wn_base', backlogItemId: items[0]!.item.id });
  await workGraph.addWorkGraphNode({ graphId, id: 'wn_dep', backlogItemId: items[1]!.item.id });
  await workGraph.addWorkGraphEdge({
    graphId,
    id: 'we_legacy_rebase',
    fromNodeId: 'wn_base',
    toNodeId: 'wn_dep',
    condition: { kind: 'manual', gateId: 'legacy-merged' },
    blocks: 'completion',
    unlock: { kind: 'rebase-onto', flow: 'update-branch' },
  });
  await workGraph.updateWorkGraphNode({
    graphId,
    nodeId: 'wn_dep',
    baseRef: 'main',
    upstreamBaseNodeIds: ['wn_base'],
    status: 'succeeded',
  });
  const baseRun = runs.createRun({
    flowType: 'dev',
    project: 'farmslot-farm',
    ticketOrPr: 'LEGACY-1',
    workGraphId: graphId,
    workNodeId: 'wn_base',
  });
  runs.updateRun(baseRun.id, { branch: 'feat/legacy', prNumber: 7, prState: 'OPEN' });
  await workGraph.gateResolve({
    graphId,
    edgeId: 'we_legacy_rebase',
    gateId: 'legacy-merged',
    reason: 'merged',
    decision: 'approved',
  });
  await workGraph.activateWorkGraph({ graphId });
  const projection = (await workGraph.schedulerTick({ graphId })).graphs[0]!;
  assert.equal(workGraph.stackBaseForNode(graphId, 'wn_dep'), null);
  const node = projection.nodes.find((candidate) => candidate.id === 'wn_dep');
  assert.equal(node?.status, 'needs-attention');
  assert.match(node?.waitingOn[0]?.detail ?? '', /rebase-onto unlock requires/);
});

test('a closed observation of the upstream PR wins over an older run that never saw it', async () => {
  const { graphId, runs, upstream, workGraph, startRun } = await stackedGraph('Stack closed');
  const upstreamRun = await startRun('wn_up', upstream.item.id, upstream.item.sourceRef!);
  runs.updateRun(upstreamRun.id, { branch: 'feat/upstream', prNumber: 41, status: 'monitoring' });
  await workGraph.schedulerTick({ graphId });
  const followUp = runs.createRun({
    flowType: 'pr-complete',
    project: 'farmslot-farm',
    ticketOrPr: 'deeeed/farmslot#41',
    familyId: upstreamRun.familyId,
    parentRunId: upstreamRun.id,
  });
  runs.updateRun(followUp.id, { branch: 'feat/upstream', prNumber: 41, prState: 'CLOSED' });
  const projection = (await workGraph.schedulerTick({ graphId })).graphs[0]!;
  assert.equal(projection.edges.find((edge) => edge.id === 'we_stack')?.status, 'pending');
  assert.throws(() => workGraph.stackBaseForNode(graphId, 'wn_down'), /no published PR/);
});

test('published edges reject a stack across projects', async (t) => {
  const { backlog, workGraph } = await freshStores();
  const otherProject = `stack-other-${process.pid}`;
  const otherDir = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../../../projects',
    otherProject,
  );
  await mkdir(otherDir, { recursive: true });
  await writeFile(
    path.join(otherDir, 'project.json'),
    `${JSON.stringify({ name: otherProject, default_branch: 'main' })}\n`,
  );
  t.after(() => rm(otherDir, { recursive: true, force: true }));
  const base = await createReadyBacklogItem(backlog, 'Base in one repo', 'farmslot-farm');
  const other = await createReadyBacklogItem(backlog, 'Stacked in another', otherProject);
  const graph = await workGraph.createWorkGraph(
    { project: 'cross-project-epic', title: 'Cross-project stack' },
    { kind: 'system' },
  );
  const graphId = graph.graph.graph.id;
  await workGraph.addWorkGraphNode({ graphId, id: 'wn_base', backlogItemId: base.item.id });
  await workGraph.addWorkGraphNode({ graphId, id: 'wn_other', backlogItemId: other.item.id });
  await assert.rejects(
    workGraph.addWorkGraphEdge({
      graphId,
      fromNodeId: 'wn_base',
      toNodeId: 'wn_other',
      condition: { kind: 'published' },
    }),
    /same project/,
  );
});

test('a PR published after the merge was first seen is still retargeted', async (t) => {
  const { downstream, graphId, runs, upstream, workGraph, startRun } =
    await stackedGraph('Stack late publish');
  const seen: Array<number | undefined> = [];
  workGraph.setStackRetargeterForTests(async (run) => {
    seen.push(run.prNumber);
    return {
      base: 'main',
      result: run.prNumber ? `retargeted:#${run.prNumber}` : 'before-publish',
    };
  });
  t.after(() => workGraph.setStackRetargeterForTests(null));
  const basePr = nextPairPr++;
  const upstreamRun = await startRun('wn_up', upstream.item.id, upstream.item.sourceRef!);
  runs.updateRun(upstreamRun.id, { branch: 'feat/upstream', prNumber: basePr, prState: 'OPEN' });
  await workGraph.schedulerTick({ graphId });
  const downstreamRun = await startRun('wn_down', downstream.item.id, downstream.item.sourceRef!);
  runs.updateRun(downstreamRun.id, {
    status: 'monitoring',
    stack: {
      upstreamNodeId: 'wn_up',
      upstreamRunId: upstreamRun.id,
      baseBranch: 'feat/upstream',
      upstreamPrNumber: basePr,
    },
  });
  runs.updateRun(upstreamRun.id, { prState: 'MERGED', mergedAt: new Date().toISOString() });
  await workGraph.schedulerTick({ graphId });
  assert.equal(runs.getRun(downstreamRun.id)?.stack?.retargetedTo, 'main');
  // Publication raced the merge tick and opened the PR against the old base.
  runs.updateRun(downstreamRun.id, { prNumber: 42 });
  await workGraph.schedulerTick({ graphId });
  await workGraph.schedulerTick({ graphId });
  assert.deepEqual(seen, [undefined, 42]);
});

test('a failed retarget is recorded once and retried only by an operator tick', async (t) => {
  const { downstream, graphId, runs, upstream, workGraph, startRun } =
    await stackedGraph('Stack retarget failure');
  let calls = 0;
  let fail = true;
  workGraph.setStackRetargeterForTests(async () => {
    calls += 1;
    if (fail) throw new Error('gh pr edit failed: HTTP 502');
    return { base: 'main', result: 'retargeted:#42->main' };
  });
  t.after(() => workGraph.setStackRetargeterForTests(null));
  const basePr = nextPairPr++;
  const upstreamRun = await startRun('wn_up', upstream.item.id, upstream.item.sourceRef!);
  runs.updateRun(upstreamRun.id, { branch: 'feat/upstream', prNumber: basePr, prState: 'OPEN' });
  await workGraph.schedulerTick({ graphId });
  const downstreamRun = await startRun('wn_down', downstream.item.id, downstream.item.sourceRef!);
  runs.updateRun(downstreamRun.id, {
    prNumber: 42,
    status: 'monitoring',
    stack: {
      upstreamNodeId: 'wn_up',
      upstreamRunId: upstreamRun.id,
      baseBranch: 'feat/upstream',
      upstreamPrNumber: basePr,
    },
  });
  runs.updateRun(upstreamRun.id, { prState: 'MERGED', mergedAt: new Date().toISOString() });
  await workGraph.schedulerTick({ graphId });
  await workGraph.schedulerTick();
  assert.equal(calls, 1, 'the background sweep does not hammer a failing call');
  let entry = workGraph
    .getWorkGraph({ graphId })
    .graph.ledger.find(
      (candidate) => candidate.nodeId === 'wn_down' && candidate.actionKind === 'rebase-onto',
    );
  assert.equal(entry?.status, 'failed');
  assert.match(entry?.result ?? '', /HTTP 502/);
  assert.equal(runs.getRun(downstreamRun.id)?.stack?.retargetedTo, undefined);

  fail = false;
  await workGraph.schedulerTick({ graphId });
  assert.equal(calls, 1, 'a run event ticking this graph is not an operator retry');
  await workGraph.schedulerTick({ graphId, operator: true });
  assert.equal(calls, 2);
  entry = workGraph
    .getWorkGraph({ graphId })
    .graph.ledger.find(
      (candidate) => candidate.nodeId === 'wn_down' && candidate.actionKind === 'rebase-onto',
    );
  assert.equal(entry?.status, 'completed');
  assert.equal(runs.getRun(downstreamRun.id)?.stack?.retargetedTo, 'main');
});

// The run store outlives each test here, and a PR number names one PR per repo,
// so every pair gets numbers no other test uses.
let nextPairPr = 500;

async function stackedPair(title: string) {
  const ctx = await stackedGraph(title);
  const { downstream, graphId, runs, upstream, workGraph, startRun } = ctx;
  const upstreamPr = nextPairPr++;
  const downstreamPr = nextPairPr++;
  const upstreamRun = await startRun('wn_up', upstream.item.id, upstream.item.sourceRef!);
  runs.updateRun(upstreamRun.id, {
    branch: 'feat/upstream',
    prNumber: upstreamPr,
    prState: 'OPEN',
  });
  await workGraph.schedulerTick({ graphId });
  const downstreamRun = await startRun('wn_down', downstream.item.id, downstream.item.sourceRef!);
  runs.updateRun(downstreamRun.id, {
    prNumber: downstreamPr,
    status: 'monitoring',
    stack: {
      upstreamNodeId: 'wn_up',
      upstreamRunId: upstreamRun.id,
      baseBranch: 'feat/upstream',
      upstreamPrNumber: upstreamPr,
    },
  });
  return { ...ctx, upstreamRun, downstreamRun, downstreamPr };
}

test('retarget follows the upstream PR the run recorded, not a replacement PR', async (t) => {
  const { graphId, runs, upstreamRun, downstreamRun, workGraph } =
    await stackedPair('Stack replacement PR');
  const moved: string[] = [];
  workGraph.setStackRetargeterForTests(async (run) => {
    moved.push(run.id);
    return { base: 'main', result: 'retargeted' };
  });
  t.after(() => workGraph.setStackRetargeterForTests(null));
  // A replacement attempt on the upstream node opens and merges another PR.
  const replacement = runs.createRun({
    flowType: 'dev',
    project: 'farmslot-farm',
    ticketOrPr: 'REPLACEMENT-1',
    familyId: upstreamRun.familyId,
  });
  runs.updateRun(replacement.id, {
    branch: 'feat/upstream-v2',
    prNumber: nextPairPr++,
    prState: 'MERGED',
    mergedAt: new Date().toISOString(),
  });
  await workGraph.schedulerTick({ graphId });
  assert.deepEqual(moved, [], 'the recorded base PR is still open');

  runs.updateRun(upstreamRun.id, { prState: 'MERGED', mergedAt: new Date().toISOString() });
  await workGraph.schedulerTick({ graphId });
  assert.deepEqual(moved, [downstreamRun.id]);
});

test('update-branch waits until nothing in the stacked family is active', async (t) => {
  const { graphId, runs, upstreamRun, downstreamRun, downstreamPr, workGraph } =
    await stackedPair('Stack update-branch');
  const calls: string[] = [];
  workGraph.setStackRetargeterForTests(
    async () => {
      calls.push('retarget');
      return { base: 'main', result: `retargeted:#${downstreamPr}->main` };
    },
    async () => {
      calls.push('update-branch');
      return { base: 'main', result: `update-branch:#${downstreamPr} merged main` };
    },
  );
  t.after(() => workGraph.setStackRetargeterForTests(null));
  runs.updateRun(upstreamRun.id, { prState: 'MERGED', mergedAt: new Date().toISOString() });
  await workGraph.schedulerTick({ graphId });
  await workGraph.schedulerTick({ graphId });
  assert.deepEqual(calls, ['retarget'], 'a warm worker may still hold the local branch');

  runs.updateRun(downstreamRun.id, { status: 'done', completedAt: new Date().toISOString() });
  await workGraph.schedulerTick({ graphId });
  await workGraph.schedulerTick({ graphId });
  assert.deepEqual(calls, ['retarget', 'update-branch']);
  const results = workGraph
    .getWorkGraph({ graphId })
    .graph.ledger.filter(
      (entry) => entry.nodeId === 'wn_down' && entry.actionKind === 'rebase-onto',
    )
    .map((entry) => entry.result);
  assert.deepEqual(results, [
    `retargeted:#${downstreamPr}->main`,
    `update-branch:#${downstreamPr} merged main`,
  ]);
});

test('a non-merged rebase edge from the stack base keeps operator attention', async (t) => {
  const { backlog, workGraph } = await freshStores();
  const items = await Promise.all(
    ['Gate base', 'Gate stacked'].map((title) => createReadyBacklogItem(backlog, title)),
  );
  const graph = await workGraph.createWorkGraph(
    { project: 'farmslot-farm', title: 'Manual rebase from base' },
    { kind: 'system' },
  );
  const graphId = graph.graph.graph.id;
  await workGraph.addWorkGraphNode({ graphId, id: 'wn_base', backlogItemId: items[0]!.item.id });
  await workGraph.addWorkGraphNode({ graphId, id: 'wn_top', backlogItemId: items[1]!.item.id });
  await workGraph.addWorkGraphEdge({
    graphId,
    fromNodeId: 'wn_base',
    toNodeId: 'wn_top',
    condition: { kind: 'published' },
  });
  await workGraph.addWorkGraphEdge({
    graphId,
    id: 'we_manual_rebase',
    fromNodeId: 'wn_base',
    toNodeId: 'wn_top',
    condition: { kind: 'manual', gateId: 'base-done' },
    blocks: 'completion',
    unlock: { kind: 'rebase-onto', flow: 'update-branch' },
  });
  const moved: string[] = [];
  workGraph.setStackRetargeterForTests(async (run) => {
    moved.push(run.id);
    return { base: 'main', result: 'retargeted' };
  });
  t.after(() => workGraph.setStackRetargeterForTests(null));
  await workGraph.updateWorkGraphNode({ graphId, nodeId: 'wn_top', status: 'succeeded' });
  await workGraph.gateResolve({
    graphId,
    edgeId: 'we_manual_rebase',
    gateId: 'base-done',
    reason: 'operator says rebase',
    decision: 'approved',
  });
  await workGraph.activateWorkGraph({ graphId });
  const projection = (await workGraph.schedulerTick({ graphId })).graphs[0]!;
  const node = projection.nodes.find((candidate) => candidate.id === 'wn_top');
  assert.equal(node?.status, 'needs-attention');
  assert.match(node?.waitingOn[0]?.detail ?? '', /rebase-onto unlock requires/);
  assert.deepEqual(moved, []);
});

test('a replacement upstream attempt does not hide the recorded PR merging', async (t) => {
  const { graphId, runs, upstream, upstreamRun, downstreamRun, workGraph } = await stackedPair(
    'Stack replacement family',
  );
  const moved: string[] = [];
  workGraph.setStackRetargeterForTests(async (run) => {
    moved.push(run.id);
    return { base: 'main', result: 'retargeted' };
  });
  t.after(() => workGraph.setStackRetargeterForTests(null));
  // A new attempt on the upstream node opens its own PR: the node now follows
  // that family, so its `merged` edge waits on the new PR.
  const retry = runs.createRun({
    flowType: 'dev',
    project: 'farmslot-farm',
    ticketOrPr: upstream.item.sourceRef!,
    backlogItemId: upstream.item.id,
    workGraphId: graphId,
    workNodeId: 'wn_up',
  });
  runs.updateRun(retry.id, {
    branch: 'feat/upstream-retry',
    prNumber: nextPairPr++,
    prState: 'OPEN',
    status: 'monitoring',
  });
  await workGraph.schedulerTick({ graphId });
  runs.updateRun(upstreamRun.id, { prState: 'MERGED', mergedAt: new Date().toISOString() });
  const projection = (await workGraph.schedulerTick({ graphId })).graphs[0]!;
  assert.equal(
    projection.edges.find((edge) => edge.id === 'we_rebase')?.status,
    'pending',
    'the edge follows the retry',
  );
  assert.deepEqual(moved, [downstreamRun.id], 'the recorded PR merged, so the PR moves');
});

test('a finished stacked family is retargeted and updated in the same tick', async (t) => {
  const { graphId, runs, upstreamRun, downstreamRun, workGraph } = await stackedPair(
    'Stack finished then merged',
  );
  const calls: string[] = [];
  workGraph.setStackRetargeterForTests(
    async () => {
      calls.push('retarget');
      return { base: 'main', result: 'retargeted', upstreamMergeSha: 'c'.repeat(40) };
    },
    async () => {
      calls.push('update-branch');
      return { base: 'main', result: 'updated' };
    },
  );
  t.after(() => workGraph.setStackRetargeterForTests(null));
  const finished = new Date().toISOString();
  runs.updateRun(upstreamRun.id, { status: 'done', completedAt: finished });
  runs.updateRun(downstreamRun.id, { status: 'done', completedAt: finished });
  await workGraph.schedulerTick({ graphId });
  runs.updateRun(upstreamRun.id, { prState: 'MERGED', mergedAt: new Date().toISOString() });
  // A background tick, like the one at gateway startup: nothing else will
  // tick this graph again, so both steps must run now.
  await workGraph.schedulerTick();
  assert.deepEqual(calls, ['retarget', 'update-branch']);
  assert.equal(runs.getRun(downstreamRun.id)?.stack?.upstreamMergeSha, 'c'.repeat(40));
  await workGraph.schedulerTick();
  assert.deepEqual(calls, ['retarget', 'update-branch'], 'nothing is repeated');
});

test('an operator tick asks GitHub whether the recorded upstream merged', async (t) => {
  const { graphId, runs, upstreamRun, downstreamRun, workGraph } = await stackedPair(
    'Stack merge after finish',
  );
  const reads: number[] = [];
  let merged = false;
  workGraph.setUpstreamObserverForTests(async (_project, prNumber) => {
    reads.push(prNumber);
    return {
      state: merged ? 'closed' : 'open',
      merged,
      headRef: 'feat/upstream',
      sameRepo: true,
      url: `https://github.com/deeeed/farmslot/pull/${prNumber}`,
      ...(merged ? { mergedAt: '2026-10-07T00:00:00.000Z' } : {}),
    };
  });
  const moved: string[] = [];
  workGraph.setStackRetargeterForTests(async (run) => {
    moved.push(run.id);
    return { base: 'main', result: 'retargeted' };
  });
  t.after(() => workGraph.setStackRetargeterForTests(null));
  // The upstream run finished, so ci-watch will never see the merge.
  runs.updateRun(upstreamRun.id, { status: 'done', completedAt: new Date().toISOString() });
  await workGraph.schedulerTick();
  await workGraph.schedulerTick({ graphId });
  assert.deepEqual(reads, [], 'background and run-event ticks stay off GitHub');
  await workGraph.schedulerTick({ graphId, operator: true });
  assert.equal(reads.length, 1, 'open: nothing recorded');
  assert.deepEqual(moved, []);

  merged = true;
  await workGraph.schedulerTick({ graphId, operator: true });
  assert.equal(runs.getRun(upstreamRun.id)?.prState, 'MERGED');
  assert.equal(runs.getRun(upstreamRun.id)?.mergedAt, '2026-10-07T00:00:00.000Z');
  assert.deepEqual(moved, [downstreamRun.id], 'the retarget follows in the same tick');
});

test('stack base survives a duplicate edge removal and a removed upstream frees the node', async () => {
  const { backlog, workGraph } = await freshStores();
  const items = await Promise.all(
    ['Dup base', 'Dup stacked', 'New base'].map((title) => createReadyBacklogItem(backlog, title)),
  );
  const graph = await workGraph.createWorkGraph(
    { project: 'farmslot-farm', title: 'Stack edge removal' },
    { kind: 'system' },
  );
  const graphId = graph.graph.graph.id;
  for (const [index, id] of ['wn_a', 'wn_b', 'wn_c'].entries()) {
    await workGraph.addWorkGraphNode({ graphId, id, backlogItemId: items[index]!.item.id });
  }
  for (const id of ['we_one', 'we_two']) {
    await workGraph.addWorkGraphEdge({
      graphId,
      id,
      fromNodeId: 'wn_a',
      toNodeId: 'wn_b',
      condition: { kind: 'published' },
    });
  }
  await workGraph.removeWorkGraphEdge({ graphId, edgeId: 'we_one' });
  const base = () =>
    workGraph.getWorkGraph({ graphId }).graph.nodes.find((node) => node.id === 'wn_b')
      ?.upstreamBaseNodeIds;
  assert.deepEqual(base(), ['wn_a'], 'we_two still stacks B on A');

  await workGraph.removeWorkGraphNode({ graphId, nodeId: 'wn_a' });
  await workGraph.addWorkGraphEdge({
    graphId,
    fromNodeId: 'wn_c',
    toNodeId: 'wn_b',
    condition: { kind: 'published' },
  });
  assert.deepEqual(base(), ['wn_c'], 'a removed upstream no longer blocks a new base');
});

test('a stacked run that failed after publishing still has its PR retargeted', async (t) => {
  const { graphId, runs, upstreamRun, downstreamRun, workGraph } =
    await stackedPair('Stack failed downstream');
  const moved: string[] = [];
  workGraph.setStackRetargeterForTests(async (run) => {
    moved.push(run.id);
    return { base: 'main', result: 'retargeted' };
  });
  t.after(() => workGraph.setStackRetargeterForTests(null));
  runs.updateRun(downstreamRun.id, { status: 'failed', completedAt: new Date().toISOString() });
  await workGraph.schedulerTick({ graphId });
  assert.equal(
    workGraph.getWorkGraph({ graphId }).graph.nodes.find((node) => node.id === 'wn_down')?.status,
    'failed',
  );
  runs.updateRun(upstreamRun.id, { prState: 'MERGED', mergedAt: new Date().toISOString() });
  await workGraph.schedulerTick({ graphId });
  assert.deepEqual(moved, [downstreamRun.id], 'its open PR still sits on the merged branch');
});

test('an operator-cancelled stacked run still has its open PR retargeted', async (t) => {
  const { graphId, runs, upstreamRun, downstreamRun, workGraph } = await stackedPair(
    'Stack cancelled downstream',
  );
  const moved: string[] = [];
  workGraph.setStackRetargeterForTests(async (run) => {
    moved.push(run.id);
    return { base: 'main', result: 'retargeted' };
  });
  t.after(() => workGraph.setStackRetargeterForTests(null));
  runs.updateRun(downstreamRun.id, { status: 'cancelled', completedAt: new Date().toISOString() });
  runs.updateRun(upstreamRun.id, { prState: 'MERGED', mergedAt: new Date().toISOString() });
  const projection = (await workGraph.schedulerTick({ graphId })).graphs[0]!;
  assert.deepEqual(moved, [downstreamRun.id]);
  assert.equal(
    projection.nodes.find((node) => node.id === 'wn_down')?.status,
    'needs-attention',
    'the node stays held for the operator',
  );
});

test('a merge observed after the upstream run was archived still retargets', async (t) => {
  const { graphId, runs, upstreamRun, downstreamRun, workGraph } =
    await stackedPair('Stack archived upstream');
  workGraph.setUpstreamObserverForTests(async (_project, prNumber) => ({
    state: 'closed',
    merged: true,
    headRef: 'feat/upstream',
    sameRepo: true,
    url: `https://github.invalid/pull/${prNumber}`,
    mergedAt: '2026-10-07T00:00:00.000Z',
  }));
  const moved: string[] = [];
  workGraph.setStackRetargeterForTests(async (run) => {
    moved.push(run.id);
    return { base: 'main', result: 'retargeted' };
  });
  t.after(() => workGraph.setStackRetargeterForTests(null));
  runs.updateRun(upstreamRun.id, { status: 'done', completedAt: new Date().toISOString() });
  await workGraph.schedulerTick({ graphId });
  assert.equal(await runs.archiveRun(upstreamRun.id), true);
  await workGraph.schedulerTick({ graphId, operator: true });
  assert.equal(runs.getRun(downstreamRun.id)?.stack?.upstreamMergedAt, '2026-10-07T00:00:00.000Z');
  assert.deepEqual(moved, [downstreamRun.id]);
});
