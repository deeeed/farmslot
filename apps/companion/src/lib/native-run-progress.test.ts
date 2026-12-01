import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  RunListRow,
  TaskProgressResult,
  TaskProgressStructured,
  TaskStepSubtaskProgress,
} from '@farmslot/protocol';

import {
  buildCompanionNativeRunProgress,
  companionRunProgressTarget,
  runStepStatusMark,
  selectMatchingCompanionTaskProgress,
} from './native-run-progress';

function sampleRun(overrides: Partial<RunListRow> = {}): RunListRow {
  return {
    id: 'run-99',
    familyId: 'fam-99',
    lane: 'production',
    flowType: 'fix-bug',
    status: 'monitoring',
    project: 'farmslot',
    ticketOrPr: 'PR #777',
    slotId: 'slot-2',
    taskFile: 'TASK.md',
    branch: 'feat/native-run-checklist-strip',
    steps: [
      { name: 'find-slot', status: 'done' },
      { name: 'write-task', status: 'done' },
      { name: 'prepare', status: 'done' },
      { name: 'monitor', status: 'running', detail: 'Running worker' },
      { name: 'review', status: 'pending' },
      { name: 'complete', status: 'pending' },
      { name: 'human-gate', status: 'pending' },
      { name: 'ci-watch', status: 'pending' },
      { name: 'done', status: 'pending' },
    ],
    decisions: [],
    metrics: { nudgeCount: 0, runner: 'codex', model: 'gpt-5' },
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:10:00Z',
    ...overrides,
  };
}

function sampleProgress(
  completed = 6,
  total = 8,
  subtask?: TaskStepSubtaskProgress,
  timing?: TaskProgressStructured['timing'],
): TaskProgressStructured {
  const steps = Array.from({ length: total }, (_, idx) => ({
    index: idx + 1,
    name: `Check ${idx + 1}`,
    status:
      idx < completed
        ? ('done' as const)
        : idx === completed
          ? ('running' as const)
          : ('pending' as const),
    ...(idx === completed && subtask ? { subtask } : {}),
  }));
  return {
    schema: {
      flowType: 'fix-bug',
      title: 'Checklist',
      totalSteps: total,
      phases: [{ name: 'Build', steps }],
    },
    phases: [
      {
        name: 'Build',
        steps,
        completedSteps: completed,
        totalSteps: total,
      },
    ],
    completedSteps: completed,
    totalSteps: total,
    ...(timing ? { timing } : {}),
    currentPhase: 'Build',
    currentStep: steps[completed]?.name ?? null,
  };
}

test('companionRunProgressTarget derives canonical task.progress params and attempt-scoped key', () => {
  assert.equal(companionRunProgressTarget(undefined), undefined);
  assert.deepEqual(companionRunProgressTarget(sampleRun())?.params, {
    slotId: 'slot-2',
    runId: 'run-99',
  });
  assert.equal(
    companionRunProgressTarget(sampleRun({ status: 'done', taskFile: undefined })),
    undefined,
  );
  assert.deepEqual(
    companionRunProgressTarget(sampleRun({ status: 'done', taskFile: 'TASK.md', slotId: 'slot-2' }))
      ?.params,
    { slotId: 'slot-2', runId: 'run-99' },
  );

  // Moving from review to review-fix changes the target key even on the same slot and runId.
  const reviewRun = sampleRun({
    status: 'reviewing',
    activeTaskFile: 'REVIEW.md',
    steps: [
      { name: 'monitor', status: 'done' },
      { name: 'review', status: 'running', startedAt: '2026-12-01T00:05:00Z' },
    ],
    agentContexts: [
      {
        id: 'rev-1',
        runId: 'run-99',
        role: 'review',
        label: 'Reviewer',
        status: 'working',
        slotId: 'slot-2',
        startedAt: '2026-12-01T00:05:00Z',
        attemptStartedAt: '2026-12-01T00:05:00Z',
      },
    ],
  });
  const reviewFixRun = sampleRun({
    status: 'fixing',
    activeTaskFile: 'REVIEW-FIX.md',
    steps: [
      { name: 'monitor', status: 'done' },
      { name: 'review', status: 'running', startedAt: '2026-12-01T00:05:00Z' },
    ],
    agentContexts: [
      {
        id: 'fix-1',
        runId: 'run-99',
        role: 'review-fix',
        label: 'Worker fix',
        status: 'working',
        slotId: 'slot-2',
        startedAt: '2026-12-01T00:10:00Z',
        attemptStartedAt: '2026-12-01T00:10:00Z',
      },
    ],
  });
  const reviewTarget = companionRunProgressTarget(reviewRun);
  const fixTarget = companionRunProgressTarget(reviewFixRun);
  assert.ok(reviewTarget && fixTarget);
  assert.deepEqual(reviewTarget.params, fixTarget.params);
  assert.notEqual(reviewTarget.key, fixTarget.key);
});

test('selectMatchingCompanionTaskProgress rejects stale checklist from a previous role or attempt', () => {
  const reviewFixRun = sampleRun({
    status: 'fixing',
    activeTaskFile: 'REVIEW-FIX.md',
    steps: [
      { name: 'monitor', status: 'done' },
      { name: 'review', status: 'running', startedAt: '2026-12-01T00:05:00Z' },
    ],
    agentContexts: [
      {
        id: 'fix-2',
        runId: 'run-99',
        role: 'review-fix',
        label: 'Worker fix',
        status: 'working',
        slotId: 'slot-2',
        startedAt: '2026-12-01T00:10:00Z',
        attemptStartedAt: '2026-12-01T00:10:00Z',
      },
    ],
  });

  const staleReview: TaskProgressResult = {
    slotId: 'slot-2',
    role: 'review',
    contextId: 'rev-1',
    markdown: '',
    structured: sampleProgress(8, 8, undefined, {
      schemaVersion: 1,
      events: [],
      startedAt: '2026-12-01T00:05:00Z',
    }),
  };
  assert.equal(selectMatchingCompanionTaskProgress(reviewFixRun, staleReview), null);

  const staleTiming: TaskProgressResult = {
    slotId: 'slot-2',
    role: 'review-fix',
    contextId: 'fix-2',
    markdown: '',
    structured: sampleProgress(8, 8, undefined, {
      schemaVersion: 1,
      events: [],
      startedAt: '2026-12-01T00:06:00Z',
      finishedAt: '2026-12-01T00:09:30Z',
    }),
  };
  assert.equal(selectMatchingCompanionTaskProgress(reviewFixRun, staleTiming), null);

  const freshFix: TaskProgressResult = {
    slotId: 'slot-2',
    role: 'review-fix',
    contextId: 'fix-2',
    markdown: '',
    structured: sampleProgress(3, 6, undefined, {
      schemaVersion: 1,
      events: [],
      startedAt: '2026-12-01T00:10:05Z',
    }),
  };
  assert.equal(selectMatchingCompanionTaskProgress(reviewFixRun, freshFix)?.completedSteps, 3);
});

test('buildCompanionNativeRunProgress projects active step, checklist counts, percent, and subtask labels', () => {
  assert.equal(buildCompanionNativeRunProgress(undefined, undefined), null);

  const childProgress = sampleProgress(1, 3);
  const subtask: TaskStepSubtaskProgress = {
    id: 'verify-ui',
    status: 'running',
    lastEventAt: null,
    source: { kind: 'inline', sha256: 'a', renderedSha256: 'b' },
    progress: childProgress,
  };
  const model = buildCompanionNativeRunProgress(sampleRun(), sampleProgress(6, 8, subtask));
  assert.ok(model);
  assert.equal(model.runId, 'run-99');
  assert.equal(model.title, 'PR #777');
  assert.equal(model.status, 'monitoring');
  assert.equal(model.statusLabel, 'Monitoring');
  assert.equal(model.activeStepLabel, 'Step 4/9: monitor');
  assert.equal(model.stepProgressLabel, '3/9 steps');
  assert.equal(model.checklistLabel, '6/8 checks · 75%');
  assert.equal(model.checklistPercent, 75);
  assert.equal(model.checklistCurrentItem, 'Check 7');
  assert.equal(model.steps.length, 9);
  assert.equal(model.steps[3]?.active, true);
  assert.equal(model.items.length, 8);
  assert.equal(model.items[6]?.active, true);
  assert.equal(model.items[6]?.subtaskLabel, '1/3 Check 2');
});

test('buildCompanionNativeRunProgress does not highlight paused, needs-decision, or idle human-gate steps as active', () => {
  const pausedRun = sampleRun({
    status: 'paused',
    steps: [
      { name: 'find-slot', status: 'done' },
      { name: 'write-task', status: 'done' },
      { name: 'prepare', status: 'done' },
      { name: 'monitor', status: 'running' },
      { name: 'review', status: 'pending' },
    ],
  });
  const paused = buildCompanionNativeRunProgress(pausedRun, sampleProgress(3, 8));
  assert.ok(paused);
  assert.equal(paused.activeStepLabel, 'Paused · 3/5 steps');
  assert.equal(
    paused.steps.some((step) => step.active || step.status === 'running'),
    false,
    'paused run must not mark a retained running monitor step as active',
  );

  const waitingRun = sampleRun({
    status: 'needs-decision',
    steps: [
      { name: 'prepare', status: 'done' },
      { name: 'monitor', status: 'running' },
    ],
  });
  const waiting = buildCompanionNativeRunProgress(waitingRun, null);
  assert.ok(waiting);
  assert.equal(waiting.steps[1]?.active, false);
  assert.equal(waiting.steps[1]?.status, 'blocked');
});

test('buildCompanionNativeRunProgress handles failed and completed runs cleanly without checklist data', () => {
  const failedRun = sampleRun({
    status: 'failed',
    ticketOrPr: '',
    steps: [
      { name: 'find-slot', status: 'done' },
      { name: 'monitor', status: 'failed' },
      { name: 'done', status: 'pending' },
    ],
  });
  const failed = buildCompanionNativeRunProgress(failedRun, null);
  assert.ok(failed);
  assert.equal(failed.title, 'run-99');
  assert.equal(failed.statusLabel, 'Failed');
  assert.equal(failed.activeStepLabel, 'Step 2/3: monitor (failed)');
  assert.equal(failed.checklistLabel, null);
  assert.equal(failed.checklistPercent, null);
  assert.deepEqual(failed.items, []);

  assert.equal(runStepStatusMark('done'), '✓');
  assert.equal(runStepStatusMark('running'), '●');
  assert.equal(runStepStatusMark('failed'), '✕');
  assert.equal(runStepStatusMark('blocked'), '!');
  assert.equal(runStepStatusMark('skipped'), '–');
  assert.equal(runStepStatusMark('pending'), '○');
});
