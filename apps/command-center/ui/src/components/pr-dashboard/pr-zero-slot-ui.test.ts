import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildMultiGraphOverview,
  collectMonitoredPRsForPlan,
  Methods,
  type PRMonitor,
  prMonitorZeroSlotSummary,
  type RunListRow,
  type SlotStatus,
  type WorkGraphProjection,
} from '@farmslot/protocol';

import { buildWorkGraphExecutionOverlay } from '../work-graph/work-graph-execution-overlay.js';
import {
  attachMonitoredPRsToOverlay,
  getOverlayNodeMonitoredPR,
} from '../work-graph/work-graph-overview.js';

import {
  dispatchMonitorCardMutation,
  findHandoffCandidateRunForPR,
} from './pr-automation-cards.js';

function makeMonitor(overrides: Partial<PRMonitor> = {}): PRMonitor {
  const now = new Date().toISOString();
  return {
    id: 'mon-1',
    revision: 3,
    ownerId: 'operator-1',
    config: {
      pr: { host: 'github.com', repo: 'owner/repo', number: 101 },
      account: { host: 'github.com', login: 'operator' },
      project: 'demo',
      policy: {
        mode: 'automatic-repair',
        execution: {
          workspacePolicy: { kind: 'exact', machine: 'macwork' },
          models: [{ runner: 'claude', model: 'opus', effort: null, mode: 'warm' }],
          repairTier: 'tier-a',
        },
      },
      pollIntervalMs: 300_000,
      watchedChecks: [],
      automaticAttemptLimit: 2,
      cooldownMs: 300_000,
    },
    lifecycle: 'active',
    createdAt: now,
    updatedAt: now,
    originatingRunIds: ['run-pr-101'],
    observation: {
      checkedAt: now,
      headSha: 'abc123def456',
      title: 'Add 0-slot PR monitoring',
      author: 'operator',
      state: 'open',
      draft: false,
      mergeability: 'mergeable',
      reviewDecision: 'review-required',
      signals: [],
    },
    incidents: [
      {
        id: 'inc-1',
        signal: {
          key: 'review:1',
          revision: 'r1',
          kind: 'feedback',
          summary: 'Nit: rename variable',
          url: 'https://github.com/owner/repo/pull/101#discussion_r1',
        },
        firstObservedAt: now,
        lastObservedAt: now,
        attemptCount: 0,
      },
    ],
    repairs: [
      {
        id: 'rep-1',
        mode: 'automatic',
        state: 'running',
        project: 'demo',
        execution: {
          workspacePolicy: { kind: 'exact', machine: 'macwork' },
          models: [{ runner: 'claude', model: 'opus', effort: null, mode: 'warm' }],
          repairTier: 'tier-a',
        },
        tier: 'tier-a',
        headSha: 'abc123def456',
        incidentIds: ['inc-1'],
        createdAt: now,
        runId: 'run-repair-1',
      },
    ],
    repairWorkspace: {
      workspaceId: 'ws-1',
      machine: 'macwork',
      tier: 'tier-a',
      checkoutPath: '/tmp/ws-1/source',
      headSha: 'abc123def456',
      headBranch: 'feat/zero-slot',
      state: 'active',
      diskBytes: 4 * 1024 * 1024,
      createdAt: now,
      lastUsedAt: now,
    },
    ...overrides,
  };
}

test('Command Center #prs actions dispatch Move to Long-Term Monitoring, Escalate to Full Slot, and Prune worktree', async () => {
  const monitor = makeMonitor();
  const summary = prMonitorZeroSlotSummary(monitor);
  assert.equal(summary.isZeroSlot, true);
  assert.equal(summary.activeTier, 'tier-a');
  assert.equal(summary.workspaceFootprintLabel, '4.0 MB (Tier A)');
  assert.equal(summary.canPrune, true);
  assert.equal(summary.canEscalate, true);

  const idleSummary = prMonitorZeroSlotSummary(
    makeMonitor({ repairWorkspace: undefined, repairs: [] }),
  );
  assert.equal(idleSummary.workspaceFootprintLabel, '0 MB idle');
  assert.equal(idleSummary.canPrune, false);

  const calls: Array<{ method: string; payload: unknown }> = [];
  const mutate = async <T>(method: string, payload: unknown): Promise<T | undefined> => {
    calls.push({ method, payload });
    return undefined;
  };
  const slots: SlotStatus[] = [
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
  ];

  await dispatchMonitorCardMutation({
    action: 'prune-workspace',
    monitor,
    slots,
    mutate,
    openEdit: () => {},
    openRepair: () => {},
  });
  await dispatchMonitorCardMutation({
    action: 'escalate',
    monitor,
    slots,
    mutate,
    openEdit: () => {},
    openRepair: () => {},
  });
  await dispatchMonitorCardMutation({
    action: 'handoff',
    monitor: makeMonitor({
      activeRuns: [{ id: 'run-live-1', slotId: 'slot-1', status: 'ci-watching' }],
    }),
    slots,
    mutate,
    openEdit: () => {},
    openRepair: () => {},
  });

  assert.deepEqual(
    calls.map((c) => c.method),
    [Methods.PR_WATCH_PRUNE_WORKSPACE, Methods.PR_WATCH_ESCALATE, Methods.PR_WATCH_HANDOFF],
  );

  const candidateRun = findHandoffCandidateRunForPR(101, 'demo', [
    {
      id: 'run-live-1',
      project: 'demo',
      prNumber: 101,
      status: 'ci-watching',
      slotId: 'slot-1',
    } as RunListRow,
  ]);
  assert.equal(candidateRun?.id, 'run-live-1');
});

test('Command Center #plan multi-graph canvas and execution overlay project 0-slot monitored PRs with tier and #prs/run links', () => {
  const monitor = makeMonitor();
  const now = new Date().toISOString();
  const graph: WorkGraphProjection = {
    graph: {
      id: 'wg-1',
      version: 1,
      project: 'demo',
      title: 'AFK Stacked PR Plan',
      source: { kind: 'manual' },
      status: 'active',
      defaultFailurePolicy: 'isolate',
      scheduler: {},
      createdAt: now,
      updatedAt: now,
    },
    nodes: [
      {
        id: 'node-1',
        graphId: 'wg-1',
        kind: 'backlog',
        backlogItemId: 'bl-1',
        status: 'succeeded',
        latestRunId: 'run-pr-101',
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
        id: 'bl-1',
        project: 'demo',
        title: 'PR #101',
        status: 'done',
        priority: 1,
        flowType: 'dev',
        createdAt: now,
        updatedAt: now,
      } as never,
    ],
    monitors: [monitor],
  });
  const pill = overview.cards[0]?.nodePills[0];
  assert.ok(pill?.monitoredPr);
  assert.equal(pill.status, '0-slot Tier A');
  assert.equal(pill.monitoredPr.openIncidentCount, 1);
  assert.match(pill.monitoredPr.prsRouteHash, /^#prs\?/);
  assert.equal(pill.monitoredPr.repairRunRouteHash, '#runs?run=run-repair-1');

  const overlay = attachMonitoredPRsToOverlay(
    buildWorkGraphExecutionOverlay({
      graph,
      backlogItems: [
        {
          id: 'bl-1',
          project: 'demo',
          title: 'PR #101',
          status: 'done',
          priority: 1,
          flowType: 'dev',
          createdAt: now,
          updatedAt: now,
        } as never,
      ],
      queueItems: [],
      runs: [],
      slots: [],
    }),
    graph,
    [monitor],
  );
  const nodeView = overlay.byNodeId.get('node-1');
  const nodeMonitored = getOverlayNodeMonitoredPR(nodeView);
  assert.ok(nodeMonitored);
  assert.equal(nodeMonitored.activeTierShortLabel, 'A');
  assert.equal(nodeMonitored.openIncidentCount, 1);

  const planPrs = collectMonitoredPRsForPlan({ monitors: [monitor], graphs: [graph] });
  assert.equal(planPrs.length, 1);
  assert.equal(planPrs[0]?.workspaceFootprintLabel, '4.0 MB (Tier A)');
});
