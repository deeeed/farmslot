import assert from 'node:assert/strict';
import test from 'node:test';

import type { WorkEdge, WorkGraphExecutionPolicy, WorkNode } from '@farmslot/protocol';

import { planGoalControls, planGraphNodeViews } from './plan-graph-node-model';

function node(id: string, overrides: Partial<WorkNode> = {}): WorkNode {
  return {
    id,
    graphId: 'g1',
    kind: 'backlog',
    status: 'planned',
    waitingOn: [],
    updatedAt: '2026-12-18T00:00:00.000Z',
    ...overrides,
  };
}

function edge(from: string, to: string, overrides: Partial<WorkEdge> = {}): WorkEdge {
  return {
    id: `${from}->${to}`,
    graphId: 'g1',
    fromNodeId: from,
    toNodeId: to,
    condition: { kind: 'merged' },
    required: true,
    status: 'pending',
    unlock: { kind: 'enqueue' },
    ...overrides,
  };
}

const leadSession = node('lead', {
  kind: 'session',
  status: 'gated',
  session: {
    nativeSessionId: 'sess-1',
    executionNodeId: 'macpro',
    role: 'lead',
    label: 'Lead',
    observedState: 'waiting',
    pendingRequest: true,
    runId: 'run-9',
    slotId: 'slot-a',
  },
});

test('session nodes show role, observed state and link to session, run and slot', () => {
  const [view] = planGraphNodeViews({ nodes: [leadSession], edges: [] });
  assert.equal(view?.title, 'Lead');
  assert.equal(view?.meta, 'lead session · waiting · needs your answer · gated');
  assert.equal(view?.attention, true);
  assert.deepEqual(
    view?.links.map((link) => link.target),
    [
      { kind: 'session', sessionId: 'sess-1', executionNodeId: 'macpro' },
      { kind: 'run', runId: 'run-9' },
      { kind: 'slot', slotId: 'slot-a' },
    ],
  );
});

test('pending required edges become blockers and unblocks; satisfied or optional edges do not', () => {
  const views = planGraphNodeViews(
    {
      nodes: [leadSession, node('b1', { backlogItemId: 'BL-1' }), node('b2'), node('b3')],
      edges: [
        edge('lead', 'b1'),
        edge('b1', 'b2', { status: 'satisfied' }),
        edge('b1', 'b3', { required: false }),
      ],
    },
    new Map([['b2', 'Pill title']]),
  );
  const byId = new Map(views.map((view) => [view.id, view]));
  assert.deepEqual(byId.get('b1')?.blockedBy, ['Lead']);
  assert.deepEqual(byId.get('lead')?.unblocks, ['BL-1']);
  assert.deepEqual(byId.get('b1')?.unblocks, []);
  assert.equal(byId.get('b2')?.title, 'Pill title');
  assert.equal(byId.get('b1')?.meta, 'planned');
  assert.deepEqual(byId.get('b3')?.links, []);
});

test('backlog nodes link to their latest run only', () => {
  const [view] = planGraphNodeViews({
    nodes: [node('b1', { latestRunId: 'run-1', onFailure: 'halt' })],
    edges: [],
  });
  assert.equal(view?.meta, 'planned · onFailure:halt');
  assert.deepEqual(
    view?.links.map((link) => link.key),
    ['run'],
  );
});

test('goal controls follow the gateway goal state', () => {
  const policy = (state: WorkGraphExecutionPolicy['state']): WorkGraphExecutionPolicy => ({
    state,
    maxConcurrentSlots: 1,
    waitPolicy: 'free-slot',
    onFailure: 'isolate',
    updatedAt: '2026-12-18T00:00:00.000Z',
  });
  assert.deepEqual(planGoalControls(undefined), { canActivate: false, canPause: false });
  assert.deepEqual(planGoalControls(policy('draft')), { canActivate: true, canPause: false });
  assert.deepEqual(planGoalControls(policy('paused')), { canActivate: true, canPause: false });
  assert.deepEqual(planGoalControls(policy('active')), { canActivate: false, canPause: true });
  assert.deepEqual(planGoalControls(policy('exhausted')), { canActivate: false, canPause: false });
});
