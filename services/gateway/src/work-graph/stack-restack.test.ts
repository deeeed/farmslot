import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import type {
  MachineParkRecord,
  Run,
  WorkEdge,
  WorkGraphSnapshot,
  WorkNode,
} from '@farmslot/protocol';

const testDir = mkdtempSync(path.join(os.tmpdir(), 'farmslot-wg-stack-restack-test-'));
process.env.FARMSLOT_BACKLOG_FILE = path.join(testDir, 'backlog.json');
process.env.FARMSLOT_DISPATCH_QUEUE_FILE = path.join(testDir, 'queue.json');
process.env.FARMSLOT_WORK_GRAPH_DIR = path.join(testDir, 'graphs');
process.env.FARMSLOT_RUNS_DIR = path.join(testDir, 'runs');
process.env.FARMSLOT_POOL_DIR = path.join(testDir, 'pool');
await mkdir(process.env.FARMSLOT_POOL_DIR, { recursive: true });
await import('../runtime/mock-pty.test-support.js');

import { buildColdContinuationPrompt } from '../machine-parking/cold-continuation.js';
import { pollDetachedCiWatchOnce } from '../machine-parking/detached-ci-watch.js';
import { makeFreedSlotPark, makeRun as baseMakeRun } from '../run-engine/test-fixtures.js';

import {
  planStackedChildRestacks,
  stackRestackDedupeKey,
  stackRetargetDedupeKey,
} from './stack-restack.js';

function makeRun(overrides: Partial<Run> = {}): Run {
  return { ...baseMakeRun(overrides), ...overrides };
}

test.after(async () => {
  const queue = await import('../backlog/dispatch-queue.js');
  await queue.persistQueueNow().catch(() => undefined);
  await rm(testDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function makeParkRecord(
  runId: string,
  branch: string,
  headSha: string,
  prNumber?: number,
): MachineParkRecord {
  return {
    ...makeFreedSlotPark({ id: runId, slotId: 'slot-1' }),
    preservedWorkspace: {
      branch,
      headSha,
      detachedAt: '2026-12-08T00:01:00Z',
    },
    detachedCiWatch: true,
    ...(prNumber ? { detachedCiPrNumber: prNumber } : {}),
  };
}

function makeSnapshot(
  nodes: WorkNode[],
  edges: WorkEdge[],
  ledger: WorkGraphSnapshot['ledger'] = [],
): WorkGraphSnapshot {
  return {
    graph: {
      id: 'wg_stack',
      version: 1,
      project: 'demo-app',
      title: 'Stacked Plan',
      source: { kind: 'manual' },
      status: 'active',
      defaultFailurePolicy: 'halt',
      scheduler: {},
      createdAt: '2026-12-08T00:00:00Z',
      updatedAt: '2026-12-08T00:00:00Z',
    },
    nodes,
    edges,
    gates: [],
    ledger,
  };
}

function makeNode(id: string, latestRunId?: string): WorkNode {
  return {
    id,
    graphId: 'wg_stack',
    kind: 'backlog',
    backlogItemId: `bl_${id}`,
    status: latestRunId ? 'running' : 'planned',
    ...(latestRunId ? { latestRunId, currentFamilyId: latestRunId } : {}),
    waitingOn: [],
    updatedAt: '2026-12-08T00:00:00Z',
  };
}

test('planStackedChildRestacks: parent head SHA advance triggers exactly one deduplicated rebase-onto-parent restack', () => {
  const parentRun = makeRun({
    id: 'run-parent',
    project: 'demo-app',
    branch: 'feat/parent',
    prNumber: 101,
    prState: 'OPEN',
    status: 'monitoring',
  });
  const childRun = makeRun({
    id: 'run-child',
    project: 'demo-app',
    ticketOrPr: 'DEMO-2',
    branch: 'feat/child',
    prNumber: 102,
    prState: 'OPEN',
    status: 'monitoring',
    stack: {
      upstreamNodeId: 'wn_parent',
      upstreamRunId: parentRun.id,
      baseBranch: 'feat/parent',
      upstreamPrNumber: 101,
      resolvedSha: 'sha_parent_v1',
    },
    park: makeParkRecord('run-child', 'feat/child', 'sha_child_1', 102),
  });
  const edge: WorkEdge = {
    id: 'we_stack',
    graphId: 'wg_stack',
    fromNodeId: 'wn_parent',
    toNodeId: 'wn_child',
    condition: { kind: 'published', trigger: 'pr-opened' },
    inheritBranchBase: true,
    required: true,
    status: 'satisfied',
    evidence: {
      prNumber: 101,
      headBranch: 'feat/parent',
      headSha: 'sha_parent_v1',
      observedAt: '2026-12-08T00:00:00Z',
    },
    unlock: { kind: 'enqueue' },
  };
  const snapshot = makeSnapshot(
    [makeNode('wn_parent', parentRun.id), makeNode('wn_child', childRun.id)],
    [edge],
  );

  // Same SHA -> no restack
  const noOp = planStackedChildRestacks({
    snapshot,
    runs: [parentRun, childRun],
    observedParents: [
      {
        parentNodeId: 'wn_parent',
        parentPrNumber: 101,
        parentBranch: 'feat/parent',
        parentHeadSha: 'sha_parent_v1',
        merged: false,
      },
    ],
  });
  assert.equal(noOp.length, 0);

  // Advanced SHA -> exactly one rebase-onto-parent restack
  const plans = planStackedChildRestacks({
    snapshot,
    runs: [parentRun, childRun],
    observedParents: [
      {
        parentNodeId: 'wn_parent',
        parentPrNumber: 101,
        parentBranch: 'feat/parent',
        parentHeadSha: 'sha_parent_v2',
        merged: false,
      },
    ],
  });
  assert.equal(plans.length, 1);
  assert.equal(plans[0]?.action, 'rebase-onto-parent');
  assert.equal(plans[0]?.triggerKind, 'restack');
  assert.equal(plans[0]?.parentPrNumber, 101);
  assert.equal(plans[0]?.parentBranch, 'feat/parent');
  assert.equal(plans[0]?.parentHeadSha, 'sha_parent_v2');
  assert.equal(plans[0]?.childIsParked, true);
  assert.equal(plans[0]?.dedupeKey, stackRestackDedupeKey('wn_child', 'sha_parent_v2'));

  // Recording dedupeKey in ledger prevents loops on repeated polls
  const withLedger = makeSnapshot(snapshot.nodes, snapshot.edges, [
    {
      key: plans[0]!.dedupeKey,
      graphId: 'wg_stack',
      nodeId: 'wn_child',
      actionKind: 'restack',
      readinessVersion: plans[0]!.dedupeKey,
      status: 'completed',
      startedAt: '2026-12-08T00:02:00Z',
      completedAt: '2026-12-08T00:02:01Z',
    },
  ]);
  const deduped = planStackedChildRestacks({
    snapshot: withLedger,
    runs: [parentRun, childRun],
    observedParents: [
      {
        parentNodeId: 'wn_parent',
        parentPrNumber: 101,
        parentBranch: 'feat/parent',
        parentHeadSha: 'sha_parent_v2',
        merged: false,
      },
    ],
  });
  assert.equal(deduped.length, 0);

  // A subsequent third parent commit triggers a fresh restack once
  const nextCommit = planStackedChildRestacks({
    snapshot: withLedger,
    runs: [parentRun, childRun],
    observedParents: [
      {
        parentNodeId: 'wn_parent',
        parentPrNumber: 101,
        parentBranch: 'feat/parent',
        parentHeadSha: 'sha_parent_v3',
        merged: false,
      },
    ],
  });
  assert.equal(nextCommit.length, 1);
  assert.equal(nextCommit[0]?.parentHeadSha, 'sha_parent_v3');
});

test('planStackedChildRestacks: parent merge triggers exactly one deduplicated retarget-to-default-branch action', () => {
  const parentRun = makeRun({
    id: 'run-parent',
    project: 'demo-app',
    branch: 'feat/parent',
    prNumber: 201,
    prState: 'MERGED',
    mergedAt: '2026-12-08T01:00:00Z',
    status: 'done',
  });
  const childRun = makeRun({
    id: 'run-child',
    project: 'demo-app',
    ticketOrPr: 'DEMO-3',
    branch: 'feat/child',
    prNumber: 202,
    prState: 'OPEN',
    status: 'done', // settled open PR awaiting merge still needs base retarget
    stack: {
      upstreamNodeId: 'wn_parent',
      upstreamRunId: parentRun.id,
      baseBranch: 'feat/parent',
      upstreamPrNumber: 201,
      resolvedSha: 'sha_parent_v1',
    },
  });
  const edge: WorkEdge = {
    id: 'we_stack',
    graphId: 'wg_stack',
    fromNodeId: 'wn_parent',
    toNodeId: 'wn_child',
    condition: { kind: 'published', trigger: 'pr-opened' },
    inheritBranchBase: true,
    required: true,
    status: 'satisfied',
    unlock: { kind: 'enqueue' },
  };
  const snapshot = makeSnapshot(
    [makeNode('wn_parent', parentRun.id), makeNode('wn_child', childRun.id)],
    [edge],
  );

  const plans = planStackedChildRestacks({
    snapshot,
    runs: [parentRun, childRun],
    observedParents: [
      {
        parentNodeId: 'wn_parent',
        parentPrNumber: 201,
        parentBranch: 'feat/parent',
        merged: true,
        parentMergedSha: 'sha_merge_main_201',
        defaultBranch: 'main',
      },
    ],
  });
  assert.equal(plans.length, 1);
  assert.equal(plans[0]?.action, 'retarget-to-default-branch');
  assert.equal(plans[0]?.triggerKind, 'retarget-base');
  assert.equal(plans[0]?.targetBaseBranch, 'main');
  assert.equal(plans[0]?.parentMergedSha, 'sha_merge_main_201');
  assert.equal(plans[0]?.dedupeKey, stackRetargetDedupeKey('wn_child', 'sha_merge_main_201'));

  // Deduplicated once recorded in ledger
  const recorded = makeSnapshot(snapshot.nodes, snapshot.edges, [
    {
      key: plans[0]!.dedupeKey,
      graphId: 'wg_stack',
      nodeId: 'wn_child',
      actionKind: 'retarget-base',
      readinessVersion: plans[0]!.dedupeKey,
      status: 'completed',
      startedAt: '2026-12-08T01:01:00Z',
    },
  ]);
  const repeated = planStackedChildRestacks({
    snapshot: recorded,
    runs: [parentRun, childRun],
    observedParents: [
      {
        parentNodeId: 'wn_parent',
        parentPrNumber: 201,
        parentBranch: 'feat/parent',
        merged: true,
        parentMergedSha: 'sha_merge_main_201',
      },
    ],
  });
  assert.equal(repeated.length, 0);

  // Also skipped when child run already retargeted to main
  const alreadyRetargetedChild: Run = {
    ...childRun,
    stack: { ...childRun.stack!, retargetedTo: 'main', upstreamMergeSha: 'sha_merge_main_201' },
  };
  const alreadyRetargeted = planStackedChildRestacks({
    snapshot,
    runs: [parentRun, alreadyRetargetedChild],
    observedParents: [
      {
        parentNodeId: 'wn_parent',
        parentPrNumber: 201,
        parentBranch: 'feat/parent',
        merged: true,
        parentMergedSha: 'sha_merge_main_201',
      },
    ],
  });
  assert.equal(alreadyRetargeted.length, 0);
});

test('planStackedChildRestacks: ignores unstacked after-merge edges and already-merged children', () => {
  const parentRun = makeRun({
    id: 'run-parent',
    project: 'demo-app',
    branch: 'feat/parent',
    prNumber: 301,
    prState: 'OPEN',
  });
  const unstackedChild = makeRun({
    id: 'run-unstacked',
    project: 'demo-app',
    branch: 'feat/unstacked',
    prNumber: 302,
    prState: 'OPEN',
    stack: {
      upstreamNodeId: 'wn_parent',
      upstreamRunId: parentRun.id,
      baseBranch: 'feat/parent',
      upstreamPrNumber: 301,
      resolvedSha: 'sha_v1',
    },
  });
  const mergedChild = makeRun({
    id: 'run-merged-child',
    project: 'demo-app',
    branch: 'feat/merged-child',
    prNumber: 303,
    prState: 'MERGED',
    mergedAt: '2026-12-08T00:30:00Z',
    status: 'done',
    stack: {
      upstreamNodeId: 'wn_parent',
      upstreamRunId: parentRun.id,
      baseBranch: 'feat/parent',
      upstreamPrNumber: 301,
      resolvedSha: 'sha_v1',
    },
  });
  const optedOutChild = makeRun({
    id: 'run-opt-out',
    project: 'demo-app',
    branch: 'feat/opt-out',
    prNumber: 304,
    prState: 'OPEN',
    stack: {
      upstreamNodeId: 'wn_parent',
      upstreamRunId: parentRun.id,
      baseBranch: 'feat/parent',
      upstreamPrNumber: 301,
      resolvedSha: 'sha_v1',
    },
  });
  const snapshot = makeSnapshot(
    [
      makeNode('wn_parent', parentRun.id),
      makeNode('wn_unstacked', unstackedChild.id),
      makeNode('wn_merged_child', mergedChild.id),
      makeNode('wn_opt_out', optedOutChild.id),
    ],
    [
      {
        id: 'we_after_merge',
        graphId: 'wg_stack',
        fromNodeId: 'wn_parent',
        toNodeId: 'wn_unstacked',
        condition: { kind: 'merged' }, // after-merge WITHOUT inheritBranchBase
        required: true,
        status: 'pending',
        unlock: { kind: 'enqueue' },
      },
      {
        id: 'we_stacked_merged_child',
        graphId: 'wg_stack',
        fromNodeId: 'wn_parent',
        toNodeId: 'wn_merged_child',
        condition: { kind: 'published', trigger: 'pr-opened' },
        inheritBranchBase: true,
        required: true,
        status: 'satisfied',
        unlock: { kind: 'enqueue' },
      },
      {
        id: 'we_explicit_no_inherit',
        graphId: 'wg_stack',
        fromNodeId: 'wn_parent',
        toNodeId: 'wn_opt_out',
        condition: { kind: 'published', trigger: 'pr-opened' },
        inheritBranchBase: false,
        required: true,
        status: 'satisfied',
        unlock: { kind: 'enqueue' },
      },
    ],
  );

  // Neither head advance nor parent merge should plan anything for these 3 children
  const onHeadAdvance = planStackedChildRestacks({
    snapshot,
    runs: [parentRun, unstackedChild, mergedChild, optedOutChild],
    observedParents: [
      {
        parentNodeId: 'wn_parent',
        parentPrNumber: 301,
        parentBranch: 'feat/parent',
        parentHeadSha: 'sha_v2',
        merged: false,
      },
    ],
  });
  assert.equal(onHeadAdvance.length, 0);

  const onMerge = planStackedChildRestacks({
    snapshot,
    runs: [parentRun, unstackedChild, mergedChild, optedOutChild],
    observedParents: [
      {
        parentNodeId: 'wn_parent',
        parentPrNumber: 301,
        parentBranch: 'feat/parent',
        merged: true,
        parentMergedSha: 'sha_merge_301',
      },
    ],
  });
  assert.equal(onMerge.length, 0);
});

test('detached PR watch & work-graph reconciliation wire end-to-end restack and retarget-base with deduplication', async (t) => {
  const backlog = await import('../backlog/store.js');
  const queue = await import('../backlog/dispatch-queue.js');
  const runs = await import('../runs/store.js');
  const workGraph = await import('./store.js');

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
  await queue.resetDispatchQueueForTests();
  await backlog.loadBacklog();
  await queue.loadQueue();
  await runs.loadAllRuns();
  await workGraph.loadWorkGraphs();

  const retargetCalls: string[] = [];
  workGraph.setStackRetargeterForTests(async (run) => {
    retargetCalls.push(run.id);
    return { base: 'main', result: `retargeted:#${run.prNumber}->main` };
  });
  t.after(() => {
    workGraph.setStackRetargeterForTests(null);
    workGraph.setUpstreamObserverForTests(null);
  });

  const parentItem = await backlog.createBacklogItem(
    {
      project: 'farmslot-farm',
      title: 'Parent PR',
      sourceKind: 'manual',
      flowType: 'dev',
      autoDispatch: false,
    },
    { kind: 'system' },
  );
  const childItem = await backlog.createBacklogItem(
    {
      project: 'farmslot-farm',
      title: 'Child PR',
      sourceKind: 'manual',
      flowType: 'dev',
      autoDispatch: false,
    },
    { kind: 'system' },
  );
  const created = await workGraph.createWorkGraph(
    { project: 'farmslot-farm', title: 'Stacked auto-restack' },
    { kind: 'system' },
  );
  const graphId = created.graph.graph.id;
  await workGraph.addWorkGraphNode(
    { graphId, id: 'wn_parent', backlogItemId: parentItem.item.id },
    { kind: 'system' },
  );
  await workGraph.addWorkGraphNode(
    { graphId, id: 'wn_child', backlogItemId: childItem.item.id },
    { kind: 'system' },
  );
  await workGraph.addWorkGraphEdge(
    {
      graphId,
      id: 'we_parent_child',
      fromNodeId: 'wn_parent',
      toNodeId: 'wn_child',
      condition: { kind: 'published', trigger: 'pr-opened' },
      inheritBranchBase: true,
    },
    { kind: 'system' },
  );
  await workGraph.activateWorkGraph({ graphId }, { kind: 'system' });

  const parentRun = runs.createRun({
    flowType: 'dev',
    project: 'farmslot-farm',
    ticketOrPr: 'DEMO-10',
    slotId: 'slot-1',
    workGraphId: graphId,
    workNodeId: 'wn_parent',
    backlogItemId: parentItem.item.id,
  });
  runs.updateRun(parentRun.id, {
    status: 'monitoring',
    branch: 'feat/demo-10',
    prNumber: 410,
    prState: 'OPEN',
    detachedCiWatch: true,
    park: makeParkRecord(parentRun.id, 'feat/demo-10', 'sha_410_v1', 410),
  });
  const childRun = runs.createRun({
    flowType: 'dev',
    project: 'farmslot-farm',
    ticketOrPr: 'DEMO-11',
    slotId: 'slot-2',
    workGraphId: graphId,
    workNodeId: 'wn_child',
    backlogItemId: childItem.item.id,
  });
  runs.updateRun(childRun.id, {
    status: 'monitoring',
    branch: 'feat/demo-11',
    prNumber: 411,
    prState: 'OPEN',
    detachedCiWatch: true,
    park: makeParkRecord(childRun.id, 'feat/demo-11', 'sha_411_v1', 411),
    stack: {
      upstreamNodeId: 'wn_parent',
      upstreamRunId: parentRun.id,
      baseBranch: 'feat/demo-10',
      upstreamPrNumber: 410,
      resolvedSha: 'sha_410_v1',
    },
  });
  await workGraph.schedulerTick({ graphId });

  // 1) Detached PR watcher observes parent head SHA advance -> enqueues exactly one `restack` restore
  await pollDetachedCiWatchOnce({
    allRuns: runs.getAllRuns,
    getRun: runs.getRun,
    updateRun: runs.updateRun,
    updateRunStep: runs.updateRunStep,
    persistRun: runs.persistRunNow,
    emit: () => undefined,
    enqueueRestore: (params) => queue.enqueueRestore({ ...params, autoDispatch: false }),
    fetchStatus: async (_target, run) => {
      if (run.id === parentRun.id) {
        return {
          state: 'pending',
          prNumber: 410,
          headBranch: 'feat/demo-10',
          headSha: 'sha_410_v2',
          summary: 'CI running on updated parent commit',
        };
      }
      return { state: 'pending', prNumber: 411, headBranch: 'feat/demo-11', headSha: 'sha_411_v1' };
    },
    onParentPrObserved: async (obs) => {
      await workGraph.reconcileStackedChildrenForParentPr({
        parentRunId: obs.run.id,
        project: obs.project,
        prNumber: obs.prNumber,
        headBranch: obs.headBranch,
        headSha: obs.headSha,
        previousHeadSha: obs.previousHeadSha,
        merged: obs.merged,
        mergeSha: obs.mergeSha,
      });
    },
    now: () => '2026-12-08T02:00:00Z',
  });

  const childAfterRestack = runs.getRun(childRun.id)!;
  assert.equal(childAfterRestack.park?.restorePending, true);
  assert.equal(childAfterRestack.park?.restoreTrigger, 'restack');
  assert.equal(childAfterRestack.detachedWatchDelta?.kind, 'restack');
  assert.equal(childAfterRestack.detachedWatchDelta?.restackContext?.action, 'rebase-onto-parent');
  assert.equal(childAfterRestack.detachedWatchDelta?.restackContext?.parentHeadSha, 'sha_410_v2');

  const queuedAfterRestack = queue
    .getQueueSnapshot()
    .filter((item) => item.restoreRunId === childRun.id);
  assert.equal(queuedAfterRestack.length, 1);
  assert.equal(queuedAfterRestack[0]?.restoreTrigger, 'restack');
  assert.equal(queuedAfterRestack[0]?.restackContext?.parentPrNumber, 410);

  // Verify cold-continuation prompt includes structured stack action context
  const prompt = buildColdContinuationPrompt({
    run: childAfterRestack,
    record: childAfterRestack.park!,
    artifacts: {},
    detachedWatchDelta: childAfterRestack.detachedWatchDelta,
    restoreTrigger: childAfterRestack.park?.restoreTrigger,
  });
  assert.match(prompt, /rebase-onto-parent/);
  assert.match(prompt, /PR #410/);

  // 2) Work-graph schedulerTick with observeExternal observes parent merge -> retargets child PR base & updates restore trigger
  workGraph.setUpstreamObserverForTests(async (_project, prNumber) => {
    assert.equal(prNumber, 410);
    return {
      state: 'closed',
      merged: true,
      headRef: 'feat/demo-10',
      headSha: 'sha_410_v2',
      baseRef: 'main',
      sameRepo: true,
      url: 'https://github.com/example/demo-app/pull/410',
      mergeSha: 'sha_merge_410',
      mergedAt: '2026-12-08T03:00:00Z',
    };
  });

  await workGraph.schedulerTick({ graphId, observeExternal: true });
  await workGraph.schedulerTick({ graphId, observeExternal: true });

  assert.deepEqual(retargetCalls, [childRun.id], 'child PR base retargeted exactly once');
  const childAfterMerge = runs.getRun(childRun.id)!;
  assert.equal(childAfterMerge.stack?.retargetedTo, 'main');
  assert.equal(childAfterMerge.stack?.upstreamMergeSha, 'sha_merge_410');
  assert.equal(childAfterMerge.detachedWatchDelta?.kind, 'retarget-base');
  assert.equal(
    childAfterMerge.detachedWatchDelta?.restackContext?.action,
    'retarget-to-default-branch',
  );

  const projection = workGraph.getWorkGraph({ graphId }).graph;
  const restackEntries = projection.ledger.filter((entry) => entry.actionKind === 'restack');
  const retargetEntries = projection.ledger.filter((entry) => entry.actionKind === 'retarget-base');
  assert.equal(restackEntries.length, 1);
  assert.equal(retargetEntries.length, 1);
  assert.equal(retargetEntries[0]?.key, stackRetargetDedupeKey('wn_child', 'sha_merge_410'));
});
