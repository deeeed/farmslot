import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  buildLivePlanSections,
  livePlanGraphForSession,
  livePlanSessionTree,
  livePlanTargetRoute,
  resolveActiveAfkGoalGraph,
} from '../src/client-cache/live-plan-panel.js';
import type { WorkGraphProjection, WorkNode } from '../src/contracts/work-graph.js';
import {
  isWorkGraphGoalExpansion,
  parseWorkGraphGoalCaps,
  workGraphGoalDispatchHold,
  workGraphGoalExhaustedReason,
  workGraphGoalPolicyDigest,
} from '../src/contracts/work-graph-goal.js';
import { projectSessionNodeStatus } from '../src/contracts/work-graph-session.js';
import { copilotDisplayName, parseCopilotPersonaUpdate } from '../src/rpc/copilot-runtime.js';

test('session node status is a deterministic projection of lifecycle and run state', () => {
  assert.equal(projectSessionNodeStatus({}), 'planned');
  assert.equal(projectSessionNodeStatus({ sessionState: 'running' }), 'running');
  assert.equal(projectSessionNodeStatus({ sessionState: 'waiting' }), 'gated');
  assert.equal(projectSessionNodeStatus({ sessionState: 'idle', pendingRequest: true }), 'gated');
  assert.equal(projectSessionNodeStatus({ sessionState: 'idle' }), 'ready');
  assert.equal(projectSessionNodeStatus({ sessionState: 'closed' }), 'succeeded');
  assert.equal(projectSessionNodeStatus({ sessionState: 'failed' }), 'failed');
  assert.equal(
    projectSessionNodeStatus({ sessionState: 'idle', runStatus: 'monitoring' }),
    'running',
  );
  assert.equal(
    projectSessionNodeStatus({ sessionState: 'running', runStatus: 'done' }),
    'succeeded',
  );
  assert.equal(projectSessionNodeStatus({ runStatus: 'done', runSucceeded: false }), 'failed');
  assert.equal(projectSessionNodeStatus({ runStatus: 'cancelled' }), 'skipped');
  assert.equal(projectSessionNodeStatus({ runStatus: 'human-gating' }), 'gated');
});

test('goal caps validate fail-closed and digests bind the exact envelope', () => {
  assert.equal(parseWorkGraphGoalCaps({ graphId: 'g', maxConcurrentSlots: 0 }).ok, false);
  assert.equal(parseWorkGraphGoalCaps({ graphId: 'g', maxConcurrentSlots: 1.5 }).ok, false);
  assert.equal(
    parseWorkGraphGoalCaps({
      graphId: 'g',
      maxConcurrentSlots: 1,
      // @ts-expect-error only 'free-slot' is a wait policy; runtime validation must agree.
      waitPolicy: 'eager',
    }).ok,
    false,
  );
  const parsed = parseWorkGraphGoalCaps({ graphId: 'g', maxConcurrentSlots: 2, maxSpendUsd: 10 });
  assert.ok(parsed.ok);
  assert.equal(parsed.value.onFailure, 'isolate');
  const digest = workGraphGoalPolicyDigest(parsed.value);
  assert.equal(digest, workGraphGoalPolicyDigest({ ...parsed.value }));
  assert.notEqual(digest, workGraphGoalPolicyDigest({ ...parsed.value, maxSpendUsd: 11 }));
  assert.equal(isWorkGraphGoalExpansion(parsed.value, { ...parsed.value, maxSpendUsd: 5 }), false);
  assert.equal(
    isWorkGraphGoalExpansion(parsed.value, { ...parsed.value, maxConcurrentSlots: 3 }),
    true,
  );
  const { maxSpendUsd: _dropped, ...uncapped } = parsed.value;
  assert.equal(isWorkGraphGoalExpansion(parsed.value, uncapped), true);
  assert.equal(
    isWorkGraphGoalExpansion(parsed.value, { ...parsed.value, onFailure: 'halt' }),
    false,
  );
});

test('goal holds dispatch only while in force', () => {
  const caps = { maxConcurrentSlots: 2 };
  assert.equal(workGraphGoalDispatchHold({ ...caps, state: 'draft' }, 9), undefined);
  assert.equal(workGraphGoalDispatchHold({ ...caps, state: 'active' }, 1), undefined);
  assert.match(workGraphGoalDispatchHold({ ...caps, state: 'active' }, 2) ?? '', /2\/2 in flight/);
  assert.match(workGraphGoalDispatchHold({ ...caps, state: 'paused' }, 0) ?? '', /paused/);
  assert.match(
    workGraphGoalExhaustedReason(
      { maxConcurrentSlots: 1, waitPolicy: 'free-slot', onFailure: 'isolate', maxDurationMin: 60 },
      { spentUsd: 0, elapsedMin: 61 },
    ) ?? '',
    /Duration cap reached/,
  );
});

function node(partial: Partial<WorkNode> & Pick<WorkNode, 'id' | 'kind' | 'status'>): WorkNode {
  return { graphId: 'g', waitingOn: [], updatedAt: '2026-12-18T00:00:00.000Z', ...partial };
}

test('live plan sections project graph, sessions and runs into four sections', () => {
  const graph: WorkGraphProjection = {
    graph: {
      id: 'g',
      version: 1,
      project: 'p',
      title: 'Plan',
      source: { kind: 'manual' },
      status: 'active',
      defaultFailurePolicy: 'isolate',
      scheduler: {},
      createdAt: '2026-12-18T00:00:00.000Z',
      updatedAt: '2026-12-18T00:00:00.000Z',
      executionPolicy: {
        maxConcurrentSlots: 1,
        waitPolicy: 'free-slot',
        onFailure: 'isolate',
        state: 'draft',
        updatedAt: '2026-12-18T00:00:00.000Z',
      },
    },
    nodes: [
      node({
        id: 'lead',
        kind: 'session',
        status: 'running',
        session: { nativeSessionId: 'lead-s', executionNodeId: 'local', label: 'Lead' },
      }),
      node({
        id: 'next',
        kind: 'backlog',
        status: 'waiting',
        waitingOn: [{ kind: 'upstream', upstreamNodeId: 'lead', detail: 'x' }],
      }),
    ],
    edges: [],
    gates: [],
    ledger: [],
  };
  const sessions = [
    { id: 'lead-s', executionNodeId: 'local', state: 'running' as const },
    {
      id: 'child',
      executionNodeId: 'local',
      state: 'waiting' as const,
      hierarchy: { parentSessionId: 'lead-s' },
    },
    { id: 'other', executionNodeId: 'local', state: 'running' as const },
  ];
  const tree = livePlanSessionTree(sessions, 'lead-s');
  assert.deepEqual(
    tree.map((session) => session.id),
    ['lead-s', 'child'],
  );
  const sections = buildLivePlanSections({
    graph,
    sessions: tree,
    runs: [
      {
        id: 'r1',
        status: 'done',
        ticketOrPr: 'T-1',
        workGraphId: 'g',
        completedAt: '2026-12-18T10:00:00.000Z',
      },
      { id: 'r2', status: 'human-gating', ticketOrPr: 'T-2', workGraphId: 'g' },
    ],
    startOfDayMs: Date.parse('2026-12-18T00:00:00.000Z'),
  });
  assert.deepEqual(
    sections.needsYourCall.map((row) => row.key),
    ['session:local/child', 'run:r2', 'goal:g'],
  );
  assert.deepEqual(
    sections.inFlight.map((row) => row.key),
    ['session:local/lead-s'],
  );
  assert.equal(sections.upNext[0]?.detail, 'Waits on Lead');
  assert.equal(sections.shippedToday.count, 1);
  assert.match(sections.goal?.detail ?? '', /0\/1 slots/);
  assert.equal(livePlanGraphForSession([graph], 'lead-s'), graph);
  assert.equal(livePlanGraphForSession([graph], 'nobody'), undefined);
  assert.equal(
    livePlanTargetRoute({ kind: 'session', sessionId: 'a b', executionNodeId: 'local' }),
    '#native?sessionId=a+b&executionNodeId=local',
  );
  assert.equal(
    livePlanTargetRoute({ kind: 'graph', graphId: 'g', nodeId: 'n' }),
    '#plan?graph=g&node=n',
  );
});

test('persona updates validate names and default back to Co-Pilot', () => {
  assert.equal(copilotDisplayName(undefined), 'Co-Pilot');
  assert.equal(copilotDisplayName({ displayName: '  Jarvis ' }), 'Jarvis');
  assert.deepEqual(parseCopilotPersonaUpdate({ displayName: 'Co-Pilot' }), { displayName: null });
  assert.throws(() => parseCopilotPersonaUpdate({ displayName: 'a\nb' }), /one line/);
  assert.deepEqual(parseCopilotPersonaUpdate({ pinnedSkills: ['fs-copilot', 'fs-copilot'] }), {
    pinnedSkills: ['fs-copilot'],
  });
  assert.throws(
    () => parseCopilotPersonaUpdate({ pinnedSkills: ['../etc'] }),
    /Invalid skill name/,
  );
});

test('the AFK goal in force comes from the gateway policy, focused graph first', () => {
  const graph = (id: string, state?: 'active' | 'draft', status = 'active') => ({
    graph: {
      id,
      status: status as 'active' | 'archived',
      ...(state
        ? {
            executionPolicy: {
              maxConcurrentSlots: 1,
              waitPolicy: 'free-slot' as const,
              onFailure: 'isolate' as const,
              state,
              updatedAt: '',
            },
          }
        : {}),
    },
  });
  const graphs = [
    graph('old', 'active', 'archived'),
    graph('draft', 'draft'),
    graph('live', 'active'),
  ];
  assert.equal(resolveActiveAfkGoalGraph(graphs, null)?.graph.id, 'live');
  assert.equal(resolveActiveAfkGoalGraph(graphs, 'draft'), undefined);
  assert.equal(resolveActiveAfkGoalGraph(graphs.slice(0, 2), undefined), undefined);
});
