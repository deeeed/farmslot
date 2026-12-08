import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { type FleetStatus, type SlotStatus, WORK_GRAPH_ERROR_CODES } from '@farmslot/protocol';

const testDir = mkdtempSync(path.join(os.tmpdir(), 'farmslot-wg-interactive-test-'));
process.env.FARMSLOT_BACKLOG_FILE = path.join(testDir, 'backlog.json');
process.env.FARMSLOT_DISPATCH_QUEUE_FILE = path.join(testDir, 'queue.json');
process.env.FARMSLOT_WORK_GRAPH_DIR = path.join(testDir, 'graphs');
process.env.FARMSLOT_RUNS_DIR = path.join(testDir, 'runs');
process.env.FARMSLOT_POOL_DIR = path.join(testDir, 'pool');
await mkdir(process.env.FARMSLOT_POOL_DIR, { recursive: true });
await import('../runtime/mock-pty.test-support.js');

test.after(async () => {
  const queue = await import('../backlog/dispatch-queue.js');
  await queue.persistQueueNow().catch(() => undefined);
  await rm(testDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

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
  const workGraph = await import('./store.js');
  const stackBase = await import('../run-engine/stack-base.js');
  fleetState.setCachedFleetForTests(testFleet());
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
  workGraph.setUpstreamObserverForTests(async () => ({
    state: 'open',
    merged: false,
    headRef: 'feat/parent-stack',
    sameRepo: true,
    url: 'https://github.invalid/pr',
  }));
  await queue.resetDispatchQueueForTests();
  await queue.loadQueue();
  await backlog.loadBacklog();
  await workGraph.loadWorkGraphs();
  await runs.loadAllRuns();
  return { backlog, queue, runs, workGraph, stackBase };
}

async function createReadyItem(
  backlog: Awaited<ReturnType<typeof freshStores>>['backlog'],
  title: string,
) {
  return backlog.createBacklogItem(
    {
      project: 'farmslot-farm',
      title,
      sourceKind: 'manual',
      flowType: 'dev',
      status: 'ready',
    },
    { kind: 'system' },
  );
}

test('stacked PR child unlocks on pr-opened while parent is parked in ci-watching and inherits parent branch base', async (t) => {
  const { backlog, queue, runs, workGraph, stackBase } = await freshStores();
  const parentItem = await createReadyItem(backlog, 'Parent PR slice');
  const childItem = await createReadyItem(backlog, 'Stacked child slice');

  const created = await workGraph.createWorkGraph(
    { project: 'farmslot-farm', title: 'Stacked PR flow' },
    { kind: 'system' },
  );
  const graphId = created.graph.graph.id;
  await workGraph.addWorkGraphNodesBatch(
    {
      graphId,
      items: [
        { id: 'wn_parent', backlogItemId: parentItem.item.id },
        { id: 'wn_child', backlogItemId: childItem.item.id },
      ],
    },
    { kind: 'system' },
  );
  const upserted = await workGraph.upsertWorkGraphEdge(
    {
      graphId,
      edge: {
        id: 'we_stack_open',
        fromNodeId: 'wn_parent',
        toNodeId: 'wn_child',
        condition: { kind: 'published', trigger: 'pr-opened' },
      },
    },
    { kind: 'system' },
  );
  assert.equal(upserted.created, true);
  assert.deepEqual(
    upserted.graph.nodes.find((node) => node.id === 'wn_child')?.upstreamBaseNodeIds,
    ['wn_parent'],
  );

  await workGraph.activateWorkGraph({ graphId }, { kind: 'system' });
  const parentQueued = queue
    .getQueueSnapshot()
    .find((entry) => entry.workGraphId === graphId && entry.workNodeId === 'wn_parent');
  assert.ok(parentQueued, 'parent should enqueue on activate');

  const parentRun = runs.createRun({
    flowType: 'dev',
    project: 'farmslot-farm',
    ticketOrPr: parentItem.item.sourceRef!,
    backlogItemId: parentItem.item.id,
    workGraphId: graphId,
    workNodeId: 'wn_parent',
  });
  await backlog.markBacklogRunStarted(parentQueued, parentRun);
  queue.removeQueueItemInternal(parentQueued.id, 'test-start-parent');
  runs.updateRun(parentRun.id, { branch: 'feat/parent-stack', status: 'monitoring' });

  let ticked = (await workGraph.schedulerTick({ graphId })).graphs[0]!;
  assert.equal(ticked.edges.find((e) => e.id === 'we_stack_open')?.status, 'pending');
  assert.equal(ticked.nodes.find((n) => n.id === 'wn_child')?.status, 'waiting');

  // Parent opens PR and parks in ci-watching (non-terminal).
  runs.updateRun(parentRun.id, {
    status: 'ci-watching',
    prNumber: 108,
    prState: 'OPEN',
  });

  ticked = (await workGraph.schedulerTick({ graphId })).graphs[0]!;
  const stackEdge = ticked.edges.find((e) => e.id === 'we_stack_open');
  assert.equal(stackEdge?.status, 'satisfied');
  assert.equal(stackEdge?.evidence?.prNumber, 108);
  assert.equal(stackEdge?.evidence?.headBranch, 'feat/parent-stack');
  assert.equal(
    ticked.nodes.find((n) => n.id === 'wn_child')?.status,
    'queued',
    'child unlocks immediately while parent is still parked in ci-watching',
  );

  const resolvedBase = workGraph.stackBaseForNode(graphId, 'wn_child');
  assert.deepEqual(resolvedBase, {
    upstreamNodeId: 'wn_parent',
    upstreamRunId: parentRun.id,
    baseBranch: 'feat/parent-stack',
    upstreamPrNumber: 108,
  });

  // Child run starts and inherits parent's pushed branch via ensureRunStack.
  stackBase.setUpstreamPrReaderForTests(async () => ({
    state: 'open',
    merged: false,
    headRef: 'feat/parent-stack',
    url: 'https://github.com/example-org/example-repo/pull/108',
    sameRepo: true,
  }));
  t.after(() => stackBase.setUpstreamPrReaderForTests(null));

  const childQueued = queue
    .getQueueSnapshot()
    .find((entry) => entry.workGraphId === graphId && entry.workNodeId === 'wn_child');
  assert.ok(childQueued);
  const childRun = runs.createRun({
    flowType: 'dev',
    project: 'farmslot-farm',
    ticketOrPr: childItem.item.sourceRef!,
    backlogItemId: childItem.item.id,
    workGraphId: graphId,
    workNodeId: 'wn_child',
  });
  await backlog.markBacklogRunStarted(childQueued, childRun);
  const stamped = await stackBase.ensureRunStack(childRun.id);
  assert.equal(stamped.stack?.baseBranch, 'feat/parent-stack');
  assert.equal(stamped.stack?.upstreamPrNumber, 108);
  assert.equal(await stackBase.publicationBaseForRun(stamped, 'main'), 'feat/parent-stack');
});

test('WorkGraph pinned and defaultForProject flags persist, enforce single default per project, and stay backwards-compatible', async () => {
  const { workGraph } = await freshStores();
  const first = await workGraph.createWorkGraph(
    {
      id: 'wg_default_one',
      project: 'farmslot-farm',
      title: 'Workspace Primary',
      pinned: true,
      defaultForProject: 'farmslot-farm',
    },
    { kind: 'system' },
  );
  assert.equal(first.graph.graph.pinned, true);
  assert.equal(first.graph.graph.defaultForProject, 'farmslot-farm');

  // Mismatched defaultForProject fails closed.
  await assert.rejects(
    () =>
      workGraph.createWorkGraph(
        {
          project: 'farmslot-farm',
          title: 'Bad Default',
          defaultForProject: 'other-project',
        },
        { kind: 'system' },
      ),
    (err: unknown) =>
      err instanceof Error &&
      (err as { code?: string }).code === WORK_GRAPH_ERROR_CODES.INVALID_PARAMS,
  );

  // Creating a second default for the same project transfers defaultForProject cleanly.
  const second = await workGraph.createWorkGraph(
    {
      id: 'wg_default_two',
      project: 'farmslot-farm',
      title: 'Workspace Replacement',
      defaultForProject: 'farmslot-farm',
    },
    { kind: 'system' },
  );
  assert.equal(second.graph.graph.defaultForProject, 'farmslot-farm');
  assert.equal(
    workGraph.getWorkGraph({ graphId: 'wg_default_one' }).graph.graph.defaultForProject,
    undefined,
  );

  // Legacy persisted graph without pinned/defaultForProject still loads cleanly.
  const legacyPath = path.join(process.env.FARMSLOT_WORK_GRAPH_DIR!, 'wg_legacy.json');
  await writeFile(
    legacyPath,
    JSON.stringify({
      graph: {
        id: 'wg_legacy',
        version: 1,
        project: 'farmslot-farm',
        title: 'Legacy Graph',
        source: { kind: 'manual' },
        status: 'planning',
        defaultFailurePolicy: 'halt',
        scheduler: {},
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      nodes: [],
      edges: [],
      gates: [],
      ledger: [],
    }),
    'utf-8',
  );
  await workGraph.loadWorkGraphs();

  const pinnedOnly = workGraph.listWorkGraphs({ pinnedOnly: true }).graphs;
  assert.deepEqual(
    pinnedOnly.map((g) => g.graph.id),
    ['wg_default_one'],
  );
  const projectDefault = workGraph.listWorkGraphs({ defaultForProject: 'farmslot-farm' }).graphs;
  assert.deepEqual(
    projectDefault.map((g) => g.graph.id),
    ['wg_default_two'],
  );
  assert.equal(workGraph.getWorkGraph({ graphId: 'wg_legacy' }).graph.graph.pinned, undefined);
});

test('workGraph.upsertEdge upserts edges on active/draft graphs and rejects cycles fail-closed without mutating disk', async () => {
  const { backlog, workGraph } = await freshStores();
  const [a, b, c] = await Promise.all([
    createReadyItem(backlog, 'Node A'),
    createReadyItem(backlog, 'Node B'),
    createReadyItem(backlog, 'Node C'),
  ]);
  const graphId = (
    await workGraph.createWorkGraph(
      { id: 'wg_cycle_test', project: 'farmslot-farm', title: 'Cycle Safety' },
      { kind: 'system' },
    )
  ).graph.graph.id;
  await workGraph.addWorkGraphNodesBatch(
    {
      graphId,
      items: [
        { id: 'wn_a', backlogItemId: a.item.id },
        { id: 'wn_b', backlogItemId: b.item.id },
        { id: 'wn_c', backlogItemId: c.item.id },
      ],
    },
    { kind: 'system' },
  );

  const ab = await workGraph.upsertWorkGraphEdge(
    {
      graphId,
      edge: { fromNodeId: 'wn_a', toNodeId: 'wn_b', condition: { kind: 'family-done' } },
    },
    { kind: 'system' },
  );
  assert.equal(ab.created, true);

  // Upsert same pair updates in place instead of duplicating.
  const abUpdated = await workGraph.upsertWorkGraphEdge(
    {
      graphId,
      edge: {
        fromNodeId: 'wn_a',
        toNodeId: 'wn_b',
        condition: { kind: 'published', trigger: 'pr-opened' },
      },
    },
    { kind: 'system' },
  );
  assert.equal(abUpdated.created, false);
  assert.equal(abUpdated.edge.id, ab.edge.id);
  assert.equal(abUpdated.graph.edges.length, 1);

  await workGraph.activateWorkGraph({ graphId }, { kind: 'system' });

  // Active graph allows adding B -> C.
  const bc = await workGraph.upsertWorkGraphEdge(
    {
      graphId,
      edge: { fromNodeId: 'wn_b', toNodeId: 'wn_c', condition: { kind: 'family-done' } },
    },
    { kind: 'system' },
  );
  assert.equal(bc.created, true);
  assert.equal(bc.graph.edges.length, 2);

  const graphDiskPath = path.join(process.env.FARMSLOT_WORK_GRAPH_DIR!, `${graphId}.json`);
  const beforeDisk = await readFile(graphDiskPath, 'utf-8');

  // Cycle C -> A must fail closed with WORK_GRAPH_CYCLE and leave disk + memory intact.
  await assert.rejects(
    () =>
      workGraph.upsertWorkGraphEdge(
        {
          graphId,
          edge: { fromNodeId: 'wn_c', toNodeId: 'wn_a', condition: { kind: 'family-done' } },
        },
        { kind: 'system' },
      ),
    (err: unknown) =>
      err instanceof Error &&
      (err as { code?: string }).code === WORK_GRAPH_ERROR_CODES.CYCLE &&
      /cycle/i.test(err.message),
  );

  // Self-loop A -> A must also fail closed with WORK_GRAPH_CYCLE.
  await assert.rejects(
    () =>
      workGraph.upsertWorkGraphEdge(
        {
          graphId,
          edge: { fromNodeId: 'wn_a', toNodeId: 'wn_a', condition: { kind: 'family-done' } },
        },
        { kind: 'system' },
      ),
    (err: unknown) =>
      err instanceof Error && (err as { code?: string }).code === WORK_GRAPH_ERROR_CODES.CYCLE,
  );

  const afterDisk = await readFile(graphDiskPath, 'utf-8');
  assert.equal(
    afterDisk,
    beforeDisk,
    'persisted graph on disk must remain untouched on cycle error',
  );
  assert.equal(workGraph.getWorkGraph({ graphId }).graph.edges.length, 2);
});

test('workGraph.removeEdge removes by fromNodeId+toNodeId on an active graph and unlocks the blocked node', async () => {
  const { backlog, workGraph } = await freshStores();
  const [blocker, blocked] = await Promise.all([
    createReadyItem(backlog, 'Blocker'),
    createReadyItem(backlog, 'Blocked'),
  ]);
  const graphId = (
    await workGraph.createWorkGraph(
      { project: 'farmslot-farm', title: 'Remove Edge Unlock' },
      { kind: 'system' },
    )
  ).graph.graph.id;
  await workGraph.addWorkGraphNodesBatch(
    {
      graphId,
      items: [
        { id: 'wn_blocker', backlogItemId: blocker.item.id },
        { id: 'wn_blocked', backlogItemId: blocked.item.id },
      ],
    },
    { kind: 'system' },
  );
  await workGraph.upsertWorkGraphEdge(
    {
      graphId,
      edge: {
        fromNodeId: 'wn_blocker',
        toNodeId: 'wn_blocked',
        condition: { kind: 'published', trigger: 'pr-opened' },
      },
    },
    { kind: 'system' },
  );

  const activated = await workGraph.activateWorkGraph({ graphId }, { kind: 'system' });
  assert.equal(
    activated.graph.nodes.find((n) => n.id === 'wn_blocked')?.status,
    'waiting',
    'blocked node starts waiting on upstream edge',
  );

  const removed = await workGraph.removeWorkGraphEdge(
    { graphId, fromNodeId: 'wn_blocker', toNodeId: 'wn_blocked' },
    { kind: 'system' },
  );
  assert.equal(removed.graph.edges.length, 0);
  const unblockedNode = removed.graph.nodes.find((n) => n.id === 'wn_blocked');
  assert.equal(unblockedNode?.status, 'queued', 'removing blocking edge immediately unlocks node');
  assert.deepEqual(unblockedNode?.waitingOn, []);
  assert.equal(unblockedNode?.upstreamBaseNodeIds, undefined);
});

test('workGraph.reorderLane pins nodes to a slot, preserves order across backlog and queue, unpins to null, and rolls back atomically on error', async () => {
  const { backlog, queue, workGraph } = await freshStores();
  const [n1, n2, n3] = await Promise.all([
    createReadyItem(backlog, 'Lane task 1'),
    createReadyItem(backlog, 'Lane task 2'),
    createReadyItem(backlog, 'Lane task 3'),
  ]);
  const graphId = (
    await workGraph.createWorkGraph(
      { project: 'farmslot-farm', title: 'Lane Swimlanes' },
      { kind: 'system' },
    )
  ).graph.graph.id;
  await workGraph.addWorkGraphNodesBatch(
    {
      graphId,
      items: [
        { id: 'wn_1', backlogItemId: n1.item.id },
        { id: 'wn_2', backlogItemId: n2.item.id },
        { id: 'wn_3', backlogItemId: n3.item.id },
      ],
    },
    { kind: 'system' },
  );

  // Pin to macwork-ff-2 in explicit order [wn_3, wn_1, wn_2].
  const pinned = await workGraph.reorderWorkGraphLane(
    {
      graphId,
      slotId: 'macwork-ff-2',
      orderedNodeIds: ['wn_3', 'wn_1', 'wn_2'],
    },
    { kind: 'system' },
  );
  assert.equal(pinned.slotId, 'macwork-ff-2');
  assert.deepEqual(pinned.orderedNodeIds, ['wn_3', 'wn_1', 'wn_2']);
  assert.equal(pinned.graph.nodes.find((n) => n.id === 'wn_3')?.pinnedSlotId, 'macwork-ff-2');
  assert.equal(pinned.graph.nodes.find((n) => n.id === 'wn_3')?.laneOrder, 10);
  assert.equal(pinned.graph.nodes.find((n) => n.id === 'wn_1')?.laneOrder, 20);
  assert.equal(pinned.graph.nodes.find((n) => n.id === 'wn_2')?.laneOrder, 30);

  assert.deepEqual(backlog.getBacklogItemSnapshot(n3.item.id)?.allowedSlots, ['macwork-ff-2']);
  assert.equal(backlog.getBacklogItemSnapshot(n3.item.id)?.priority, 10);
  assert.equal(backlog.getBacklogItemSnapshot(n1.item.id)?.priority, 20);
  assert.equal(backlog.getBacklogItemSnapshot(n2.item.id)?.priority, 30);

  // Activate so queue entries exist, then unpin to null in reversed order [wn_2, wn_3, wn_1].
  await workGraph.activateWorkGraph({ graphId }, { kind: 'system' });
  const unpinned = await workGraph.reorderWorkGraphLane(
    {
      graphId,
      slotId: null,
      orderedNodeIds: ['wn_2', 'wn_3', 'wn_1'],
    },
    { kind: 'system' },
  );
  assert.equal(unpinned.slotId, null);
  for (const id of ['wn_1', 'wn_2', 'wn_3']) {
    assert.equal(unpinned.graph.nodes.find((n) => n.id === id)?.pinnedSlotId, undefined);
  }
  assert.equal(backlog.getBacklogItemSnapshot(n2.item.id)?.allowedSlots, undefined);
  assert.equal(backlog.getBacklogItemSnapshot(n2.item.id)?.priority, 10);
  assert.equal(backlog.getBacklogItemSnapshot(n3.item.id)?.priority, 20);
  assert.equal(backlog.getBacklogItemSnapshot(n1.item.id)?.priority, 30);

  const qByNode = new Map(
    queue
      .getQueueSnapshot()
      .filter((item) => item.workGraphId === graphId)
      .map((item) => [item.workNodeId, item]),
  );
  assert.equal(qByNode.get('wn_2')?.priority, 10);
  assert.equal(qByNode.get('wn_3')?.priority, 20);
  assert.equal(qByNode.get('wn_1')?.priority, 30);
  assert.equal(qByNode.get('wn_2')?.allowedSlots, null);

  // Invalid slot fails closed and leaves existing priorities and pins untouched.
  await assert.rejects(
    () =>
      workGraph.reorderWorkGraphLane(
        { graphId, slotId: 'unknown-slot', orderedNodeIds: ['wn_1', 'wn_2'] },
        { kind: 'system' },
      ),
    /allowed slot not found/,
  );
  assert.equal(backlog.getBacklogItemSnapshot(n2.item.id)?.priority, 10);
  assert.equal(backlog.getBacklogItemSnapshot(n1.item.id)?.priority, 30);
});

test('workGraph.addNodesBatch adds existing, inline quick-drop, and reference nodes atomically with rollback on failure', async () => {
  const { backlog, workGraph } = await freshStores();
  const existing = await createReadyItem(backlog, 'Existing ticket');
  const graphId = (
    await workGraph.createWorkGraph(
      { project: 'farmslot-farm', title: 'Quick Drop Batch' },
      { kind: 'system' },
    )
  ).graph.graph.id;

  const batch = await workGraph.addWorkGraphNodesBatch(
    {
      graphId,
      items: [
        {
          id: 'wn_existing',
          backlogItemId: existing.item.id,
          pinnedSlotId: 'macwork-ff-1',
          laneOrder: 10,
        },
        {
          id: 'wn_quickdrop',
          pinnedSlotId: 'macwork-ff-2',
          laneOrder: 20,
          createBacklog: {
            title: 'Quick Drop ticket',
            sourceKind: 'manual',
            flowType: 'dev',
          },
        },
        {
          id: 'wn_ref',
          kind: 'reference',
          reference: {
            kind: 'github-pr',
            title: 'Upstream SDK PR',
            ref: 'example-org/sdk#77',
            status: 'pending',
          },
        },
      ],
    },
    { kind: 'system' },
  );

  assert.deepEqual(batch.createdNodeIds, ['wn_existing', 'wn_quickdrop', 'wn_ref']);
  assert.equal(batch.graph.nodes.length, 3);
  const quickDropNode = batch.graph.nodes.find((n) => n.id === 'wn_quickdrop');
  assert.ok(quickDropNode?.backlogItemId);
  assert.equal(quickDropNode?.pinnedSlotId, 'macwork-ff-2');
  assert.deepEqual(backlog.getBacklogItemSnapshot(quickDropNode!.backlogItemId!)?.allowedSlots, [
    'macwork-ff-2',
  ]);

  // Atomic rollback: second item has invalid slot, so first item's created backlog must be rolled back.
  const backlogCountBefore = backlog.listBacklogItems({ project: 'farmslot-farm' }).items.length;
  await assert.rejects(
    () =>
      workGraph.addWorkGraphNodesBatch(
        {
          graphId,
          items: [
            {
              id: 'wn_should_rollback_1',
              createBacklog: {
                title: 'Should roll back 1',
                sourceKind: 'manual',
                flowType: 'dev',
              },
            },
            {
              id: 'wn_should_rollback_2',
              pinnedSlotId: 'nonexistent-slot',
              createBacklog: {
                title: 'Should roll back 2',
                sourceKind: 'manual',
                flowType: 'dev',
              },
            },
          ],
        },
        { kind: 'system' },
      ),
    /allowed slot not found/,
  );

  assert.equal(workGraph.getWorkGraph({ graphId }).graph.nodes.length, 3);
  assert.equal(
    backlog.listBacklogItems({ project: 'farmslot-farm' }).items.length,
    backlogCountBefore,
    'failed batch must not leak newly created backlog items',
  );
});

test('gateway planningRoutes expose workGraph.upsertEdge, removeEdge, reorderLane, and addNodesBatch', async () => {
  const { Methods } = await import('@farmslot/protocol');
  const { planningRoutes } = await import('../server/routes/planning.js');
  assert.equal(typeof planningRoutes[Methods.WORK_GRAPH_UPSERT_EDGE], 'function');
  assert.equal(typeof planningRoutes[Methods.WORK_GRAPH_REMOVE_EDGE], 'function');
  assert.equal(typeof planningRoutes[Methods.WORK_GRAPH_REORDER_LANE], 'function');
  assert.equal(typeof planningRoutes[Methods.WORK_GRAPH_ADD_NODES_BATCH], 'function');
});
