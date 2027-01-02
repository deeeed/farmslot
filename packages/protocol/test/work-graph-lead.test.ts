import assert from 'node:assert/strict';
import { test } from 'node:test';

import { livePlanSessionTree } from '../src/client-cache/child-lanes.js';
import {
  buildLivePlanSections,
  livePlanGraphForSession,
  type LivePlanSession,
  livePlanTargetRoute,
  resolveActiveAfkGoalGraph,
} from '../src/client-cache/live-plan-panel.js';
import {
  workGraphCleanupReason,
  workGraphExecutingRunCount,
  workGraphsToClear,
} from '../src/client-cache/work-graph-dismiss.js';
import {
  parseWorkGraphGoalForm,
  workGraphGoalActivationDigest,
  workGraphGoalControls,
  workGraphGoalFormFromPolicy,
} from '../src/client-cache/work-graph-goal-form.js';
import {
  workGraphNodeDependencies,
  workGraphNodeLinks,
  workGraphNodeTitle,
} from '../src/client-cache/work-graph-node-views.js';
import type { WorkGraphProjection, WorkNode } from '../src/contracts/work-graph.js';
import {
  isWorkGraphGoalExpansion,
  parseWorkGraphGoalCaps,
  workGraphGoalDispatchHold,
  workGraphGoalExhaustedReason,
  workGraphGoalPolicyDigest,
} from '../src/contracts/work-graph-goal.js';
import { projectSessionNodeStatus } from '../src/contracts/work-graph-session.js';
import { parseCopilotPersonaUpdate } from '../src/rpc/copilot-persona.js';
import { copilotDisplayName } from '../src/rpc/copilot-runtime.js';

test('session node status is a deterministic projection of lifecycle and run state', () => {
  assert.equal(projectSessionNodeStatus({}), 'planned');
  assert.equal(projectSessionNodeStatus({ sessionState: 'running' }), 'running');
  assert.equal(projectSessionNodeStatus({ sessionState: 'waiting' }), 'running');
  assert.equal(
    projectSessionNodeStatus({ sessionState: 'waiting', pendingRequest: true }),
    'gated',
  );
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
  const held = {
    state: 'draft' as const,
    maxConcurrentSlots: 3,
    held: {
      state: 'active' as const,
      caps: {
        maxConcurrentSlots: 1,
        waitPolicy: 'free-slot' as const,
        onFailure: 'isolate' as const,
      },
    },
  };
  assert.match(
    workGraphGoalDispatchHold(held, 1) ?? '',
    /1\/1 in flight\) \(expanded caps await approval\)/,
  );
  assert.equal(workGraphGoalDispatchHold(held, 0), undefined);
  assert.match(
    workGraphGoalExhaustedReason(
      { maxConcurrentSlots: 1, waitPolicy: 'free-slot', onFailure: 'isolate', maxDurationMin: 60 },
      { spentUsd: 0, elapsedMin: 61 },
    ) ?? '',
    /Duration cap reached/,
  );
});

function prLink(number: number, role: 'created' | 'reviewed') {
  return {
    host: 'github.com',
    repo: 'deeeed/farmslot',
    number,
    url: `https://github.com/deeeed/farmslot/pull/${number}`,
    role,
    source: 'auto' as const,
    attachedAt: '2026-12-18T00:00:00.000Z',
  };
}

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
  const sessions: LivePlanSession[] = [
    { id: 'lead-s', executionNodeId: 'local', state: 'running' as const },
    {
      id: 'child',
      executionNodeId: 'local',
      state: 'waiting' as const,
      pendingRequestSince: '2026-12-18T11:00:00.000Z',
      hierarchy: { parentSessionId: 'lead-s' },
    },
    { id: 'other', executionNodeId: 'local', state: 'running' as const },
  ];
  const idleLane = {
    id: 'idle-lane',
    executionNodeId: 'local',
    state: 'idle' as const,
    hierarchy: { parentSessionId: 'lead-s' },
    workLinks: {
      prs: [prLink(31, 'created'), prLink(11, 'created'), prLink(40, 'reviewed')],
      tickets: [],
      // r1 (this lane's run) merged PR 11; another repo's merged PR 31 must not hide ours.
      runIds: ['r1'],
      dropIds: [],
    },
  };
  sessions.push(idleLane);
  const tree = livePlanSessionTree(sessions, 'lead-s');
  assert.deepEqual(
    tree.map((session) => session.id),
    ['lead-s', 'child', 'idle-lane'],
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
        prNumber: 11,
        completedAt: '2026-12-18T10:00:00.000Z',
        mergedAt: '2026-12-18T11:00:00.000Z',
      },
      { id: 'r2', status: 'human-gating', ticketOrPr: 'T-2', workGraphId: 'g' },
      {
        id: 'other-repo',
        status: 'done',
        ticketOrPr: 'X-1',
        prNumber: 31,
        mergedAt: '2026-12-17T11:00:00.000Z',
      },
      // Finished but unmerged: stays In Flight as awaiting merge, never counted as shipped.
      {
        id: 'r3',
        status: 'done',
        ticketOrPr: 'T-3',
        workGraphId: 'g',
        prNumber: 12,
        completedAt: '2026-12-18T10:00:00.000Z',
      },
    ],
    startOfDayMs: Date.parse('2026-12-18T00:00:00.000Z'),
    nowMs: Date.parse('2026-12-18T12:00:00.000Z'),
  });
  assert.deepEqual(
    sections.needsYourCall.map((row) => row.key),
    ['session:local/child', 'run:r2', 'goal:g'],
  );
  assert.deepEqual(
    sections.inFlight.map((row) => row.key),
    ['session:local/lead-s', 'run:r3', 'pr:deeeed/farmslot#31'],
  );
  assert.equal(sections.inFlight.find((row) => row.key === 'run:r3')?.badge, 'awaiting merge');
  assert.equal(sections.inFlight[2]?.badge, 'linked');
  assert.equal(
    livePlanTargetRoute(sections.inFlight[2]!.target!),
    'https://github.com/deeeed/farmslot/pull/31',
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

test('bulk clear offers settled and week-stale plans, never ones with executing runs', () => {
  const now = Date.parse('2026-12-18T00:00:00.000Z');
  const plan = (id: string, status: string, updatedAt = '2026-12-17T00:00:00.000Z') => ({
    graph: { id, status: status as 'done', updatedAt },
  });
  const graphs = [
    plan('done', 'done'),
    plan('failed', 'failed'),
    plan('old-paused', 'paused', '2026-12-01T00:00:00.000Z'),
    plan('fresh-paused', 'paused'),
    plan('busy-done', 'done'),
    plan('archived', 'archived'),
    plan('active', 'active', '2026-11-01T00:00:00.000Z'),
  ];
  const runs = [
    { workGraphId: 'busy-done', status: 'monitoring' as const },
    { workGraphId: 'done', status: 'done' as const },
  ];
  assert.deepEqual(
    workGraphsToClear(graphs, runs, now).map((graph) => graph.graph.id),
    ['done', 'failed', 'old-paused'],
  );
  assert.equal(workGraphCleanupReason(graphs[2]!, runs, now), 'stale');
  assert.equal(workGraphExecutingRunCount('busy-done', runs), 1);
});

test('node views give Command Center and Companion the same titles, links and blockers', () => {
  const lane = node({
    id: 'wn-session-x',
    kind: 'session',
    status: 'running',
    latestRunId: 'run-latest',
    pinnedSlotId: 'slot-pinned',
    session: { nativeSessionId: 'abcdef123456', executionNodeId: 'local' },
  });
  const next = node({ id: 'next', kind: 'backlog', status: 'waiting' });
  assert.equal(workGraphNodeTitle(lane), 'abcdef12');
  assert.deepEqual(
    workGraphNodeLinks(lane).map((link) => livePlanTargetRoute(link.target)),
    [
      '#native?sessionId=abcdef123456&executionNodeId=local',
      '#run/run-latest',
      '#slot/slot-pinned',
    ],
  );
  const deps = workGraphNodeDependencies({
    nodes: [lane, next],
    edges: [
      {
        id: 'e',
        graphId: 'g',
        fromNodeId: lane.id,
        toNodeId: 'next',
        condition: { kind: 'family-done' },
        required: true,
        status: 'pending',
        unlock: { kind: 'enqueue' },
      },
    ],
  });
  assert.deepEqual(deps.get('next'), { blockedBy: ['abcdef12'], unblocks: [] });
  assert.deepEqual(deps.get(lane.id), { blockedBy: [], unblocks: ['next'] });
});

test('the shared goal form keeps graduation and derives the digest from the displayed policy', () => {
  const policy = {
    maxConcurrentSlots: 1,
    waitPolicy: 'free-slot' as const,
    onFailure: 'isolate' as const,
    graduateToLongTermPrMonitor: true,
    state: 'draft' as const,
    updatedAt: '',
  };
  const form = workGraphGoalFormFromPolicy(policy);
  const parsed = parseWorkGraphGoalForm('g', { ...form, maxSpendUsd: '5' });
  assert.ok(parsed.ok);
  assert.equal(parsed.params.graduateToLongTermPrMonitor, true);
  assert.equal(parseWorkGraphGoalForm('g', { ...form, maxConcurrentSlots: '0' }).ok, false);
  const edited = { ...policy, maxConcurrentSlots: 2 };
  assert.notEqual(workGraphGoalActivationDigest(edited), workGraphGoalActivationDigest(policy));
  assert.deepEqual(workGraphGoalControls(policy, 'ACTIVATE AFK GOAL'), {
    canActivate: true,
    canPause: false,
    phraseMatches: true,
  });
  assert.equal(workGraphGoalControls({ ...policy, state: 'exhausted' }).canActivate, false);
});
