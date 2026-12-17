import assert from 'node:assert/strict';
import test from 'node:test';

import {
  type BacklogItem,
  buildMultiGraphOverview,
  collectMonitoredPRsForPlan,
  evaluateRunLongTermHandoffEligibility,
  Methods,
  type PRMonitor,
  prMonitorZeroSlotSummary,
  type RunListRow,
  type SlotStatus,
  type WorkGraphProjection,
} from '@farmslot/protocol';
import {
  companionRouteFromViewRoute,
  resolveSharedViewLink,
} from '@farmslot/protocol/surfaces/view-links';

import { buildWorkGraphExecutionOverlay } from '../work-graph/work-graph-execution-overlay.js';
import {
  attachMonitoredPRsToOverlay,
  getOverlayNodeMonitoredPR,
} from '../work-graph/work-graph-overview.js';

import {
  dispatchMonitorCardMutation,
  eligibleActiveHandoffRunForMonitor,
  findHandoffCandidateRunForPR,
} from './pr-automation-cards.js';
import { buildPRAutomationUrl, parsePRAutomationUrl } from './pr-automation-url-state.js';

const NOW = '2026-12-17T10:00:00.000Z';
const WS_EXEC = {
  workspacePolicy: { kind: 'exact' as const, machine: 'macwork' },
  models: [{ runner: 'claude', model: 'opus', effort: null, mode: 'warm' as const }],
  repairTier: 'tier-a' as const,
};

function makeMonitor(overrides: Partial<PRMonitor> = {}): PRMonitor {
  return {
    id: 'mon-1',
    revision: 3,
    ownerId: 'operator-1',
    config: {
      pr: { host: 'github.com', repo: 'owner/repo', number: 101 },
      account: { host: 'github.com', login: 'operator' },
      project: 'demo',
      policy: { mode: 'automatic-repair', execution: WS_EXEC },
      pollIntervalMs: 300_000,
      watchedChecks: [],
      automaticAttemptLimit: 2,
      cooldownMs: 300_000,
    },
    lifecycle: 'active',
    createdAt: NOW,
    updatedAt: NOW,
    originatingRunIds: ['run-pr-101'],
    observation: {
      checkedAt: NOW,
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
        firstObservedAt: NOW,
        lastObservedAt: NOW,
        attemptCount: 0,
      },
    ],
    repairs: [
      {
        id: 'rep-1',
        mode: 'automatic',
        state: 'running',
        project: 'demo',
        execution: WS_EXEC,
        tier: 'tier-a',
        headSha: 'abc123def456',
        incidentIds: ['inc-1'],
        createdAt: NOW,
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
      createdAt: NOW,
      lastUsedAt: NOW,
    },
    ...overrides,
  };
}

const makeBacklog = (id: string, title: string, status: BacklogItem['status']): BacklogItem => ({
  id,
  project: 'demo',
  title,
  sourceKind: 'manual',
  sourceRef: `MANUAL-${id}`,
  flowType: 'dev',
  status,
  priority: 1,
  createdAt: NOW,
  updatedAt: NOW,
});

const makeRunRow = (overrides: Partial<RunListRow>): RunListRow => ({
  id: 'run-live-1',
  familyId: 'fam-1',
  lane: 'production',
  flowType: 'dev',
  mode: 'autonomous',
  project: 'demo',
  ticketOrPr: 'owner/repo#101',
  prNumber: 101,
  slotId: 'slot-1',
  branch: 'feat/pr-101',
  taskFile: null,
  status: 'ci-watching',
  steps: [],
  decisions: [],
  createdAt: NOW,
  updatedAt: NOW,
  metrics: { runner: 'claude', model: 'opus', nudgeCount: 0 },
  ...overrides,
});

const SLOT_1: SlotStatus = {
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
  health: { ssh: 'LOCAL', device: '-', devserver: 'OFF', cdp: 'OFF', fixtures: '-' },
} as SlotStatus;

test('Command Center #prs actions bind prune ownership, open repair form on workspace escalate, and restrict handoff to eligible runs', async () => {
  const activeMonitor = makeMonitor();
  const activeSummary = prMonitorZeroSlotSummary(activeMonitor);
  assert.equal(activeSummary.isZeroSlot, true);
  assert.equal(activeSummary.activeTier, 'tier-a');
  assert.equal(activeSummary.workspaceFootprintLabel, '4.0 MB (Tier A)');
  assert.equal(activeSummary.hasActiveRepair, true);
  assert.equal(activeSummary.canPrune, false);
  assert.equal(activeSummary.canEscalate, true);

  const idleMonitor = makeMonitor({
    repairs: [],
    repairWorkspace: { ...activeMonitor.repairWorkspace!, state: 'idle' },
  });
  const idleSummary = prMonitorZeroSlotSummary(idleMonitor);
  assert.equal(idleSummary.workspaceFootprintLabel, '4.0 MB (Tier A, idle)');
  assert.equal(idleSummary.hasActiveRepair, false);
  assert.equal(idleSummary.canPrune, true);
  assert.equal(evaluateRunLongTermHandoffEligibility({ status: 'monitoring' }).eligible, false);
  assert.equal(evaluateRunLongTermHandoffEligibility({ status: 'ci-watching' }).eligible, true);

  const zeroSummary = prMonitorZeroSlotSummary(
    makeMonitor({ repairWorkspace: undefined, repairs: [] }),
  );
  assert.equal(zeroSummary.workspaceFootprintLabel, '0 MB idle');
  assert.equal(zeroSummary.canPrune, false);

  const calls: Array<{ method: string; payload: unknown }> = [];
  let openRepairCount = 0;
  const mutate = async <T>(method: string, payload: unknown): Promise<T | undefined> => {
    calls.push({ method, payload });
    return undefined;
  };
  const baseCard = {
    slots: [SLOT_1],
    mutate,
    openEdit: () => {},
    openRepair: () => {
      openRepairCount += 1;
    },
  };

  await dispatchMonitorCardMutation({
    ...baseCard,
    action: 'prune-workspace',
    monitor: idleMonitor,
  });
  assert.deepEqual(calls[0], {
    method: Methods.PR_WATCH_PRUNE_WORKSPACE,
    payload: {
      id: idleMonitor.id,
      revision: idleMonitor.revision,
      machine: 'macwork',
      workspaceId: 'ws-1',
    },
  });

  // Escalate on workspace-only monitor opens repair form cleanly instead of pinning a synthetic slot/model.
  await dispatchMonitorCardMutation({ ...baseCard, action: 'escalate', monitor: idleMonitor });
  assert.equal(openRepairCount, 1);
  assert.equal(calls.length, 1);

  // Escalate on explicit slot-policy monitor dispatches PR_WATCH_ESCALATE directly.
  const slotPolicyMonitor = makeMonitor({
    config: {
      ...idleMonitor.config,
      policy: {
        mode: 'automatic-repair',
        execution: { slotPolicy: { kind: 'exact', slotId: 'slot-1' }, models: WS_EXEC.models },
      },
    },
  });
  await dispatchMonitorCardMutation({
    ...baseCard,
    action: 'escalate',
    monitor: slotPolicyMonitor,
  });
  assert.equal(calls[1]?.method, Methods.PR_WATCH_ESCALATE);

  // Handoff eligibility strictly refuses active worker/gate runs and unresolved decisions.
  assert.equal(
    eligibleActiveHandoffRunForMonitor(
      makeMonitor({ activeRuns: [{ id: 'run-worker', slotId: 'slot-1', status: 'monitoring' }] }),
    ),
    undefined,
  );
  assert.equal(
    eligibleActiveHandoffRunForMonitor(
      makeMonitor({ activeRuns: [{ id: 'run-ci', slotId: 'slot-1', status: 'ci-watching' }] }),
    )?.id,
    'run-ci',
  );
  assert.equal(
    findHandoffCandidateRunForPR(101, 'demo', [
      makeRunRow({ id: 'run-active', status: 'monitoring' }),
      makeRunRow({
        id: 'run-gated',
        status: 'ci-watching',
        decisions: [
          {
            id: 'dec-1',
            type: 'review_posting',
            title: 'Approve',
            description: 'Pending decision',
            createdAt: NOW,
            actions: [],
          },
        ],
      }),
    ]),
    undefined,
  );
  assert.equal(
    findHandoffCandidateRunForPR(101, 'demo', [makeRunRow({ id: 'run-live-1' })])?.id,
    'run-live-1',
  );
});

test('Command Center #plan gates 0-slot pills strictly on active zero-slot monitors and preserves monitorId shared links', () => {
  const activeMonitor = makeMonitor();
  const pausedMonitor = makeMonitor({
    id: 'mon-paused',
    lifecycle: 'paused',
    originatingRunIds: ['run-paused'],
    config: {
      ...activeMonitor.config,
      pr: { host: 'github.com', repo: 'owner/repo', number: 102 },
    },
  });
  const heavyMonitor = makeMonitor({
    id: 'mon-heavy',
    lifecycle: 'active',
    originatingRunIds: ['run-heavy'],
    activeRuns: [{ id: 'run-heavy', slotId: 'slot-2', status: 'monitoring' }],
    config: {
      ...activeMonitor.config,
      pr: { host: 'github.com', repo: 'owner/repo', number: 103 },
    },
  });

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
      createdAt: NOW,
      updatedAt: NOW,
    },
    nodes: [
      {
        id: 'node-active',
        graphId: 'wg-1',
        kind: 'backlog',
        backlogItemId: 'bl-1',
        status: 'succeeded',
        latestRunId: 'run-pr-101',
        waitingOn: [],
        updatedAt: NOW,
      },
      {
        id: 'node-paused',
        graphId: 'wg-1',
        kind: 'backlog',
        backlogItemId: 'bl-2',
        status: 'waiting',
        latestRunId: 'run-paused',
        waitingOn: [],
        updatedAt: NOW,
      },
      {
        id: 'node-heavy',
        graphId: 'wg-1',
        kind: 'backlog',
        backlogItemId: 'bl-3',
        status: 'running',
        latestRunId: 'run-heavy',
        waitingOn: [],
        updatedAt: NOW,
      },
    ],
    edges: [],
    gates: [],
    ledger: [],
  };
  const backlogItems = [
    makeBacklog('bl-1', 'PR #101', 'done'),
    makeBacklog('bl-2', 'PR #102', 'ready'),
    makeBacklog('bl-3', 'PR #103', 'running'),
  ];

  const overview = buildMultiGraphOverview({
    graphs: [graph],
    backlogItems,
    monitors: [activeMonitor, pausedMonitor, heavyMonitor],
  });
  const pills = overview.cards[0]?.nodePills ?? [];
  assert.equal(pills.find((p) => p.id === 'node-active')?.status, '0-slot Tier A');
  assert.equal(pills.find((p) => p.id === 'node-paused')?.status, 'waiting');
  assert.equal(pills.find((p) => p.id === 'node-heavy')?.status, 'running');

  const overlay = attachMonitoredPRsToOverlay(
    buildWorkGraphExecutionOverlay({ graph, backlogItems, queueItems: [], runs: [], slots: [] }),
    graph,
    [activeMonitor],
  );
  const nodeMonitored = getOverlayNodeMonitoredPR(overlay.byNodeId.get('node-active'));
  assert.equal(nodeMonitored?.activeTierShortLabel, 'A');
  assert.equal(nodeMonitored?.prKey, 'github.com/owner/repo#101');

  const planPrs = collectMonitoredPRsForPlan({ monitors: [activeMonitor], graphs: [graph] });
  assert.equal(planPrs.length, 1);
  assert.equal(planPrs[0]?.workspaceFootprintLabel, '4.0 MB (Tier A)');

  const shared = resolveSharedViewLink(
    { companion: { pathname: '/pr-automation', params: { monitorId: 'mon-42' } } },
    'https://cc.example.test',
  );
  assert.equal(shared.status, 'available');
  if (shared.status === 'available') {
    assert.match(shared.route, /prSection=automation/);
    assert.match(shared.route, /monitorId=mon-42/);
    assert.equal(companionRouteFromViewRoute(shared.route), '/pr-automation?monitorId=mon-42');
    const parsedCC = parsePRAutomationUrl(shared.route);
    assert.equal(parsedCC?.monitorId, 'mon-42');
    const rebuilt = buildPRAutomationUrl(parsedCC!, shared.route);
    assert.match(rebuilt ?? '', /monitorId=mon-42/);
  }
});
