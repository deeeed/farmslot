import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import type { FleetStatus } from '@farmslot/protocol';

import type { WorkOriginator } from '../security/work-originator.js';

const testDir = mkdtempSync(path.join(os.tmpdir(), 'farmslot-graph-dismiss-test-'));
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
const methods = await import('../methods/work-graph.js');
const { runWithSessionOriginator } = await import('../security/work-originator.js');

fleetState.setCachedFleetForTests(emptyFleet);
backlog.initBacklogStore(() => {});
workGraph.initWorkGraphStore(() => {});
await queue.loadQueue();
await backlog.loadBacklog();
await workGraph.loadWorkGraphs();
await runs.loadAllRuns();

let counter = 0;
/** An active plan with two queued nodes; one node also has a run of the given status. */
async function planWithQueueAndRun(runStatus: 'monitoring' | 'done') {
  counter += 1;
  const created = await workGraph.createWorkGraph(
    { project: 'farmslot-farm', title: `Dismiss plan ${counter}` },
    operator,
  );
  const graphId = created.graph.graph.id;
  for (const name of ['a', 'b']) {
    const item = await backlog.createBacklogItem(
      {
        project: 'farmslot-farm',
        title: `Dismiss task ${name} ${counter}`,
        sourceKind: 'manual',
        flowType: 'dev',
        status: 'ready',
      },
      operator,
    );
    await workGraph.addWorkGraphNode({ graphId, id: name, backlogItemId: item.item.id }, operator);
  }
  await workGraph.activateWorkGraph({ graphId }, operator);
  const run = runs.createRun({
    project: 'farmslot-farm',
    flowType: 'dev',
    ticketOrPr: `history ${counter}`,
    mode: 'autonomous',
  });
  runs.updateRun(run.id, { status: runStatus, workGraphId: graphId, workNodeId: 'a' });
  return { graphId, runId: run.id };
}

const graphRows = (graphId: string) =>
  queue.getQueueSnapshot().filter((row) => row.workGraphId === graphId);
const asOperator = <T>(operation: () => Promise<T>) =>
  runWithSessionOriginator(
    { id: 'local-admin', subject: { type: 'person', displayName: 'Operator' }, roles: [] },
    operation,
  );

test('archive refuses executing runs, then cancels queued rows and hides the plan', async () => {
  const { graphId, runId } = await planWithQueueAndRun('monitoring');
  assert.equal(graphRows(graphId).length, 2);
  await assert.rejects(
    asOperator(() => methods.workGraphArchive({ graphId })),
    /Archive refused: 1 run\(s\) of this plan are still executing/,
  );
  assert.equal(workGraph.getWorkGraph({ graphId }).graph.graph.status, 'active');

  const result = await asOperator(() => methods.workGraphArchive({ graphId, force: true }));
  assert.deepEqual(result, { graphId, status: 'archived', cancelledQueueItems: 2 });
  assert.equal(graphRows(graphId).length, 0);
  assert.equal(
    workGraph.listWorkGraphs().graphs.some((graph) => graph.graph.id === graphId),
    false,
  );
  assert.equal(
    workGraph.listWorkGraphs({ includeArchived: true }).graphs.some((g) => g.graph.id === graphId),
    true,
  );
  assert.equal(runs.getRun(runId)?.workGraphId, graphId, 'historical runs are kept');
  const ticked = await workGraph.schedulerTick({});
  assert.equal(
    ticked.graphs.some((graph) => graph.graph.id === graphId),
    false,
  );
});

test('delete removes the record and file, detaches backlog, and keeps runs', async () => {
  const { graphId, runId } = await planWithQueueAndRun('done');
  const itemIds = workGraph
    .getWorkGraph({ graphId })
    .graph.nodes.map((node) => node.backlogItemId!);
  const file = path.join(process.env.FARMSLOT_WORK_GRAPH_DIR!, `${graphId}.json`);
  assert.ok(existsSync(file));

  const result = await asOperator(() => methods.workGraphDelete({ graphId }));
  assert.deepEqual(result, { graphId, status: 'deleted', cancelledQueueItems: 2 });
  assert.throws(() => workGraph.getWorkGraph({ graphId }), /Work graph not found/);
  assert.equal(existsSync(file), false);
  assert.equal(graphRows(graphId).length, 0);
  for (const itemId of itemIds)
    assert.equal(backlog.getBacklogItemSnapshot(itemId)?.workGraphId, undefined);
  assert.equal(runs.getRun(runId)?.status, 'done', 'historical runs are kept');

  await workGraph.loadWorkGraphs();
  assert.throws(() => workGraph.getWorkGraph({ graphId }), /Work graph not found/);
});

test('delete refuses executing runs unless forced, and validates params', async () => {
  const { graphId } = await planWithQueueAndRun('monitoring');
  await assert.rejects(
    asOperator(() => methods.workGraphDelete({ graphId })),
    /Delete refused/,
  );
  await assert.rejects(
    // @ts-expect-error force must be a boolean; the gateway rejects it too.
    asOperator(() => methods.workGraphDelete({ graphId, force: 'yes' })),
    /force must be a boolean/,
  );
  const forced = await asOperator(() => methods.workGraphDelete({ graphId, force: true }));
  assert.equal(forced.status, 'deleted');
});

test('a pending restore of a parked plan run blocks archive and delete, even with force', async () => {
  const { graphId, runId } = await planWithQueueAndRun('done');
  runs.updateRun(runId, { status: 'human-gating' });
  queue.enqueueRestore({ runId, project: 'farmslot-farm', trigger: 'decision-resolved' }, operator);
  await assert.rejects(
    asOperator(() => methods.workGraphArchive({ graphId, force: true })),
    /pending restore/,
  );
  await assert.rejects(
    asOperator(() => methods.workGraphDelete({ graphId, force: true })),
    /pending restore/,
  );
  assert.equal(workGraph.getWorkGraph({ graphId }).graph.graph.status, 'active');
});
