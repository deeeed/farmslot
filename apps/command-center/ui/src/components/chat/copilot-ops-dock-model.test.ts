import assert from 'node:assert/strict';
import test from 'node:test';

import type { PendingDecision, RunListRow } from '@farmslot/protocol';

import {
  buildCopilotOpsDockState,
  copilotOpsDecisionsQuery,
  copilotOpsFleetQuery,
  copilotOpsRunsQuery,
  MAX_COPILOT_OPS_DOCK_RUNS,
} from './copilot-ops-dock-model.js';

function makeRun(overrides: Partial<RunListRow> & { id: string }): RunListRow {
  return {
    familyId: overrides.familyId ?? `fam-${overrides.id}`,
    lane: 'production',
    flowType: 'fix-bug',
    status: overrides.status ?? 'monitoring',
    project: overrides.project ?? 'farmslot-farm',
    ticketOrPr: overrides.ticketOrPr ?? 'FS-100',
    slotId: overrides.slotId ?? 'macpro-1',
    branch: 'feat/test',
    taskFile: null,
    steps: overrides.steps ?? [],
    decisions: [],
    metrics: { runner: 'codex', model: 'gpt-6-astra', nudgeCount: 0 },
    createdAt: overrides.createdAt ?? '2026-12-01T00:00:00Z',
    updatedAt: overrides.updatedAt ?? '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

function makeDecision(overrides: Partial<PendingDecision> & { id: string }): PendingDecision {
  return {
    type: overrides.type ?? 'plan_confirmation',
    slotId: overrides.slotId ?? 'macpro-1',
    title: overrides.title ?? `Decision ${overrides.id}`,
    description: overrides.description ?? 'Review and confirm.',
    context: overrides.context ?? {},
    actions: overrides.actions ?? [
      { id: 'approve', label: 'Approve', style: 'primary' },
      { id: 'reject', label: 'Reject', style: 'danger' },
    ],
    createdAt: overrides.createdAt ?? '2026-12-01T01:00:00Z',
    ...overrides,
  };
}

test('ops dock queries are only active when enabled and match shared cache identities', () => {
  assert.equal(copilotOpsRunsQuery(false), undefined);
  assert.equal(copilotOpsDecisionsQuery(false), undefined);
  assert.equal(copilotOpsFleetQuery(false), undefined);

  const runsQuery = copilotOpsRunsQuery(true);
  assert.equal(runsQuery?.method, 'run.list');
  assert.deepEqual(runsQuery?.params, { active: true });

  const decisionsQuery = copilotOpsDecisionsQuery(true);
  assert.equal(decisionsQuery?.method, 'decision.list');
  assert.deepEqual(decisionsQuery?.rereadIntervalMs, { decisions: 30_000 });

  const fleetQuery = copilotOpsFleetQuery(true);
  assert.equal(fleetQuery?.method, 'fleet.status');
});

test('buildCopilotOpsDockState returns null outside farm workspace access', () => {
  assert.equal(
    buildCopilotOpsDockState({ runs: [], decisions: [], workspaceAccess: 'native' }),
    null,
  );
  assert.equal(
    buildCopilotOpsDockState({ runs: [], decisions: [], workspaceAccess: 'none' }),
    null,
  );
});

test('loading and error read states never falsely report All clear', () => {
  const loading = buildCopilotOpsDockState({
    runs: [],
    decisions: [],
    workspaceAccess: 'farm',
    runsStatus: 'loading',
    runsHasData: false,
    decisionsStatus: 'loading',
    decisionsHasData: false,
  });
  assert.ok(loading);
  assert.equal(loading.readState, 'loading');
  assert.equal(loading.summaryLabel, 'Checking…');

  const partialLoading = buildCopilotOpsDockState({
    runs: [],
    decisions: [],
    workspaceAccess: 'farm',
    runsStatus: 'ready',
    runsHasData: true,
    decisionsStatus: 'loading',
    decisionsHasData: false,
  });
  assert.ok(partialLoading);
  assert.equal(partialLoading.readState, 'loading');
  assert.equal(partialLoading.summaryLabel, 'Checking…');

  const errored = buildCopilotOpsDockState({
    runs: [],
    decisions: [],
    workspaceAccess: 'farm',
    runsStatus: 'error',
    runsHasData: false,
    runsError: true,
    decisionsStatus: 'ready',
    decisionsHasData: true,
  });
  assert.ok(errored);
  assert.equal(errored.readState, 'error');
  assert.equal(errored.summaryLabel, 'Status unavailable');
});

test('empty farm state reserves All clear for two successful reads and keeps unarchived failed runs visible', () => {
  const archivedOnly = buildCopilotOpsDockState({
    runs: [
      makeRun({ id: 'run-done', status: 'done' }),
      makeRun({ id: 'run-cancelled', status: 'cancelled' }),
      makeRun({
        id: 'run-failed-archived',
        status: 'failed',
        archivedAt: '2026-12-01T02:00:00Z',
      }),
    ],
    decisions: [],
    workspaceAccess: 'farm',
    runsStatus: 'ready',
    runsHasData: true,
    decisionsStatus: 'ready',
    decisionsHasData: true,
  });
  assert.ok(archivedOnly);
  assert.equal(archivedOnly.readState, 'ready');
  assert.equal(archivedOnly.isEmpty, true);
  assert.equal(archivedOnly.hasAttention, false);
  assert.equal(archivedOnly.summaryLabel, 'All clear · 0 active runs');

  // Unarchived failed run stays visible via isActiveListRun and triggers attention.
  const withFailed = buildCopilotOpsDockState({
    runs: [
      makeRun({
        id: 'run-failed-live',
        status: 'failed',
        ticketOrPr: 'FS-500',
        steps: [{ name: 'worker-run', status: 'failed' }],
      }),
    ],
    decisions: [],
    workspaceAccess: 'farm',
    runsStatus: 'ready',
    runsHasData: true,
    decisionsStatus: 'ready',
    decisionsHasData: true,
  });
  assert.ok(withFailed);
  assert.equal(withFailed.isEmpty, false);
  assert.equal(withFailed.hasAttention, true);
  assert.equal(withFailed.summaryLabel, '1 active run');
  assert.equal(withFailed.activeRuns[0]?.id, 'run-failed-live');
  assert.equal(withFailed.activeRuns[0]?.needsAttention, true);
  assert.equal(withFailed.activeRuns[0]?.activeStep, 'worker-run');
});

test('decisions exclude evidence-only and resolved items, sort newest first, and restrict quick actions safely', () => {
  const resultDecision = makeDecision({
    id: 'dec-result',
    type: 'engine_result_decision',
    title: 'Result ready for decision',
    createdAt: '2026-12-01T03:00:00Z',
    runMeta: {
      runId: 'run-12345678',
      flowType: 'fix-bug',
      ticketOrPr: 'org/repo#42',
    },
    actions: [
      { id: 'accept-result', label: 'Accept', style: 'primary' },
      { id: 'close-result', label: 'Close', style: 'danger' },
    ],
    payload: {
      kind: 'result-decision',
      reason: 'Ready to inspect delivered output',
      stoppedAt: 'review',
      findingsDigest: 'sha256:findings',
      outputReviewDecisionId: 'dec-evidence-only',
      delivered: { reportPath: 'report.md', manifestDigest: 'sha256:abc123' },
      actions: [],
    },
  });
  const evidenceOnly = makeDecision({
    id: 'dec-evidence-only',
    type: 'review_posting',
    title: 'Evidence review held by result decision',
    createdAt: '2026-12-01T04:00:00Z',
  });
  const simpleDecision = makeDecision({
    id: 'dec-simple',
    type: 'plan_confirmation',
    title: 'Approve execution plan',
    createdAt: '2026-12-01T02:00:00Z',
    actions: [
      { id: 'approve', label: 'Approve', style: 'primary' },
      { id: 'continue', label: 'Continue', style: 'secondary' },
      { id: 'custom-unsafe', label: 'Force deploy', style: 'danger' },
    ],
  });
  const improvementDecision = makeDecision({
    id: 'dec-improve',
    type: 'improvement',
    title: 'Apply template improvement',
    createdAt: '2026-12-01T01:00:00Z',
    actions: [{ id: 'approve', label: 'Approve', style: 'primary' }],
  });
  const resolvedDecision = {
    ...makeDecision({ id: 'dec-resolved', createdAt: '2026-12-01T05:00:00Z' }),
    resolvedAt: '2026-12-01T05:01:00Z',
  };

  const state = buildCopilotOpsDockState({
    runs: [],
    decisions: [
      improvementDecision,
      simpleDecision,
      evidenceOnly,
      resultDecision,
      resolvedDecision,
    ],
    workspaceAccess: 'farm',
  });

  assert.ok(state);
  assert.equal(state.hasAttention, true);
  assert.equal(state.summaryLabel, '3 decisions · 0 active runs');
  assert.deepEqual(
    state.pendingDecisions.map((d) => d.id),
    ['dec-result', 'dec-simple', 'dec-improve'],
  );

  // Complex engine_result_decision has zero direct quick actions; must inspect in workspace.
  const first = state.pendingDecisions[0]!;
  assert.deepEqual(first.quickActions, []);
  assert.equal(first.inspectHref, '#decisions?gate=dec-result');
  assert.equal(first.runId, 'run-12345678');
  assert.equal(first.ticketOrPr, 'org/repo#42');
  assert.match(first.askPrompt, /dec-result/);
  assert.match(first.askPrompt, /org\/repo#42/);

  // Simple decision exposes only allowlisted quick actions.
  const second = state.pendingDecisions[1]!;
  assert.deepEqual(
    second.quickActions.map((a) => a.id),
    ['approve', 'continue'],
  );
  assert.equal(second.inspectHref, '#decisions?gate=dec-simple');

  // Improvement decision must not expose direct quick actions.
  assert.deepEqual(state.pendingDecisions[2]!.quickActions, []);
});

test('global project and machine filters keep dock entries aligned with #decisions and #sessions?kind=run', () => {
  const slotProjectMap = new Map([
    ['macpro-1', 'alpha'],
    ['mini-1', 'beta'],
  ]);
  const state = buildCopilotOpsDockState({
    runs: [
      makeRun({ id: 'run-alpha', project: 'alpha', slotId: 'macpro-1' }),
      makeRun({ id: 'run-beta', project: 'beta', slotId: 'mini-1' }),
    ],
    decisions: [
      makeDecision({ id: 'dec-alpha', slotId: 'macpro-1' }),
      makeDecision({ id: 'dec-beta', slotId: 'mini-1' }),
    ],
    workspaceAccess: 'farm',
    filters: { projects: ['alpha'], machines: [] },
    slotProjectMap,
  });

  assert.ok(state);
  assert.deepEqual(
    state.pendingDecisions.map((d) => d.id),
    ['dec-alpha'],
  );
  assert.deepEqual(
    state.activeRuns.map((r) => r.id),
    ['run-alpha'],
  );
  assert.equal(state.filteredOutDecisionCount, 1);
  assert.equal(state.filteredOutRunCount, 1);

  const emptyInFilter = buildCopilotOpsDockState({
    runs: [makeRun({ id: 'run-beta', project: 'beta', slotId: 'mini-1' })],
    decisions: [makeDecision({ id: 'dec-beta', slotId: 'mini-1' })],
    workspaceAccess: 'farm',
    filters: { projects: ['alpha'], machines: [] },
    slotProjectMap,
  });
  assert.ok(emptyInFilter);
  assert.equal(emptyInFilter.isEmpty, true);
  assert.equal(emptyInFilter.summaryLabel, 'All clear in filter · 2 hidden');
});

test('active runs prioritize attention statuses including unarchived failed runs, cap at 5 with overflow, and capture active steps', () => {
  const runs: RunListRow[] = [
    makeRun({
      id: 'run-working-old',
      status: 'monitoring',
      updatedAt: '2026-12-01T01:00:00Z',
      steps: [{ name: 'worker-run', status: 'running' }],
    }),
    makeRun({
      id: 'run-working-new',
      status: 'reviewing',
      updatedAt: '2026-12-01T06:00:00Z',
      steps: [{ name: 'review-code', status: 'running' }],
    }),
    makeRun({
      id: 'run-failed',
      status: 'failed',
      updatedAt: '2026-12-01T00:45:00Z',
      steps: [{ name: 'verify', status: 'failed' }],
    }),
    makeRun({
      id: 'run-blocked',
      status: 'blocked',
      updatedAt: '2026-12-01T02:00:00Z',
      steps: [{ name: 'prepare', status: 'failed' }],
    }),
    makeRun({
      id: 'run-needs-decision',
      status: 'needs-decision',
      ticketOrPr: 'PR #99',
      updatedAt: '2026-12-01T03:00:00Z',
    }),
    makeRun({
      id: 'run-human-gating',
      status: 'human-gating',
      updatedAt: '2026-12-01T04:00:00Z',
    }),
    makeRun({
      id: 'run-extra-7',
      status: 'dispatching',
      updatedAt: '2026-12-01T00:30:00Z',
    }),
  ];

  const state = buildCopilotOpsDockState({
    runs,
    decisions: [makeDecision({ id: 'dec-1' })],
    workspaceAccess: 'farm',
  });

  assert.ok(state);
  assert.equal(state.activeRuns.length, MAX_COPILOT_OPS_DOCK_RUNS);
  assert.equal(state.totalActiveRuns, 7);
  assert.equal(state.overflowRunCount, 2);
  assert.equal(state.summaryLabel, '1 decision · 7 active runs');
  assert.deepEqual(
    state.activeRuns.map((r) => r.id),
    ['run-needs-decision', 'run-human-gating', 'run-blocked', 'run-failed', 'run-working-new'],
  );
  assert.equal(state.activeRuns[0]!.needsAttention, true);
  assert.equal(state.activeRuns[0]!.runHref, '#sessions?kind=run&run=run-needs-decision');
  assert.match(state.activeRuns[0]!.askPrompt, /run-needs-decision/);
  assert.equal(state.activeRuns[2]!.activeStep, 'prepare');
  assert.equal(state.activeRuns[3]!.needsAttention, true);
  assert.equal(state.activeRuns[3]!.activeStep, 'verify');
  assert.equal(state.activeRuns[4]!.needsAttention, false);
});
