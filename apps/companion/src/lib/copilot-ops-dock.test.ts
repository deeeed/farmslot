import assert from 'node:assert/strict';
import test from 'node:test';

import type { PendingDecision, RunListRow } from '@farmslot/protocol';

import {
  buildCompanionCopilotOpsDock,
  buildOpsDockAskPrompt,
  clearCompanionCopilotDraft,
  MAX_COMPANION_OPS_DOCK_RUNS,
  queueCompanionCopilotDraft,
  takeCompanionCopilotDraft,
  takeCompanionCopilotDraftEntry,
} from './copilot-ops-dock';

function makeRun(overrides: Partial<RunListRow> & { id: string }): RunListRow {
  return {
    familyId: overrides.familyId ?? `fam-${overrides.id}`,
    lane: 'production',
    flowType: 'fix-bug',
    status: overrides.status ?? 'monitoring',
    project: overrides.project ?? 'farmslot-farm',
    ticketOrPr: overrides.ticketOrPr ?? 'FS-101',
    slotId: overrides.slotId ?? 'macpro-1',
    branch: 'feat/ops',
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
    description: overrides.description ?? 'Pending operator decision.',
    context: overrides.context ?? {},
    actions: overrides.actions ?? [{ id: 'approve', label: 'Approve', style: 'primary' }],
    createdAt: overrides.createdAt ?? '2026-12-01T01:00:00Z',
    ...overrides,
  };
}

test('buildCompanionCopilotOpsDock returns clean empty summary only when archived/terminal and keeps unarchived failed runs visible', () => {
  const archivedOnly = buildCompanionCopilotOpsDock({
    runs: [
      makeRun({ id: 'done-1', status: 'done' }),
      makeRun({ id: 'cancelled-1', status: 'cancelled' }),
      makeRun({ id: 'failed-archived', status: 'failed', archivedAt: '2026-12-01T02:00:00Z' }),
    ],
    decisions: [],
  });
  assert.equal(archivedOnly.isEmpty, true);
  assert.equal(archivedOnly.hasAttention, false);
  assert.equal(archivedOnly.summaryLabel, 'All clear');
  assert.equal(archivedOnly.pendingDecisions.length, 0);
  assert.equal(archivedOnly.activeRuns.length, 0);
  assert.equal(archivedOnly.totalActiveRuns, 0);

  // Unarchived failed runs stay visible via isActiveListRun and set attention.
  const withFailed = buildCompanionCopilotOpsDock({
    runs: [
      makeRun({
        id: 'failed-live',
        status: 'failed',
        ticketOrPr: 'FS-501',
        steps: [{ name: 'verify', status: 'failed' }],
      }),
    ],
    decisions: [],
  });
  assert.equal(withFailed.isEmpty, false);
  assert.equal(withFailed.hasAttention, true);
  assert.equal(withFailed.summaryLabel, '1 active');
  assert.equal(withFailed.activeRuns[0]?.id, 'failed-live');
  assert.equal(withFailed.activeRuns[0]?.needsAttention, true);
  assert.equal(withFailed.activeRuns[0]?.activeStep, 'verify');
});

test('buildCompanionCopilotOpsDock filters evidence-only decisions, prioritizes attention runs including failed, and caps runs at 5', () => {
  const resultDecision = makeDecision({
    id: 'dec-result',
    type: 'engine_result_decision',
    title: 'Inspect result decision',
    createdAt: '2026-12-01T03:00:00Z',
    runMeta: { runId: 'run-r1', flowType: 'fix-bug', ticketOrPr: 'org/repo#12' },
    payload: {
      kind: 'result-decision',
      reason: 'Awaiting operator decision',
      stoppedAt: 'review',
      findingsDigest: 'sha256:findings',
      outputReviewDecisionId: 'dec-evidence',
      delivered: { reportPath: 'report.md', manifestDigest: 'sha256:abc123' },
      actions: [],
    },
  });
  const evidenceOnly = makeDecision({
    id: 'dec-evidence',
    type: 'review_posting',
    createdAt: '2026-12-01T04:00:00Z',
  });
  const resolved = {
    ...makeDecision({ id: 'dec-resolved', createdAt: '2026-12-01T05:00:00Z' }),
    resolvedAt: '2026-12-01T05:05:00Z',
  };

  const runs: RunListRow[] = [
    makeRun({
      id: 'run-work-1',
      status: 'monitoring',
      updatedAt: '2026-12-01T05:00:00Z',
      steps: [{ name: 'worker-run', status: 'running' }],
    }),
    makeRun({ id: 'run-work-2', status: 'reviewing', updatedAt: '2026-12-01T04:00:00Z' }),
    makeRun({
      id: 'run-failed',
      status: 'failed',
      updatedAt: '2026-12-01T00:45:00Z',
      steps: [{ name: 'tests', status: 'failed' }],
    }),
    makeRun({
      id: 'run-blocked',
      status: 'blocked',
      updatedAt: '2026-12-01T01:00:00Z',
      steps: [{ name: 'prepare', status: 'failed' }],
    }),
    makeRun({ id: 'run-needs-dec', status: 'needs-decision', updatedAt: '2026-12-01T02:00:00Z' }),
    makeRun({ id: 'run-gate', status: 'human-gating', updatedAt: '2026-12-01T03:00:00Z' }),
    makeRun({ id: 'run-extra', status: 'dispatching', updatedAt: '2026-12-01T00:30:00Z' }),
  ];

  const dock = buildCompanionCopilotOpsDock({
    runs,
    decisions: [evidenceOnly, resultDecision, resolved],
  });

  assert.equal(dock.isEmpty, false);
  assert.equal(dock.hasAttention, true);
  assert.equal(dock.summaryLabel, '1 decision · 7 active');
  assert.deepEqual(
    dock.pendingDecisions.map((d) => d.id),
    ['dec-result'],
  );
  assert.equal(dock.pendingDecisions[0]?.isResultDecision, true);
  assert.equal(dock.pendingDecisions[0]?.decisionKind, 'result-decision');
  assert.equal(dock.activeRuns.length, MAX_COMPANION_OPS_DOCK_RUNS);
  assert.equal(dock.totalActiveRuns, 7);
  assert.equal(dock.overflowRunCount, 2);
  assert.deepEqual(
    dock.activeRuns.map((r) => r.id),
    ['run-needs-dec', 'run-gate', 'run-blocked', 'run-failed', 'run-work-1'],
  );
  assert.equal(dock.activeRuns[2]?.activeStep, 'prepare');
  assert.equal(dock.activeRuns[3]?.needsAttention, true);
  assert.equal(dock.activeRuns[3]?.activeStep, 'tests');
  assert.equal(dock.activeRuns[4]?.activeStep, 'worker-run');
});

test('buildOpsDockAskPrompt builds targeted diagnostic prompts for decisions and runs', () => {
  const decisionPrompt = buildOpsDockAskPrompt({
    kind: 'decision',
    decision: {
      id: 'dec-42',
      runId: 'run-99',
      typeLabel: 'Plan confirmation',
      title: 'Approve migration plan',
      ticketOrPr: 'FS-42',
      slotId: 'macpro-2',
    },
  });
  assert.match(decisionPrompt, /Approve migration plan/);
  assert.match(decisionPrompt, /Plan confirmation/);
  assert.match(decisionPrompt, /FS-42/);
  assert.match(decisionPrompt, /run-99/);
  assert.match(decisionPrompt, /dec-42/);

  const runPrompt = buildOpsDockAskPrompt({
    kind: 'run',
    run: {
      id: 'run-777',
      project: 'farmslot-farm',
      ticketOrPr: 'PR #88',
      status: 'blocked',
      slotId: 'mini-1',
      activeStep: 'prepare',
    },
  });
  assert.match(runPrompt, /run-777/);
  assert.match(runPrompt, /farmslot-farm/);
  assert.match(runPrompt, /PR #88/);
  assert.match(runPrompt, /blocked/);
  assert.match(runPrompt, /step: prepare/);
});

test('in-memory one-shot Ask draft handoff delivers once within the same authority scope and never leaks across scopes', () => {
  clearCompanionCopilotDraft();
  queueCompanionCopilotDraft('  Diagnose run-777  ', 'epoch-1');
  assert.equal(takeCompanionCopilotDraft('epoch-1'), 'Diagnose run-777');
  assert.equal(takeCompanionCopilotDraft('epoch-1'), undefined);

  queueCompanionCopilotDraft('Private draft', 'epoch-1');
  assert.equal(takeCompanionCopilotDraft('epoch-2'), undefined);
  assert.equal(takeCompanionCopilotDraft('epoch-1'), undefined);

  queueCompanionCopilotDraft('  Keep user text  ', 'epoch-3', { preserveExisting: true });
  assert.deepEqual(takeCompanionCopilotDraftEntry('epoch-3'), {
    text: 'Keep user text',
    preserveExisting: true,
  });
  assert.equal(takeCompanionCopilotDraftEntry('epoch-3'), undefined);
});
