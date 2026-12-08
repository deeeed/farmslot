import assert from 'node:assert/strict';
import test from 'node:test';

import { GATEWAY_COMMAND_METHODS } from '../../src/client-cache/command-method.js';
import {
  isStackUnlockCondition,
  Methods,
  WORK_GRAPH_ERROR_CODES,
  WorkGraphMethods,
  type WorkGraphProjection,
} from '../../src/index.js';

test('work graph protocol exports method constants and v1 projection shape', () => {
  assert.equal(WorkGraphMethods.create, Methods.WORK_GRAPH_CREATE);
  assert.equal(WorkGraphMethods.addNodesBatch, Methods.WORK_GRAPH_ADD_NODES_BATCH);
  assert.equal(WorkGraphMethods.upsertEdge, Methods.WORK_GRAPH_UPSERT_EDGE);
  assert.equal(WorkGraphMethods.reorderLane, Methods.WORK_GRAPH_REORDER_LANE);
  assert.equal(WorkGraphMethods.removeNode, Methods.WORK_GRAPH_REMOVE_NODE);
  assert.equal(WorkGraphMethods.removeEdge, Methods.WORK_GRAPH_REMOVE_EDGE);
  assert.equal(WorkGraphMethods.schedulerTick, 'workGraph.schedulerTick');

  assert.ok(GATEWAY_COMMAND_METHODS.includes(Methods.WORK_GRAPH_UPSERT_EDGE));
  assert.ok(GATEWAY_COMMAND_METHODS.includes(Methods.WORK_GRAPH_REORDER_LANE));
  assert.ok(GATEWAY_COMMAND_METHODS.includes(Methods.WORK_GRAPH_ADD_NODES_BATCH));

  assert.equal(WORK_GRAPH_ERROR_CODES.CYCLE, 'WORK_GRAPH_CYCLE');
  assert.equal(WORK_GRAPH_ERROR_CODES.INVALID_PARAMS, 'INVALID_PARAMS');

  assert.equal(isStackUnlockCondition({ kind: 'published' }), true);
  assert.equal(isStackUnlockCondition({ kind: 'published', trigger: 'pr-opened' }), true);
  assert.equal(isStackUnlockCondition({ kind: 'merged' }), false);
  assert.equal(isStackUnlockCondition({ kind: 'family-done' }), false);
  assert.equal(isStackUnlockCondition({ kind: 'manual', gateId: 'go' }), false);
  assert.equal(isStackUnlockCondition({ kind: 'reference-status' }), false);

  const projection: WorkGraphProjection = {
    graph: {
      id: 'wg_demo',
      version: 1,
      project: 'farmslot-farm',
      title: 'Demo graph',
      source: { kind: 'manual' },
      pinned: true,
      defaultForProject: 'farmslot-farm',
      status: 'planning',
      defaultFailurePolicy: 'halt',
      scheduler: {},
      createdAt: '2026-06-29T00:00:00.000Z',
      updatedAt: '2026-06-29T00:00:00.000Z',
    },
    nodes: [
      {
        id: 'wn_demo',
        graphId: 'wg_demo',
        kind: 'backlog',
        backlogItemId: 'backlog-1',
        pinnedSlotId: 'macwork-ff-1',
        laneOrder: 10,
        status: 'waiting',
        waitingOn: [{ kind: 'upstream', edgeId: 'we_demo', detail: 'Waiting on upstream' }],
        updatedAt: '2026-06-29T00:00:00.000Z',
      },
    ],
    edges: [
      {
        id: 'we_demo',
        graphId: 'wg_demo',
        fromNodeId: 'wn_upstream',
        toNodeId: 'wn_demo',
        condition: { kind: 'published', trigger: 'pr-opened' },
        required: true,
        status: 'satisfied',
        evidence: {
          prNumber: 42,
          headBranch: 'feat/upstream',
          observedAt: '2026-06-29T00:01:00.000Z',
        },
        unlock: { kind: 'enqueue' },
      },
    ],
    gates: [],
    ledger: [],
  };

  assert.equal(projection.graph.pinned, true);
  assert.equal(projection.graph.defaultForProject, 'farmslot-farm');
  assert.equal(projection.nodes[0]?.pinnedSlotId, 'macwork-ff-1');
  assert.equal(projection.nodes[0]?.laneOrder, 10);
  assert.equal(projection.nodes[0]?.waitingOn[0]?.kind, 'upstream');
  assert.equal(projection.edges[0]?.evidence?.headBranch, 'feat/upstream');
});
