import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import type { FleetStatus, WorkSessionLifecycleState } from '@farmslot/protocol';

import type { WorkOriginator } from '../security/work-originator.js';

const testDir = mkdtempSync(path.join(os.tmpdir(), 'farmslot-session-nodes-test-'));
process.env.FARMSLOT_BACKLOG_FILE = path.join(testDir, 'backlog.json');
process.env.FARMSLOT_DISPATCH_QUEUE_FILE = path.join(testDir, 'queue.json');
process.env.FARMSLOT_WORK_GRAPH_DIR = path.join(testDir, 'graphs');
process.env.FARMSLOT_RUNS_DIR = path.join(testDir, 'runs');
process.env.FARMSLOT_POOL_DIR = path.join(testDir, 'pool');
await mkdir(process.env.FARMSLOT_POOL_DIR, { recursive: true });

// Stores persist asynchronously; retry while their last writes land in the temp tree.
test.after(() => rm(testDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

const operator: WorkOriginator = { kind: 'principal', principalId: 'local-admin' };
const emptyFleet: FleetStatus = {
  checkedAt: '2026-01-01T00:00:00.000Z',
  slots: [],
  summary: {
    total: 0,
    ready: 0,
    busy: 0,
    held: 0,
    manual: 0,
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
const sessionLinks = await import('../native-control/session-links.js');

fleetState.setCachedFleetForTests(emptyFleet);
backlog.initBacklogStore(() => {});
queue.initDispatchQueue(
  () => {},
  async () => {},
);
workGraph.initWorkGraphStore(() => {});
await queue.loadQueue();
await backlog.loadBacklog();
await workGraph.loadWorkGraphs();
await runs.loadAllRuns();

let counter = 0;
async function activeGraph() {
  counter += 1;
  const created = await workGraph.createWorkGraph(
    { project: 'farmslot-farm', title: `Lead plan ${counter}` },
    operator,
  );
  const graphId = created.graph.graph.id;
  await workGraph.activateWorkGraph({ graphId }, operator);
  return graphId;
}

function addSession(graphId: string, sessionId: string, extra: Record<string, unknown> = {}) {
  return workGraph.addWorkGraphNode(
    {
      graphId,
      kind: 'session',
      session: { nativeSessionId: sessionId, executionNodeId: 'local', role: 'worker', ...extra },
    },
    operator,
  );
}

function sessionNode(graphId: string, sessionId: string) {
  return workGraph
    .getWorkGraph({ graphId })
    .graph.nodes.find((node) => node.session?.nativeSessionId === sessionId)!;
}

/** Native state observed through the real session-links hook; a tick orders after the refresh. */
async function observe(
  graphId: string,
  id: string,
  state: WorkSessionLifecycleState,
  pending = false,
) {
  const row = {
    id,
    executionNodeId: 'local',
    state,
    ...(pending ? { pendingRequestSince: '2026-12-18T00:00:00.000Z' } : {}),
  };
  sessionLinks.noteSessionState(row);
  await workGraph.schedulerTick({ graphId });
  return sessionNode(graphId, id);
}

test('session nodes join a live graph idempotently and are found by session id', async () => {
  const graphId = await activeGraph();
  await addSession(graphId, 'sess-a', { label: 'Lane A' });
  const again = await addSession(graphId, 'sess-a', { label: 'Lane A2', runId: 'run-x' });
  const nodes = again.graph.nodes.filter((node) => node.kind === 'session');
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0]!.session?.label, 'Lane A2');
  assert.equal(nodes[0]!.session?.runId, 'run-x');
  assert.deepEqual(
    workGraph.listWorkGraphs({ nativeSessionId: 'sess-a' }).graphs.map((graph) => graph.graph.id),
    [graphId],
  );
  await assert.rejects(
    workGraph.addWorkGraphNode({
      graphId,
      kind: 'session',
      // @ts-expect-error executionNodeId is required; the gateway must reject its absence too.
      session: { nativeSessionId: 'x' },
    }),
    /require session.nativeSessionId and executionNodeId/,
  );
  await assert.rejects(
    workGraph.addWorkGraphNodesBatch({ graphId, items: [{ kind: 'session' }] }),
    /add session nodes with workGraph.addNode/,
  );
});

test('node status follows observed native lifecycle state, never runner output', async () => {
  const graphId = await activeGraph();
  await addSession(graphId, 'sess-b');
  assert.equal((await observe(graphId, 'sess-b', 'running')).status, 'running');
  const waiting = await observe(graphId, 'sess-b', 'running', true);
  assert.equal(waiting.status, 'gated');
  assert.equal(waiting.session?.pendingRequest, true);
  assert.equal((await observe(graphId, 'sess-b', 'idle')).status, 'ready');
  assert.equal((await observe(graphId, 'sess-b', 'failed')).status, 'failed');
  assert.equal((await observe(graphId, 'sess-b', 'closed')).status, 'succeeded');
});

test('a bound run outcome wins, and a finished session unlocks its downstream backlog node', async () => {
  const graphId = await activeGraph();
  await workGraph.pauseWorkGraph({ graphId }, operator);
  const item = await backlog.createBacklogItem(
    {
      project: 'farmslot-farm',
      title: `Follow-up ${counter}`,
      sourceKind: 'manual',
      flowType: 'dev',
      status: 'ready',
    },
    operator,
  );
  await workGraph.retryWorkGraph({ graphId, reason: 'add follow-up' }, operator);
  await workGraph.addWorkGraphNode(
    { graphId, id: 'follow-up', backlogItemId: item.item.id },
    operator,
  );
  const run = runs.createRun({
    project: 'farmslot-farm',
    flowType: 'dev',
    ticketOrPr: 'lane run',
    mode: 'autonomous',
  });
  runs.updateRun(run.id, { status: 'monitoring' });
  const added = await addSession(graphId, 'sess-c', { runId: run.id });
  const lane = added.graph.nodes.find((node) => node.kind === 'session')!;
  await workGraph.upsertWorkGraphEdge(
    {
      graphId,
      edge: { fromNodeId: lane.id, toNodeId: 'follow-up', condition: { kind: 'family-done' } },
    },
    operator,
  );
  await workGraph.activateWorkGraph({ graphId }, operator);
  await observe(graphId, 'sess-c', 'idle');
  assert.equal(sessionNode(graphId, 'sess-c').status, 'running', 'live run keeps the lane running');
  assert.equal(
    workGraph.getWorkGraph({ graphId }).graph.nodes.find((n) => n.id === 'follow-up')?.status,
    'waiting',
  );

  runs.updateRun(run.id, { status: 'done' });
  await workGraph.schedulerTick({ graphId });
  const projection = workGraph.getWorkGraph({ graphId }).graph;
  assert.equal(sessionNode(graphId, 'sess-c').status, 'succeeded');
  assert.equal(projection.nodes.find((n) => n.id === 'follow-up')?.status, 'queued');
});

test('a live Lead session never holds a finished plan open', async () => {
  const graphId = await activeGraph();
  await addSession(graphId, 'sess-lead', { role: 'lead' });
  await observe(graphId, 'sess-lead', 'running');
  const graph = workGraph.getWorkGraph({ graphId }).graph;
  assert.notEqual(graph.graph.status, 'needs-attention');
  assert.equal(sessionNode(graphId, 'sess-lead').status, 'running');
});

test('a worker that exits while no client reads it still settles its node', async () => {
  const sessions = await import('./session-nodes.js');
  const listeners = new Map<string, () => void>();
  let hostState: WorkSessionLifecycleState = 'running';
  sessions.setSessionHostPortsForTests({
    subscribe: (nodeId, ownerId, changed) => {
      listeners.set(`${nodeId}/${ownerId}`, changed);
      return () => listeners.delete(`${nodeId}/${ownerId}`);
    },
    listSessions: async () => [{ id: 'sess-exit', executionNodeId: 'local', state: hostState }],
  });
  try {
    // Observed first (a worker created with a prompt), bound to the plan afterwards: the
    // binding itself must subscribe to the owning host, with no manual sync.
    sessionLinks.noteSessionState({
      id: 'sess-exit',
      executionNodeId: 'local',
      ownerPrincipalId: 'owner-1',
      state: 'running',
    });
    const graphId = await activeGraph();
    await addSession(graphId, 'sess-exit');
    assert.equal(sessionNode(graphId, 'sess-exit').session?.ownerPrincipalId, 'owner-1');
    assert.equal(sessionNode(graphId, 'sess-exit').status, 'running');
    const changed = listeners.get('local/owner-1');
    assert.ok(changed, 'binding subscribed to the owning host lifecycle');

    hostState = 'closed';
    changed();
    // The host read and node refresh queue behind any in-flight graph mutation.
    await new Promise((resolve) => setImmediate(resolve));
    await workGraph.schedulerTick({ graphId });
    assert.equal(sessionNode(graphId, 'sess-exit').status, 'succeeded');
  } finally {
    sessions.setSessionHostPortsForTests(undefined);
    sessions.resetSessionObservationsForTests();
  }
});

test('detail reads with sibling pendingRequests preserve graph gates while transient waiting stays running', async () => {
  const graphId = await activeGraph();
  await addSession(graphId, 'sess-gate');

  // Detail read with an unanswered sibling pendingRequest gates the node even when session lacks pendingRequestSince.
  sessionLinks.decorateNativeResult({
    session: { id: 'sess-gate', executionNodeId: 'local', state: 'waiting' },
    pendingRequests: [
      {
        at: '2026-12-18T00:05:00.000Z',
        request: { id: 'req-1', title: 'Approve?' },
      },
    ],
  });
  await workGraph.schedulerTick({ graphId });
  assert.equal(sessionNode(graphId, 'sess-gate').status, 'gated');

  // An inspect/rename result without pendingRequests array does not clear the gate while still waiting.
  sessionLinks.decorateNativeResult({
    session: { id: 'sess-gate', executionNodeId: 'local', state: 'waiting' },
  });
  await workGraph.schedulerTick({ graphId });
  assert.equal(sessionNode(graphId, 'sess-gate').status, 'gated');

  // A detail read with empty pendingRequests clears the gate (transient waiting is running).
  sessionLinks.decorateNativeResult({
    session: { id: 'sess-gate', executionNodeId: 'local', state: 'waiting' },
    pendingRequests: [],
  });
  await workGraph.schedulerTick({ graphId });
  assert.equal(sessionNode(graphId, 'sess-gate').status, 'running');
});
