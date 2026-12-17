import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildMultiGraphOverview,
  collectMonitoredPRsForPlan,
  Methods,
  type PRMonitor,
  type SlotStatus,
  type WorkGraphProjection,
} from '@farmslot/protocol';

import { buildCompanionZeroSlotActions } from '../../lib/pr-automation';

import { COMPANION_MAX_NODE_PILLS } from './plan-model';

function makeMonitor(overrides: Partial<PRMonitor> = {}): PRMonitor {
  const now = new Date().toISOString();
  return {
    id: 'mon-comp-1',
    revision: 2,
    ownerId: 'operator-1',
    config: {
      pr: { host: 'github.com', repo: 'owner/repo', number: 204 },
      account: { host: 'github.com', login: 'operator' },
      project: 'demo',
      policy: { mode: 'notify-only' },
      pollIntervalMs: 300_000,
      watchedChecks: [],
      automaticAttemptLimit: 2,
      cooldownMs: 300_000,
    },
    lifecycle: 'active',
    createdAt: now,
    updatedAt: now,
    originatingRunIds: ['run-204'],
    observation: {
      checkedAt: now,
      headSha: 'deadbeef1234',
      title: 'Companion monitored PR #204',
      author: 'operator',
      state: 'open',
      draft: false,
      mergeability: 'mergeable',
      reviewDecision: 'review-required',
      signals: [],
    },
    incidents: [
      {
        id: 'inc-204',
        signal: {
          key: 'check:lint',
          revision: 'r1',
          kind: 'check',
          checkName: 'lint',
          summary: 'ESLint warning',
          url: 'https://github.com/owner/repo/pull/204/checks',
        },
        firstObservedAt: now,
        lastObservedAt: now,
        attemptCount: 0,
      },
    ],
    repairs: [
      {
        id: 'rep-204',
        mode: 'automatic',
        state: 'running',
        project: 'demo',
        execution: {
          workspacePolicy: { kind: 'exact', machine: 'macwork' },
          models: [{ runner: 'claude', model: 'opus', effort: null, mode: 'warm' }],
          repairTier: 'tier-b',
        },
        tier: 'tier-b',
        headSha: 'deadbeef1234',
        incidentIds: ['inc-204'],
        createdAt: now,
        runId: 'run-rep-204',
      },
    ],
    ...overrides,
  };
}

test('Companion #prs actions dispatch handoff, prune, and full-slot escalation with zero new native deps', () => {
  const calls: Array<{ method: string; payload: unknown }> = [];
  const actions = buildCompanionZeroSlotActions({
    mutate: async (method, payload) => {
      calls.push({ method, payload });
      return undefined;
    },
    slots: [
      {
        slot: 'slot-1',
        machine: 'macwork',
        project: 'demo',
        platform: 'mac',
        lifecycle: 'ready',
        phase: null,
        enabled: true,
        dispatchable: true,
        agent: 'idle',
        runner: 'claude',
        model: 'opus',
      } as SlotStatus,
    ],
    openRepair: () => {},
  });

  const monitor = makeMonitor({
    activeRuns: [{ id: 'run-204', slotId: 'slot-1', status: 'ci-watching' }],
  });
  actions.handoffMonitorRun(monitor);
  actions.pruneMonitorWorkspace(monitor);
  actions.escalateMonitorToFullSlot(monitor);

  assert.deepEqual(
    calls.map((c) => c.method),
    [Methods.PR_WATCH_HANDOFF, Methods.PR_WATCH_PRUNE_WORKSPACE, Methods.PR_WATCH_ESCALATE],
  );
});

test('Companion #plan projects 0-slot monitored PRs onto the multi-graph canvas and list items', () => {
  const now = new Date().toISOString();
  const monitor = makeMonitor();
  const graph: WorkGraphProjection = {
    graph: {
      id: 'wg-comp-1',
      version: 1,
      project: 'demo',
      title: 'Companion Plan Graph',
      source: { kind: 'manual' },
      status: 'active',
      defaultFailurePolicy: 'isolate',
      scheduler: {},
      createdAt: now,
      updatedAt: now,
    },
    nodes: [
      {
        id: 'node-204',
        graphId: 'wg-comp-1',
        kind: 'backlog',
        backlogItemId: 'bl-204',
        status: 'succeeded',
        latestRunId: 'run-204',
        waitingOn: [],
        updatedAt: now,
      },
    ],
    edges: [],
    gates: [],
    ledger: [],
  };

  const overview = buildMultiGraphOverview({
    graphs: [graph],
    backlogItems: [
      {
        id: 'bl-204',
        project: 'demo',
        title: 'PR #204',
        status: 'done',
        priority: 1,
        flowType: 'dev',
        createdAt: now,
        updatedAt: now,
      } as never,
    ],
    monitors: [monitor],
    maxNodePills: COMPANION_MAX_NODE_PILLS,
  });
  assert.equal(overview.cards[0]?.nodePills[0]?.status, '0-slot Tier B');

  const monitoredPrs = collectMonitoredPRsForPlan({
    monitors: [monitor],
    graphs: [graph],
    selectedProjects: ['demo'],
  });
  assert.equal(monitoredPrs.length, 1);
  assert.equal(monitoredPrs[0]?.activeTierShortLabel, 'B');
  assert.equal(monitoredPrs[0]?.openIncidentCount, 1);
  assert.match(monitoredPrs[0]!.prsRouteHash, /^#prs\?/);
  assert.equal(monitoredPrs[0]?.repairRunRouteHash, '#runs?run=run-rep-204');
});
