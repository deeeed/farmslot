import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  type FleetStatus,
  WORK_GRAPH_GOAL_ACTIVATION_PHRASE,
  workGraphGoalPolicyDigest,
} from '@farmslot/protocol';

import type { WorkOriginator } from '../security/work-originator.js';

const testDir = mkdtempSync(path.join(os.tmpdir(), 'farmslot-goal-policy-test-'));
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

async function freshStores() {
  const backlog = await import('../backlog/store.js');
  const queue = await import('../backlog/dispatch-queue.js');
  const caps = await import('../backlog/dispatch-caps.js');
  const runs = await import('../runs/store.js');
  const fleetState = await import('../fleet/state.js');
  const workGraph = await import('./store.js');
  const goal = await import('./goal-policy.js');
  fleetState.setCachedFleetForTests(emptyFleet);
  for (const file of ['FARMSLOT_BACKLOG_FILE', 'FARMSLOT_DISPATCH_QUEUE_FILE'])
    await rm(process.env[file]!, { force: true });
  // Graph and run directories persist across tests: every test uses its own graph, and
  // removing them would race the stores' asynchronous writes.
  await queue.resetDispatchQueueForTests();
  backlog.initBacklogStore(() => {});
  let created = 0;
  // No background dispatcher: rows are admitted only through the cap hook below, so a
  // scheduled dispatch pass cannot claim rows mid-test. Tests that drive the real loop
  // call `startDispatcher` once every remaining row is held.
  const startDispatcher = () =>
    queue.initDispatchQueue(
      () => {},
      async () => {
        created += 1;
      },
    );
  workGraph.initWorkGraphStore(() => {});
  await queue.loadQueue();
  await backlog.loadBacklog();
  await workGraph.loadWorkGraphs();
  await runs.loadAllRuns();
  return {
    backlog,
    queue,
    caps,
    runs,
    workGraph,
    goal,
    startDispatcher,
    createdRuns: () => created,
  };
}

type Stores = Awaited<ReturnType<typeof freshStores>>;

/** An active graph whose three independent backlog nodes are all enqueued by one tick. */
let graphCounter = 0;
async function graphWithThreeReadyNodes(stores: Stores) {
  graphCounter += 1;
  const graph = await stores.workGraph.createWorkGraph(
    { project: 'farmslot-farm', title: `AFK batch ${graphCounter}` },
    operator,
  );
  const graphId = graph.graph.graph.id;
  for (const name of ['one', 'two', 'three']) {
    const item = await stores.backlog.createBacklogItem(
      {
        project: 'farmslot-farm',
        title: `Task ${name}`,
        sourceKind: 'manual',
        flowType: 'dev',
        status: 'ready',
      },
      operator,
    );
    await stores.workGraph.addWorkGraphNode(
      { graphId, id: name, backlogItemId: item.item.id },
      operator,
    );
  }
  return graphId;
}

async function approveGoal(stores: Stores, graphId: string, maxConcurrentSlots: number) {
  const configured = await stores.goal.configureWorkGraphGoal(
    { graphId, maxConcurrentSlots, maxSpendUsd: 5 },
    operator,
  );
  assert.equal(configured.graph.graph.executionPolicy?.state, 'draft');
  await stores.goal.activateWorkGraphGoal(
    {
      graphId,
      policyDigest: configured.policyDigest,
      typedPhrase: WORK_GRAPH_GOAL_ACTIVATION_PHRASE,
    },
    operator,
  );
}

const noEffects = { schedulePersist: () => {}, broadcastQueue: () => {} };

/**
 * Admits queued graph rows through the production cap hook, one admission per dispatch pass
 * (the real dispatcher starts at most one row per pass), starting a slot-holding run for each.
 */
function dispatchAdmitted(stores: Stores, graphId: string): string[] {
  const admitted: string[] = [];
  for (const row of stores.queue.getQueueSnapshot()) {
    if (row.workGraphId !== graphId || row.status !== 'queued') continue;
    stores.goal.beginGoalAdmissionPass();
    if (stores.caps.isQueueCapHeld(row, stores.queue.getQueueSnapshot(), noEffects)) continue;
    const run = stores.runs.createRun({
      project: 'farmslot-farm',
      flowType: 'dev',
      ticketOrPr: row.workNodeId ?? row.id,
      mode: 'autonomous',
    });
    stores.runs.updateRun(run.id, {
      status: 'monitoring',
      workGraphId: graphId,
      workNodeId: row.workNodeId,
    });
    stores.queue.removeQueueItemInternal(row.id, 'test-dispatched');
    admitted.push(run.id);
  }
  return admitted;
}

test('an active goal multiplexes a 3-node batch over a 2-slot pool and frees slots on park', async () => {
  const stores = await freshStores();
  const graphId = await graphWithThreeReadyNodes(stores);
  await approveGoal(stores, graphId, 2);
  await stores.workGraph.activateWorkGraph({ graphId }, operator);
  assert.equal(
    stores.queue.getQueueSnapshot().filter((row) => row.workGraphId === graphId).length,
    3,
  );

  const first = dispatchAdmitted(stores, graphId);
  assert.equal(first.length, 2, 'never more runs than maxConcurrentSlots');

  // The real dispatch loop honors the same hold before claiming anything.
  stores.startDispatcher();
  await stores.queue.tryDispatchNext();
  assert.equal(stores.createdRuns(), 0);
  const held = stores.queue.getQueueSnapshot().find((row) => row.workGraphId === graphId)!;
  assert.match(held.waitingReason ?? '', /waiting for a free slot \(2\/2 in flight\)/);

  // ADR-075: a parked run that released its slot no longer counts against the envelope.
  const parked = stores.runs.getRun(first[0]!)!;
  stores.runs.updateRun(parked.id, {
    status: 'ci-watching',
    detachedCiWatch: true,
  });
  assert.equal(dispatchAdmitted(stores, graphId).length, 1);
  await stores.workGraph.schedulerTick({ graphId });
  const usage = stores.workGraph.getWorkGraph({ graphId }).graph.graph.executionPolicy?.usage;
  assert.equal(usage?.inFlightSlots, 2);
});

test('a 1-slot goal runs strictly one node at a time', async () => {
  const stores = await freshStores();
  const graphId = await graphWithThreeReadyNodes(stores);
  await approveGoal(stores, graphId, 1);
  await stores.workGraph.activateWorkGraph({ graphId }, operator);
  const [only] = dispatchAdmitted(stores, graphId);
  assert.ok(only);
  assert.equal(dispatchAdmitted(stores, graphId).length, 0);
  stores.runs.updateRun(only, { status: 'done' });
  assert.equal(dispatchAdmitted(stores, graphId).length, 1);
});

test('a draft goal never constrains or authorizes dispatch; pausing the plan holds the goal', async () => {
  const stores = await freshStores();
  const graphId = await graphWithThreeReadyNodes(stores);
  await stores.goal.configureWorkGraphGoal({ graphId, maxConcurrentSlots: 1 }, operator);
  await stores.workGraph.activateWorkGraph({ graphId }, operator);
  assert.equal(dispatchAdmitted(stores, graphId).length, 3);
});

test('spend cap stops an active goal and holds its remaining rows', async () => {
  const stores = await freshStores();
  const graphId = await graphWithThreeReadyNodes(stores);
  await approveGoal(stores, graphId, 2);
  await stores.workGraph.activateWorkGraph({ graphId }, operator);
  const [runId] = dispatchAdmitted(stores, graphId);
  stores.runs.updateRun(runId!, {
    liveSessionUsage: {
      worker: {
        sessionKey: 'worker',
        runner: 'scripted',
        final: false,
        available: true,
        costUsd: 6,
        observedAt: new Date().toISOString(),
      },
    },
  });
  await stores.workGraph.schedulerTick({ graphId });
  const policy = stores.workGraph.getWorkGraph({ graphId }).graph.graph.executionPolicy!;
  assert.equal(policy.state, 'exhausted');
  assert.match(policy.exhaustedReason ?? '', /Spend cap reached/);
  assert.equal(dispatchAdmitted(stores, graphId).length, 0);
  stores.startDispatcher();
  await stores.queue.tryDispatchNext();
  const held = stores.queue.getQueueSnapshot().find((row) => row.workGraphId === graphId)!;
  assert.match(held.waitingReason ?? '', /AFK goal stopped: Spend cap reached/);
});

test('activation fails closed and any cap expansion needs a fresh approval', async () => {
  const stores = await freshStores();
  const graphId = await graphWithThreeReadyNodes(stores);
  const configured = await stores.goal.configureWorkGraphGoal(
    { graphId, maxConcurrentSlots: 1, maxSpendUsd: 10 },
    operator,
  );
  const digest = configured.policyDigest;
  const activate = (params: Record<string, unknown>, originator: WorkOriginator = operator) =>
    stores.goal.activateWorkGraphGoal(
      { graphId, policyDigest: digest, typedPhrase: WORK_GRAPH_GOAL_ACTIVATION_PHRASE, ...params },
      originator,
    );
  await assert.rejects(activate({ typedPhrase: 'yes' }), /typedPhrase must exactly match/);
  await assert.rejects(activate({ policyDigest: 'goal-stale' }), /changed since it was shown/);
  await assert.rejects(activate({}, { kind: 'system' }), /authenticated operator/);
  await assert.rejects(
    activate({ nativeSession: { sessionId: 's', executionNodeId: 'local' } }),
    /not an agent session/,
  );
  const active = await activate({});
  const approval = active.graph.graph.executionPolicy?.approval;
  assert.equal(approval?.approvedByPrincipalId, 'local-admin');
  assert.equal(approval?.policyDigest, digest);

  const tightened = await stores.goal.configureWorkGraphGoal(
    { graphId, maxConcurrentSlots: 1, maxSpendUsd: 4 },
    operator,
  );
  assert.equal(tightened.requiresApproval, false);
  assert.equal(tightened.graph.graph.executionPolicy?.state, 'active');

  for (const expansion of [
    { maxConcurrentSlots: 2, maxSpendUsd: 4 },
    { maxConcurrentSlots: 1 },
    { maxConcurrentSlots: 1, maxSpendUsd: 4, graduateToLongTermPrMonitor: true },
  ]) {
    const next = await stores.goal.configureWorkGraphGoal({ graphId, ...expansion }, operator);
    assert.equal(next.requiresApproval, true, JSON.stringify(expansion));
    assert.equal(next.graph.graph.executionPolicy?.state, 'draft');
    assert.equal(next.graph.graph.executionPolicy?.approval, undefined);
    assert.equal(next.policyDigest, workGraphGoalPolicyDigest(next.graph.graph.executionPolicy!));
    await activate({ policyDigest: next.policyDigest });
  }
  await stores.workGraph.pauseWorkGraph({ graphId }, operator);
  assert.equal(
    stores.workGraph.getWorkGraph({ graphId }).graph.graph.executionPolicy?.state,
    'paused',
  );
  await assert.rejects(
    stores.goal.configureWorkGraphGoal({ graphId, maxConcurrentSlots: 9 }, operator),
    /maxConcurrentSlots must be a number/,
  );
});

test('saving an expanded draft keeps the approved cap until the new digest is approved', async () => {
  const stores = await freshStores();
  const graphId = await graphWithThreeReadyNodes(stores);
  await approveGoal(stores, graphId, 1);
  await stores.workGraph.activateWorkGraph({ graphId }, operator);
  assert.equal(dispatchAdmitted(stores, graphId).length, 1);

  const expanded = await stores.goal.configureWorkGraphGoal(
    { graphId, maxConcurrentSlots: 2, maxSpendUsd: 5 },
    operator,
  );
  assert.equal(expanded.requiresApproval, true);
  assert.equal(expanded.graph.graph.executionPolicy?.held?.caps.maxConcurrentSlots, 1);
  assert.equal(dispatchAdmitted(stores, graphId).length, 0, 'the second job stays queued');
  const row = stores.queue.getQueueSnapshot().find((item) => item.workGraphId === graphId)!;
  stores.goal.beginGoalAdmissionPass();
  assert.match(
    stores.goal.workGraphGoalQueueHold(row, stores.queue.getQueueSnapshot()) ?? '',
    /1\/1 in flight\) \(expanded caps await approval\)/,
  );

  await stores.goal.activateWorkGraphGoal(
    {
      graphId,
      policyDigest: expanded.policyDigest,
      typedPhrase: WORK_GRAPH_GOAL_ACTIVATION_PHRASE,
    },
    operator,
  );
  assert.equal(dispatchAdmitted(stores, graphId).length, 1);
});

test('restore rows of parked goal runs take a slot only when the goal has capacity', async () => {
  const stores = await freshStores();
  const graphId = await graphWithThreeReadyNodes(stores);
  await approveGoal(stores, graphId, 1);
  await stores.workGraph.activateWorkGraph({ graphId }, operator);
  const [first] = dispatchAdmitted(stores, graphId);
  // ADR-075 park: the first run releases its slot, so a second goal job may start.
  stores.runs.updateRun(first!, { status: 'ci-watching', detachedCiWatch: true });
  const [second] = dispatchAdmitted(stores, graphId);
  assert.ok(second);
  const restore = stores.queue.enqueueRestore(
    { runId: first!, project: 'farmslot-farm', trigger: 'ci-failed' },
    operator,
  );
  const restoreRow = stores.queue.getQueueSnapshot().find((row) => row.id === restore.id)!;
  assert.equal(restoreRow.workGraphId, undefined, 'restore rows carry only the parked run id');
  stores.goal.beginGoalAdmissionPass();
  assert.equal(
    stores.caps.isQueueCapHeld(restoreRow, stores.queue.getQueueSnapshot(), noEffects),
    true,
  );
  stores.runs.updateRun(second!, { status: 'done' });
  stores.goal.beginGoalAdmissionPass();
  assert.equal(
    stores.caps.isQueueCapHeld(restoreRow, stores.queue.getQueueSnapshot(), noEffects),
    false,
  );
});

test('switching PR graduation off on an approved goal removes it from the saved policy', async () => {
  const stores = await freshStores();
  const graphId = await graphWithThreeReadyNodes(stores);
  const configured = await stores.goal.configureWorkGraphGoal(
    { graphId, maxConcurrentSlots: 1, graduateToLongTermPrMonitor: true },
    operator,
  );
  await stores.goal.activateWorkGraphGoal(
    {
      graphId,
      policyDigest: configured.policyDigest,
      typedPhrase: WORK_GRAPH_GOAL_ACTIVATION_PHRASE,
    },
    operator,
  );
  assert.equal(stores.goal.workGraphGoalGraduatesRun({ workGraphId: graphId }), true);
  const off = await stores.goal.configureWorkGraphGoal(
    { graphId, maxConcurrentSlots: 1, graduateToLongTermPrMonitor: false },
    operator,
  );
  const saved = off.graph.graph.executionPolicy!;
  assert.equal(off.requiresApproval, false, 'turning a capability off is a tightening');
  assert.equal(saved.graduateToLongTermPrMonitor, undefined);
  assert.equal(off.policyDigest, workGraphGoalPolicyDigest(saved));
  assert.equal(stores.goal.workGraphGoalGraduatesRun({ workGraphId: graphId }), false);
});
