import assert from 'node:assert/strict';
import test from 'node:test';

import {
  type FamilyObservabilityArtifact,
  type PRStatus,
  type RecipeRunArtifactGroup,
  type Run,
  runListRow,
  type RunStep,
  trimRunForList,
} from '@farmslot/protocol';
import {
  CI_FIX_CHECKLIST,
  INTERACTIVE_CHECKLIST_MARKDOWN,
  REVIEW_CHECKLIST,
  REVIEW_FIX_CHECKLIST,
  TASK_PROGRESS_MARKDOWN,
} from '@farmslot/protocol/checklist-target';

import { colors } from '../../styles/theme-tokens.js';

import {
  acceptanceEvidenceLightboxItems,
  buildRerunAlongsideHref,
  buildRunDiagnosisPrompt,
  canReplayRunSteps,
  canRetryReviewStep,
  hasActiveInlineCiFix,
  INTERACTIVE_DEV_ACTIONS,
  isActiveInteractiveDevRun,
  isInteractiveCompletionAwaitingOperator,
  isLiveTimeoutPrStatusAllGreen,
  isRunWorking,
  isTaskProgressRunActive,
  locateEvidenceArtifact,
  locateStepArtifact,
  pendingCITimeoutDecision,
  readCiWatchOutputs,
  recipeReviewLinkFailure,
  reviewTerminalUnavailableReason,
  runArtifactsWithOperationLogs,
  runDetailDesiredRecipeRunId,
  runDetailHeaderBadges,
  runDetailHeaderModel,
  runEvidenceLightboxItems,
  runFamilyPrStatus,
  shouldAcceptTaskProgressUpdate,
  shouldShowRunCiStatus,
  taskProgressUpdateTargetsRun,
} from './run-detail-model.js';

test('review terminals require a launched reviewer and an available worktree', () => {
  const run: Pick<Run, 'reviewWorkspace' | 'transport' | 'agentContexts' | 'status'> = {
    transport: 'tmux',
    status: 'failed',
    reviewWorkspace: {
      workspaceId: 'workspace',
      machine: 'host',
      executionNodeId: 'local',
      checkoutPath: '/source',
      taskPath: '/task',
      artifactPath: '/artifacts',
    },
  };
  assert.match(reviewTerminalUnavailableReason(run)!, /failed before its terminal started/);
  assert.match(
    reviewTerminalUnavailableReason({ ...run, status: 'dispatching' })!,
    /after dispatch/,
  );
  assert.equal(reviewTerminalUnavailableReason({ ...run, transport: 'native' }), null);
  assert.match(
    reviewTerminalUnavailableReason({
      ...run,
      reviewWorkspace: { ...run.reviewWorkspace!, cleanedAt: '2026-09-22' },
    })!,
    /cleaned up/,
  );
});

test('interactive completion hold is distinct from a resumable pause', () => {
  const held = makeRun({
    flowType: 'dev',
    mode: 'interactive',
    status: 'paused',
    steps: [
      {
        name: 'monitor',
        status: 'running',
        outputs: {
          awaitingOperator: true,
          reason: 'interactive-completion-operator-owned',
        },
      },
    ],
  });
  assert.equal(isInteractiveCompletionAwaitingOperator(held), true);
  assert.equal(
    isInteractiveCompletionAwaitingOperator({
      ...held,
      steps: [{ name: 'monitor', status: 'running' }],
    }),
    false,
  );
});

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: 'run-1',
    familyId: 'family-1',
    lane: 'production',
    flowType: 'fix-bug',
    status: 'done',
    project: 'farmslot-farm',
    ticketOrPr: 'BUG-123',
    slotId: null,
    branch: null,
    taskFile: null,
    steps: [],
    decisions: [],
    metrics: {
      nudgeCount: 0,
      runner: 'codex',
      model: 'gpt-5.4',
    },
    createdAt: '2026-05-14T00:00:00.000Z',
    updatedAt: '2026-05-14T00:00:00.000Z',
    ...overrides,
  };
}

const artifact: FamilyObservabilityArtifact = {
  runId: 'run-1',
  familyId: 'family-1',
  stepName: 'complete',
  path: 'artifacts/final.png',
  purpose: 'screenshot',
  source: 'step-output',
};

function recipeRun(id: string): RecipeRunArtifactGroup {
  return {
    id,
    label: id,
    groupKind: 'live-run',
    promoted: false,
    status: 'unknown',
    source: 'recipe-run-live',
    recipeRunId: id,
    artifactRoot: null,
    artifactManifest: null,
    recipeJson: null,
    recipeQualityArtifact: null,
    qualityReport: null,
    workerLearnings: null,
    isStale: false,
    selectionReason: 'latest-run',
  };
}

test('readCiWatchOutputs normalizes persisted ci-watch step output bags', () => {
  const outputs: RunStep['outputs'] = {
    checkSummary: { passed: 1, failed: 2, pending: 3, skipped: 0, total: 6 },
    checkTimeline: [
      {
        timestamp: '2026-05-14T00:00:00.000Z',
        status: '1/6 passed, 2 failed, 3 pending',
        detail: 'waiting',
      },
    ],
    passedNames: ['unit'],
    failedChecks: ['lint'],
    pendingNames: ['e2e'],
    pollCount: 4,
    pollIntervalMs: 60_000,
    phase: 'fixing',
    fixInProgress: true,
    fixTrigger: 'failed_checks',
    fixProgress: { completed: 1, total: 2, currentLabel: 'lint' },
    activeTaskFile: '/tmp/TASK.md',
  };

  const normalized = readCiWatchOutputs(outputs);

  assert.deepEqual(normalized?.checkSummary, {
    passed: 1,
    failed: 2,
    pending: 3,
    skipped: 0,
    total: 6,
  });
  assert.deepEqual(normalized?.failedNames, ['lint']);
  assert.equal(normalized?.phase, 'fixing');
  assert.equal(normalized?.fixInProgress, true);
  assert.deepEqual(normalized?.fixProgress, { completed: 1, total: 2, currentLabel: 'lint' });
});

test('readCiWatchOutputs preserves failedNames precedence even when empty', () => {
  const outputs: RunStep['outputs'] = {
    failedNames: [],
    failedChecks: ['fallback-check'],
  };

  assert.deepEqual(readCiWatchOutputs(outputs)?.failedNames, []);
});

test('readCiWatchOutputs drops unknown ci-watch fix trigger strings', () => {
  const outputs: RunStep['outputs'] = {
    fixTrigger: 'legacy-shape-drift',
  };

  assert.equal(readCiWatchOutputs(outputs)?.fixTrigger, undefined);
});

test('runEvidenceLightboxItems derives stable captions from artifact provenance', () => {
  const items = runEvidenceLightboxItems([artifact], (entry) => `/artifact/${entry.runId}`);

  assert.deepEqual(items, [
    {
      url: '/artifact/run-1',
      path: 'artifacts/final.png',
      purpose: 'screenshot',
      caption: 'step complete · step output',
      viewUrl: '#run/run-1?artifactRun=run-1&artifact=artifacts%2Ffinal.png',
    },
  ]);
});

test('acceptanceEvidenceLightboxItems keeps the criterion order and leads each caption with it', () => {
  const items = acceptanceEvidenceLightboxItems({
    runId: 'run-1',
    familyId: 'family-1',
    criterion: { id: 'AC-1', text: 'The sheet shows the fee' },
    evidence: ['artifacts/evidence-ac1-after.png', 'artifacts/final.png', 'logs/ac1-trace.txt'],
    runArtifacts: [artifact],
    artifactUrl: (entry) => `/artifact/${entry.runId}?path=${entry.path}`,
  });

  assert.deepEqual(
    items.map((item) => [item.path, item.url, item.caption]),
    [
      [
        'artifacts/evidence-ac1-after.png',
        '/artifact/run-1?path=artifacts/evidence-ac1-after.png',
        'AC-1 · The sheet shows the fee — task artifact',
      ],
      [
        'artifacts/final.png',
        '/artifact/run-1?path=artifacts/final.png',
        'AC-1 · The sheet shows the fee — step complete · step output',
      ],
      [
        'logs/ac1-trace.txt',
        '/artifact/run-1?path=logs/ac1-trace.txt',
        'AC-1 · The sheet shows the fee — task artifact',
      ],
    ],
  );
  assert.equal(items[1].purpose, 'screenshot', 'a listed run artifact keeps its own purpose');
});

test('buildRunDiagnosisPrompt includes failure context and omits blank optional fields', () => {
  const prompt = buildRunDiagnosisPrompt(
    makeRun({
      id: 'run-failed',
      status: 'failed',
      ticketOrPr: 'BUG-456',
      flowType: 'review-pr',
      slotId: 'runner-a-mobile-1',
      error: 'Worker exited',
      steps: [
        { name: 'prepare', status: 'done' },
        { name: 'review', status: 'failed' },
        { name: 'complete', status: 'failed' },
      ],
    }),
  );

  assert.match(prompt, /^Why did run run-failed fail\?/);
  assert.match(prompt, /Ticket or PR: BUG-456/);
  assert.match(prompt, /Flow: review-pr/);
  assert.match(prompt, /Slot: runner-a-mobile-1/);
  assert.match(prompt, /Run error: Worker exited/);
  assert.match(prompt, /Failed steps: review, complete/);
  assert.match(prompt, /propose_run_recovery/);

  const minimal = buildRunDiagnosisPrompt(makeRun({ slotId: null, error: undefined, steps: [] }));
  assert.doesNotMatch(minimal, /Slot:/);
  assert.doesNotMatch(minimal, /Run error:/);
  assert.doesNotMatch(minimal, /Failed steps:/);
});

test('buildRerunAlongsideHref creates comparison dispatch prefill with baseline runner/model', () => {
  const href = buildRerunAlongsideHref(
    makeRun({
      id: 'run 1',
      familyId: 'family/1',
      flowType: 'review-pr',
      ticketOrPr: 'https://github.com/org/repo/pull/90',
      project: 'command-center',
      metrics: {
        nudgeCount: 0,
        runner: 'codex',
        model: 'gpt-5.4 mini',
      },
    }),
    '#run/run-1?machines=macwork',
  );

  assert.equal(
    href,
    '#dispatch?flow=review-pr&ticket=https%3A%2F%2Fgithub.com%2Forg%2Frepo%2Fpull%2F90&project=command-center&lane=comparison&familyId=family%2F1&parentRunId=run+1&runner=codex&model=gpt-5.4+mini&variant=codex-gpt-5-4-mini&machines=macwork',
  );
});

test('buildRerunAlongsideHref omits runner/model when baseline engine is unknown', () => {
  const href = buildRerunAlongsideHref(
    makeRun({
      metrics: {
        nudgeCount: 0,
        runner: null,
        model: null,
      },
    }),
  );

  assert.equal(
    href,
    '#dispatch?flow=fix-bug&ticket=BUG-123&project=farmslot-farm&lane=comparison&familyId=family-1&parentRunId=run-1',
  );
});

test('canReplayRunSteps allows terminal runs when actions are not blocked', () => {
  assert.equal(canReplayRunSteps(makeRun({ status: 'failed' })), true);
  assert.equal(canReplayRunSteps(makeRun({ status: 'done' })), true);
  assert.equal(
    canReplayRunSteps(makeRun({ status: 'done', engineState: { operatorForceCompleted: true } })),
    false,
  );
  assert.equal(canReplayRunSteps(makeRun({ status: 'cancelled' })), true);
  assert.equal(canReplayRunSteps(makeRun({ status: 'blocked', slotId: 'slot-1' })), true);
  // A blocked run must re-enter its own slot; without one, replay would only
  // surface a backend reclaim failure.
  assert.equal(canReplayRunSteps(makeRun({ status: 'blocked', slotId: null })), false);
  assert.equal(
    canReplayRunSteps(
      makeRun({
        status: 'blocked',
        slotId: 'slot-1',
        decisions: [
          {
            id: 'decision-1',
            type: 'engine_human_gate',
            title: 'Publication gate',
            description: 'Waiting for operator',
            actions: [],
            createdAt: '2026-05-14T00:00:00.000Z',
          },
        ],
      }),
    ),
    false,
  );
  assert.equal(canReplayRunSteps(makeRun({ status: 'monitoring' })), false);
  assert.equal(canReplayRunSteps(makeRun({ status: 'failed' }), true), false);
  assert.equal(canReplayRunSteps(null), false);
});

test('run detail recipe selection preserves pending current gateway precedence', () => {
  const recipeRuns = [recipeRun('first'), recipeRun('pending'), recipeRun('current')];

  assert.equal(
    runDetailDesiredRecipeRunId({
      recipeRuns,
      pendingRecipeRunId: 'pending',
      currentRecipeRunId: 'current',
      gatewaySelectedRecipeRunId: 'first',
    }),
    'pending',
  );
  assert.equal(
    runDetailDesiredRecipeRunId({
      recipeRuns,
      pendingRecipeRunId: 'missing',
      currentRecipeRunId: 'current',
      gatewaySelectedRecipeRunId: 'first',
    }),
    'current',
  );
  assert.equal(
    runDetailDesiredRecipeRunId({
      recipeRuns,
      pendingRecipeRunId: 'missing',
      currentRecipeRunId: 'also-missing',
      gatewaySelectedRecipeRunId: 'first',
    }),
    'first',
  );
});

test('run detail recipe selection defaults to first run when desired ids are unavailable', () => {
  assert.equal(
    runDetailDesiredRecipeRunId({
      recipeRuns: [recipeRun('first')],
      pendingRecipeRunId: 'missing',
      currentRecipeRunId: '',
      gatewaySelectedRecipeRunId: null,
    }),
    'first',
  );
  assert.equal(
    runDetailDesiredRecipeRunId({
      recipeRuns: [],
      pendingRecipeRunId: 'missing',
      currentRecipeRunId: '',
      gatewaySelectedRecipeRunId: null,
    }),
    '',
  );
});

test('run detail CI timeout helpers derive pending decisions and all-green state', () => {
  const pendingDecision: Run['decisions'][number] = {
    id: 'decision-1',
    type: 'ci_ci_timeout',
    title: 'CI timeout',
    description: 'Continue?',
    actions: [],
    createdAt: '2026-05-14T00:00:00.000Z',
  };
  const run = makeRun({
    status: 'monitoring',
    steps: [{ name: 'ci-watch', status: 'running' }],
    decisions: [pendingDecision],
  });

  assert.equal(pendingCITimeoutDecision(run), pendingDecision);
  assert.equal(shouldShowRunCiStatus(run), true);
  assert.equal(shouldShowRunCiStatus(makeRun({ status: 'ci-watching' })), true);
  assert.equal(shouldShowRunCiStatus(makeRun()), false);
  assert.equal(
    isLiveTimeoutPrStatusAllGreen({
      checkSummary: { passed: 2, failed: 0, pending: 0, skipped: 0, total: 2 },
    }),
    true,
  );
  assert.equal(
    isLiveTimeoutPrStatusAllGreen({
      checkSummary: { passed: 1, failed: 0, pending: 1, skipped: 0, total: 2 },
    }),
    false,
  );
  assert.equal(isLiveTimeoutPrStatusAllGreen(null), false);
});

test('runFamilyPrStatus resolves PR status from sibling runs in the same family', () => {
  const selected = makeRun({ id: 'selected', familyId: 'family-a', prNumber: undefined });
  const siblingWithPr = makeRun({ id: 'sibling', familyId: 'family-a', prNumber: 42 });
  const otherFamily = makeRun({ id: 'other', familyId: 'family-b', prNumber: 7 });
  const prs = [
    { pr: 7, prState: 'OPEN' },
    { pr: 42, prState: 'MERGED' },
  ] as unknown as PRStatus[];

  assert.equal(runFamilyPrStatus(selected, [selected, siblingWithPr, otherFamily], prs), prs[1]);
  assert.equal(runFamilyPrStatus(selected, [selected], prs), null);
});

test('run detail task-progress helpers preserve worker active and review filtering rules', () => {
  assert.equal(isTaskProgressRunActive(makeRun({ status: 'monitoring' })), true);
  assert.equal(isTaskProgressRunActive(makeRun({ status: 'human-gating' })), true);
  assert.equal(
    isTaskProgressRunActive(
      makeRun({
        status: 'blocked',
        steps: [{ name: 'monitor', status: 'running' }],
      }),
    ),
    true,
  );
  assert.equal(
    isTaskProgressRunActive(
      makeRun({ status: 'blocked', steps: [{ name: 'prepare', status: 'running' }] }),
    ),
    false,
  );
  assert.equal(
    isTaskProgressRunActive(
      makeRun({
        status: 'failed',
        steps: [{ name: 'monitor', status: 'running' }],
      }),
    ),
    false,
  );
  assert.equal(isTaskProgressRunActive(makeRun({ status: 'completing' })), false);
  assert.equal(
    isTaskProgressRunActive(makeRun({ status: 'completing' }), { includeCompleting: true }),
    true,
  );
  assert.equal(
    isTaskProgressRunActive(
      makeRun({
        status: 'done',
        taskFile: TASK_PROGRESS_MARKDOWN,
        activeTaskFile: REVIEW_CHECKLIST,
      }),
    ),
    true,
  );
  assert.equal(
    hasActiveInlineCiFix(
      makeRun({
        steps: [
          {
            name: 'ci-watch',
            status: 'running',
            outputs: { fixInProgress: true, phase: 'waiting_for_worker' },
          },
        ],
      }),
    ),
    true,
  );
  assert.equal(
    shouldAcceptTaskProgressUpdate(
      makeRun({ taskFile: TASK_PROGRESS_MARKDOWN, activeTaskFile: REVIEW_CHECKLIST }),
      { contextId: 'review' },
    ),
    true,
  );
  assert.equal(
    shouldAcceptTaskProgressUpdate(
      makeRun({ taskFile: TASK_PROGRESS_MARKDOWN, activeTaskFile: REVIEW_CHECKLIST }),
      { contextId: 'worker' },
    ),
    false,
  );
  assert.equal(
    shouldAcceptTaskProgressUpdate(
      makeRun({ taskFile: TASK_PROGRESS_MARKDOWN, activeTaskFile: REVIEW_FIX_CHECKLIST }),
      { contextId: 'review-fix' },
    ),
    true,
  );
  assert.equal(
    shouldAcceptTaskProgressUpdate(
      makeRun({ taskFile: TASK_PROGRESS_MARKDOWN, activeTaskFile: REVIEW_FIX_CHECKLIST }),
      { contextId: 'review' },
    ),
    false,
  );
  assert.equal(
    shouldAcceptTaskProgressUpdate(
      makeRun({ taskFile: TASK_PROGRESS_MARKDOWN, activeTaskFile: CI_FIX_CHECKLIST }),
      {
        contextId: 'ci-fix',
      },
    ),
    true,
  );
  assert.equal(
    shouldAcceptTaskProgressUpdate(
      makeRun({ taskFile: TASK_PROGRESS_MARKDOWN, activeTaskFile: TASK_PROGRESS_MARKDOWN }),
      {
        contextId: 'worker',
      },
    ),
    true,
  );
});

test('interactive dev model exposes active state and stable action ordering', () => {
  assert.equal(
    isActiveInteractiveDevRun(
      makeRun({ flowType: 'dev', mode: 'interactive', status: 'monitoring' }),
    ),
    true,
  );
  assert.equal(
    isActiveInteractiveDevRun(makeRun({ flowType: 'dev', mode: 'interactive', status: 'done' })),
    false,
  );
  assert.deepEqual(
    INTERACTIVE_DEV_ACTIONS.map((entry) => entry.action),
    [
      'done-no-pr',
      'detect-pr-and-ci-watch',
      'link-pr-and-ci-watch',
      'link-pr-and-pr-complete',
      'run-review',
      'blocked',
      'failed',
      'abort',
    ],
  );
});

test('the acceptance wrapper carries parentChecklist so a child unit update is placed', () => {
  const workerRun = makeRun({
    taskFile: TASK_PROGRESS_MARKDOWN,
    activeTaskFile: TASK_PROGRESS_MARKDOWN,
  });
  const reviewRun = makeRun({
    taskFile: TASK_PROGRESS_MARKDOWN,
    activeTaskFile: REVIEW_CHECKLIST,
  });
  const child = (parentChecklist: string) => ({
    role: 'subtask' as const,
    contextId: 'perps-review',
    parentChecklist,
  });

  // A child hangs off a checklist, not a role: its contextId never matches the
  // active role, so without parentChecklist reaching the protocol rule every
  // child update would be dropped.
  assert.equal(
    shouldAcceptTaskProgressUpdate(workerRun, child(INTERACTIVE_CHECKLIST_MARKDOWN)),
    true,
  );
  assert.equal(shouldAcceptTaskProgressUpdate(reviewRun, child(REVIEW_CHECKLIST)), true);
  // A child whose parent checklist is no longer active is not live.
  assert.equal(
    shouldAcceptTaskProgressUpdate(reviewRun, child(INTERACTIVE_CHECKLIST_MARKDOWN)),
    false,
  );
  assert.equal(shouldAcceptTaskProgressUpdate(workerRun, child(REVIEW_CHECKLIST)), false);
  // No parent link at all: nothing places the update, so it is dropped.
  assert.equal(
    shouldAcceptTaskProgressUpdate(workerRun, { role: 'subtask', contextId: 'perps-review' }),
    false,
  );
});

test('a progress update targets the run it names, slot run or review workspace', () => {
  const slotRun = { id: 'run-slot', slotId: 'macwork-ff-1' };
  const workspaceRun = {
    id: 'run-workspace',
    slotId: null,
    reviewWorkspace: {
      workspaceId: 'workspace',
      machine: 'macwork',
      executionNodeId: 'local',
      checkoutPath: '/review/source',
      taskPath: '/review/task',
      artifactPath: '/review/task/artifacts',
    },
  };

  assert.equal(
    taskProgressUpdateTargetsRun(slotRun, { slotId: 'macwork-ff-1', runId: 'run-slot' }),
    true,
  );
  assert.equal(
    taskProgressUpdateTargetsRun(slotRun, { slotId: 'macwork-ff-2', runId: 'run-slot' }),
    false,
    'another slot’s update is not this run’s',
  );
  // A static review workspace run has no slot; its progress publishes with an
  // empty slot id, which used to fail the comparison against a null slot.
  assert.equal(
    taskProgressUpdateTargetsRun(workspaceRun, { slotId: '', runId: 'run-workspace' }),
    true,
  );
  assert.equal(
    taskProgressUpdateTargetsRun(workspaceRun, { slotId: '', runId: 'another-run' }),
    false,
  );
  assert.equal(
    taskProgressUpdateTargetsRun(
      { id: 'run-unplaced', slotId: null },
      { slotId: '', runId: 'run-unplaced' },
    ),
    false,
    'a run with neither a slot nor a review workspace has no progress source',
  );
  assert.equal(taskProgressUpdateTargetsRun(null, { slotId: '', runId: 'run-workspace' }), false);
});

// The "View operation log" link from the runs panel, exactly as Arthur clicked it.
const OPERATION_LOG_HASH =
  '#run/ba646bae-62a2-490b-86bb-0d5c3edcb9de?artifactRun=ba646bae-62a2-490b-86bb-0d5c3edcb9de&artifact=artifacts%2Foperations%2Fbac623d2-897a-46a4-a6c0-dd477efe0bc7.log';

test('an operation log link resolves to the worker command log of an active run', async () => {
  const { artifactSelectionFromRunDetailHash } = await import('./run-detail-url-state.js');
  const selection = artifactSelectionFromRunDetailHash(OPERATION_LOG_HASH);
  assert.equal(selection.artifactRun, 'ba646bae-62a2-490b-86bb-0d5c3edcb9de');
  const run = makeRun({ id: 'ba646bae-62a2-490b-86bb-0d5c3edcb9de', status: 'monitoring' });
  const operations = [
    {
      schemaVersion: 1 as const,
      id: 'bac623d2-897a-46a4-a6c0-dd477efe0bc7',
      command: 'run',
      target: '/repo',
      pid: 1,
      processStartedAt: 'x',
      startedAt: '2026-10-04T07:00:00Z',
      updatedAt: '2026-10-04T07:00:05Z',
      status: 'running' as const,
      logPath: 'artifacts/operations/bac623d2-897a-46a4-a6c0-dd477efe0bc7.log',
    },
  ];
  const artifacts = runArtifactsWithOperationLogs(run, operations);
  const lookup = locateEvidenceArtifact(artifacts, selection.artifact!, {
    loaded: true,
    runActive: true,
  });
  assert.ok('index' in lookup);
  assert.equal(artifacts[lookup.index]!.path, operations[0]!.logPath);
  assert.equal(artifacts[lookup.index]!.source, 'task-artifact');
});

test('an artifact link that cannot open says why instead of doing nothing', async () => {
  const { artifactSelectionFromRunDetailHash } = await import('./run-detail-url-state.js');
  const { artifact } = artifactSelectionFromRunDetailHash(OPERATION_LOG_HASH);
  const run = makeRun({ status: 'monitoring' });
  const none = runArtifactsWithOperationLogs(run, []);
  const loading = locateEvidenceArtifact(none, artifact!, { loaded: false, runActive: true });
  assert.ok('unavailable' in loading);
  assert.match(loading.unavailable.reason, /has not loaded yet; the log opens when it arrives/);
  // A finished run never fetches live progress: no promise that it will arrive.
  const finished = locateEvidenceArtifact(none, artifact!, { loaded: false, runActive: false });
  assert.ok('unavailable' in finished);
  assert.match(finished.unavailable.reason, /has finished[\s\S]*select the monitor step/);
  assert.doesNotMatch(finished.unavailable.reason, /opens when it arrives/);
  const unknown = locateEvidenceArtifact(none, artifact!, { loaded: true, runActive: true });
  assert.ok('unavailable' in unknown);
  assert.equal(unknown.unavailable.path, artifact);
  assert.match(unknown.unavailable.reason, /not among this run's evidence files/);
});

test('a run cancelled or blocked during a review fix is not working', () => {
  // The fix keeps a differing active task file, which keeps progress refreshing,
  // but the run is no longer in progress.
  const fixing = { taskFile: '/t/TASK.md', activeTaskFile: '/t/fix/TASK.md' };
  assert.equal(isTaskProgressRunActive(makeRun({ status: 'cancelled', ...fixing })), true);
  assert.equal(isRunWorking(makeRun({ status: 'cancelled', ...fixing })), false);
  assert.equal(isRunWorking(makeRun({ status: 'blocked', ...fixing })), false);
  assert.equal(isRunWorking(makeRun({ status: 'failed', ...fixing })), false);
  assert.equal(isRunWorking(makeRun({ status: 'monitoring' })), true);
  assert.equal(isRunWorking(makeRun({ status: 'reviewing', ...fixing })), true);
});

test('a step-owned artifact link reopens in the step inspector, or says why it cannot', () => {
  const stepFiles: FamilyObservabilityArtifact[] = [
    { runId: 'run-1', familyId: 'f', path: 'TASK.md', purpose: 'other', source: 'task-artifact' },
  ];
  const owned = { artifactRun: 'run-1', artifact: 'TASK.md', artifactView: 'step' };
  const ctx = { runId: 'run-1', stepName: 'write-task' };
  assert.deepEqual(locateStepArtifact(owned, stepFiles, ctx), { index: 0 });
  const gone = locateStepArtifact({ ...owned, artifact: 'gone.md' }, stepFiles, ctx);
  assert.ok(gone && 'unavailable' in gone);
  assert.match(gone.unavailable.reason, /not among the write-task step's files/);
  assert.equal(
    locateStepArtifact({ ...owned, artifactView: null }, stepFiles, ctx),
    null,
    "run detail's links are not the inspector's to answer",
  );
  assert.equal(locateStepArtifact({ ...owned, artifactRun: 'run-2' }, stepFiles, ctx), null);
  assert.equal(
    locateStepArtifact(owned, stepFiles, {
      ...ctx,
      stepName: 'monitor',
      urlStepName: 'write-task',
    }),
    null,
    "another step's file closes the viewer quietly, no false notice",
  );
  assert.deepEqual(locateStepArtifact(owned, stepFiles, { ...ctx, urlStepName: 'write-task' }), {
    index: 0,
  });
});

// With no run.get held, Run Detail paints its header from the list row; the detail, when it
// lands, gives the same header values, so the header neither flashes nor changes.
test('the run detail header is the same from the served row, the full run and an old cached row', () => {
  const base: Run = {
    id: 'run-header',
    familyId: 'family-header',
    lane: 'production',
    flowType: 'fix-bug',
    status: 'monitoring',
    project: 'farm',
    ticketOrPr: 'owner/repo#9',
    summary: 'Fix the banner',
    slotId: 'slot-2',
    branch: 'fix/banner',
    taskFile: '/repo/TASK.md',
    steps: [
      {
        name: 'dispatch',
        status: 'done',
        outputs: { selectedSlot: 'slot-2', notes: 'n'.repeat(500) },
      },
      { name: 'monitor', status: 'running', startedAt: '2026-11-01T00:00:00.000Z' },
    ],
    decisions: [],
    metrics: { nudgeCount: 0, model: 'opus', runner: 'claude', disposition: 'fixed' },
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:05:00.000Z',
  };
  const states: Run[] = [
    base,
    {
      ...base,
      status: 'reviewing',
      agentContexts: [
        {
          id: 'review',
          label: 'Reviewer',
          role: 'review',
          status: 'working',
          slotId: 'slot-2',
          runId: 'run-header',
          runner: 'codex',
          startedAt: '2026-11-01T00:04:00.000Z',
          reviewId: 'rev-1',
          reviewLoopNumber: 2,
        },
      ],
    },
    { ...base, status: 'done', steps: [{ name: 'monitor', status: 'done' }] },
    {
      ...base,
      status: 'blocked',
      steps: [
        { name: 'dispatch', status: 'done' },
        { name: 'human-gate', status: 'running' },
      ],
      decisions: [
        {
          id: 'gate',
          type: 'engine_human_gate',
          title: 'Publish',
          description: '',
          createdAt: '2026-11-01T00:00:00.000Z',
          actions: [{ id: 'approve-publish', label: 'Approve', style: 'primary' }],
          payload: {
            kind: 'ready',
            prNumber: null,
            repo: null,
            branch: 'fix/banner',
            workerReport: 'w'.repeat(3000),
            diffStat: { files: 1, additions: 1, deletions: 0 },
            gateReadiness: {
              state: 'not-ready',
              identity: { runId: 'run-header', generation: 1 },
              reasons: [
                {
                  code: 'evidence-policy-unsatisfied',
                  prerequisite: 'evidence',
                  evidencePolicy: 'execution-verdict',
                  message: 'Evidence policy needs attestation.',
                },
              ],
            },
          },
        },
      ],
    },
  ];
  for (const full of states) {
    const expected = runDetailHeaderModel(full);
    assert.deepEqual(runDetailHeaderModel(runListRow(full)), expected, full.status);
    assert.deepEqual(runDetailHeaderModel(trimRunForList(full)), expected, full.status);
  }
  assert.equal(runDetailHeaderModel(base).disposition, 'fixed');
  assert.equal(
    runDetailHeaderModel(states[3]).activityLabel,
    'Needs your decision: Evidence policy needs attestation.',
  );
});

test('a settled recipe lookup failure names the failed review link instead of waiting forever', () => {
  assert.equal(
    recipeReviewLinkFailure({ state: { status: 'loading' } }, 'older', false, 0),
    undefined,
  );
  assert.match(
    recipeReviewLinkFailure(
      {
        state: {
          status: 'error',
          error: { code: 'UNAVAILABLE', message: 'Retained bundle read timed out' },
        },
      },
      'older',
      false,
      0,
    )!,
    /Could not load the recipe attempt.*Retained bundle read timed out/,
  );
  assert.match(
    recipeReviewLinkFailure(
      {
        state: { status: 'ready', data: { recipeRuns: [], selectedRecipeRunId: null } },
      },
      'older',
      false,
      0,
    )!,
    /attempt in this review link is unavailable/,
  );
});

test('review-failed enables direct review retry and header badges avoid contradictory failed + fixed pills', () => {
  const heldReviewFailed = makeRun({
    flowType: 'dev',
    status: 'review-failed',
    slotId: 'macpro-mmt-3',
    metrics: {
      nudgeCount: 0,
      runner: 'claude',
      model: 'opus',
      disposition: 'fixed',
    },
    steps: [
      { name: 'dispatch', status: 'done' },
      { name: 'monitor', status: 'done' },
      {
        name: 'review',
        status: 'failed',
        detail: 'Missing environment variable: CODEX_LB_API_KEY',
      },
      { name: 'complete', status: 'skipped' },
    ],
  });

  assert.equal(canReplayRunSteps(heldReviewFailed), true);
  assert.equal(canRetryReviewStep(heldReviewFailed), true);
  assert.equal(canRetryReviewStep(heldReviewFailed, true), false);
  assert.equal(canRetryReviewStep({ ...heldReviewFailed, slotId: null }), false);
  // Invalid pipeline review artifact (`review` marked done, later steps skipped) still allows Retry review.
  assert.equal(
    canRetryReviewStep({
      ...heldReviewFailed,
      steps: [
        { name: 'dispatch', status: 'done' },
        { name: 'monitor', status: 'done' },
        { name: 'review', status: 'done', detail: 'Invalid result artifact' },
        { name: 'human-gate', status: 'skipped' },
        { name: 'complete', status: 'skipped' },
      ],
    }),
    true,
  );
  // Publication-gate `review-failed` where post-review steps started/failed must NOT offer Retry review.
  assert.equal(
    canRetryReviewStep({
      ...heldReviewFailed,
      steps: [
        { name: 'dispatch', status: 'done' },
        { name: 'monitor', status: 'done' },
        { name: 'review', status: 'done' },
        { name: 'human-gate', status: 'failed' },
      ],
    }),
    false,
  );
  assert.equal(
    canRetryReviewStep({
      ...heldReviewFailed,
      steps: [
        { name: 'dispatch', status: 'done' },
        { name: 'monitor', status: 'done' },
        { name: 'review', status: 'done' },
        { name: 'human-gate', status: 'running', startedAt: '2026-12-01T10:30:00.000Z' },
      ],
    }),
    false,
  );
  assert.equal(
    canRetryReviewStep({
      ...heldReviewFailed,
      decisions: [
        {
          id: 'd1',
          type: 'engine_human_gate',
          title: 'Open',
          description: '',
          createdAt: '2026-11-01T00:00:00.000Z',
          actions: [],
        },
      ],
    }),
    false,
  );

  const heldBadges = runDetailHeaderBadges(heldReviewFailed);
  assert.equal(heldBadges.statusLabel, 'Review failed');
  assert.equal(heldBadges.statusColor, colors.statusWarn);
  assert.equal(heldBadges.dispositionLabel, 'impl: fixed');
  assert.equal(heldBadges.dispositionColor, colors.statusOk);
  assert.deepEqual(runDetailHeaderBadges(runListRow(heldReviewFailed)), heldBadges);
  assert.deepEqual(runDetailHeaderBadges(trimRunForList(heldReviewFailed)), heldBadges);

  // Legacy terminal `failed` where only review failed also avoids red `failed` + `fixed`.
  const legacyReviewFailed = makeRun({
    ...heldReviewFailed,
    status: 'failed',
  });
  const legacyBadges = runDetailHeaderBadges(legacyReviewFailed);
  assert.equal(legacyBadges.statusLabel, 'Review failed');
  assert.equal(legacyBadges.statusColor, colors.statusWarn);
  assert.equal(legacyBadges.dispositionLabel, 'impl: fixed');
  assert.equal(canRetryReviewStep(legacyReviewFailed), false);
  assert.deepEqual(runDetailHeaderBadges(runListRow(legacyReviewFailed)), legacyBadges);

  // Genuine implementation failure stays red `failed`.
  const workerFailed = makeRun({
    ...heldReviewFailed,
    status: 'failed',
    metrics: { nudgeCount: 0, runner: 'claude', model: 'opus' },
    steps: [
      { name: 'dispatch', status: 'done' },
      { name: 'monitor', status: 'failed' },
      { name: 'review', status: 'skipped' },
    ],
  });
  const workerBadges = runDetailHeaderBadges(workerFailed);
  assert.equal(workerBadges.statusLabel, 'failed');
  assert.equal(workerBadges.statusColor, colors.statusFail);
  assert.equal(workerBadges.dispositionLabel, '');
});

test('runDetailHeaderBadges gives reconciling a plain-language tooltip while preserving other titles', () => {
  const reconcilingBadges = runDetailHeaderBadges(makeRun({ status: 'reconciling' }));
  assert.equal(reconcilingBadges.statusLabel, 'Reconciling');
  assert.equal(
    reconcilingBadges.statusTitle,
    'Gateway is verifying live worker progress or settling an unresolved step before resuming monitoring',
  );

  const blockedBadges = runDetailHeaderBadges(makeRun({ status: 'blocked' }));
  assert.equal(blockedBadges.statusTitle, 'Blocked');

  const doneBadges = runDetailHeaderBadges(makeRun({ status: 'done' }));
  assert.equal(doneBadges.statusTitle, undefined);

  const reviewOnlyBadges = runDetailHeaderBadges(
    makeRun({
      status: 'review-failed',
      metrics: { nudgeCount: 0, runner: 'claude', model: 'opus', disposition: 'fixed' },
      steps: [
        { name: 'dispatch', status: 'done' },
        { name: 'monitor', status: 'done' },
        { name: 'review', status: 'failed' },
      ],
    }),
  );
  assert.equal(
    reviewOnlyBadges.statusTitle,
    'Only the review step failed; the implementation work is preserved',
  );
});
