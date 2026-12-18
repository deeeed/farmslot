import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Run, WorkGraphProjection, WorkNode } from '@farmslot/protocol';

import { buildNonBacklogNodeView, workGraphSessionNodeLinks } from './work-graph-node-views.js';

const sessionNode: WorkNode = {
  id: 'n-lead',
  graphId: 'g1',
  kind: 'session',
  status: 'gated',
  session: {
    nativeSessionId: 's 1',
    executionNodeId: 'mini',
    runId: 'r1',
    slotId: 'slot-a',
    role: 'worker',
    label: 'Lane A',
    observedState: 'waiting',
    pendingRequest: true,
  },
  waitingOn: [],
  updatedAt: '2026-12-18T10:00:00.000Z',
};

const now = '2026-12-18T10:00:00.000Z';

const graph: WorkGraphProjection = {
  graph: {
    id: 'g1',
    version: 1,
    project: 'farm',
    title: 'Lead graph',
    source: { kind: 'manual' },
    status: 'active',
    defaultFailurePolicy: 'halt',
    scheduler: {},
    createdAt: now,
    updatedAt: now,
  },
  nodes: [sessionNode],
  edges: [],
  gates: [],
  ledger: [],
};

const run: Run = {
  id: 'r1',
  familyId: 'family-1',
  lane: 'production',
  flowType: 'dev',
  status: 'monitoring',
  project: 'farm',
  ticketOrPr: 'MANUAL-000245',
  slotId: 'slot-a',
  branch: 'main',
  taskFile: 'TASK.md',
  steps: [],
  decisions: [],
  metrics: { runner: 'codex', model: 'gpt-5.5', nudgeCount: 0 },
  createdAt: now,
  updatedAt: now,
};

test('session node links open the chat, run and slot', () => {
  assert.deepEqual(
    workGraphSessionNodeLinks(sessionNode).map((link) => link.href),
    ['#native?sessionId=s+1&executionNodeId=mini', '#run/r1', '#slot/slot-a'],
  );
  assert.deepEqual(workGraphSessionNodeLinks({ ...sessionNode, kind: 'backlog' }), []);
});

test('session node view keeps the gateway status and flags a pending answer', () => {
  const view = buildNonBacklogNodeView(graph, sessionNode, [run], undefined);
  assert.equal(view?.executionStatus, 'gated');
  assert.equal(view?.title, 'Lane A');
  assert.equal(view?.run?.id, 'r1');
  assert.match(view?.summary ?? '', /worker session · waiting · waiting on your answer/);
  assert.equal(view?.blockers[0]?.severity, 'warning');
});

test('backlog nodes are left to the backlog overlay', () => {
  const view = buildNonBacklogNodeView(
    graph,
    { ...sessionNode, kind: 'backlog', session: undefined },
    [],
    undefined,
  );
  assert.equal(view, undefined);
});
