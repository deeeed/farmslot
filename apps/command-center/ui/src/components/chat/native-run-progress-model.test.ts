import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import {
  Methods,
  type RunListRow,
  type TaskProgressResult,
  type TaskProgressStructured,
} from '@farmslot/protocol';
import {
  createGatewayResourceCache,
  createMemoryResourceStore,
  type GatewayResourceCache,
  resourceQuery,
} from '@farmslot/protocol/client-cache';

import { ResourceCacheConformanceTransport } from '../../../../../../packages/protocol/src/client-cache/conformance.js';
import { litBinding, litText } from '../../testing/lit-text.js';

import {
  buildNativeRunStripModel,
  renderNativeRunProgressStrip,
  resolveNativeWorkerRunId,
  runProgressQueryTarget,
  selectMatchingTaskProgress,
} from './native-run-progress-model.js';

const stored = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  },
});

let mockedWorkspaceAccess: 'farm' | 'native' | 'none' = 'farm';
let mockedCache: GatewayResourceCache | undefined;

mock.module('./native-workspace.js', { namedExports: {} });
mock.module('../diff-viewer/pierre-views.js', { namedExports: {} });
mock.module('../../gateway-client.js', { namedExports: { gateway: {} } });
mock.module('../../state.js', {
  namedExports: {
    getState: () => ({
      workspaceAccess: mockedWorkspaceAccess,
      globalFilters: { projects: [], machines: [] },
      fleet: null,
      runs: [],
    }),
    subscribe: () => () => undefined,
  },
});
mock.module('../../resource-cache.js', {
  namedExports: {
    getResourceCache: () => mockedCache,
    getResourceWorkspaceAccess: () => mockedWorkspaceAccess,
    getResourceNativeOwnerId: () => (mockedCache ? 'owner-1' : undefined),
    getResourceWorkspaceKey: () => (mockedCache ? 'scope-1' : undefined),
    subscribeResourceCache: () => () => undefined,
  },
});

const { NativeSessionView } = await import('./native-session-view.js');

function sampleRun(overrides: Partial<RunListRow> = {}): RunListRow {
  return {
    id: 'run-42',
    familyId: 'fam-42',
    lane: 'production',
    flowType: 'fix-bug',
    status: 'monitoring',
    project: 'farmslot',
    ticketOrPr: 'PR #420',
    slotId: 'slot-1',
    taskFile: 'TASK.md',
    branch: 'feat/checklist',
    steps: [
      { name: 'find-slot', status: 'done' },
      { name: 'write-task', status: 'done' },
      { name: 'prepare', status: 'done' },
      { name: 'monitor', status: 'running', detail: 'Implementing strip' },
      { name: 'review', status: 'pending' },
      { name: 'complete', status: 'pending' },
      { name: 'human-gate', status: 'pending' },
      { name: 'ci-watch', status: 'pending' },
      { name: 'done', status: 'pending' },
    ],
    decisions: [],
    metrics: { nudgeCount: 0, runner: 'codex', model: 'gpt-5' },
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:05:00Z',
    ...overrides,
  };
}

function sampleProgress(
  completed = 6,
  total = 8,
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
  }));
  return {
    schema: {
      flowType: 'fix-bug',
      title: 'Worker Checklist',
      totalSteps: total,
      phases: [{ name: 'Implementation', steps }],
    },
    phases: [
      {
        name: 'Implementation',
        steps,
        completedSteps: completed,
        totalSteps: total,
      },
    ],
    completedSteps: completed,
    totalSteps: total,
    ...(timing ? { timing } : {}),
    currentPhase: 'Implementation',
    currentStep: steps[completed]?.name ?? null,
  };
}

test('resolveNativeWorkerRunId returns linked runId only for run workers (not standalone or Co-Pilot)', () => {
  assert.equal(resolveNativeWorkerRunId(undefined), undefined);
  assert.equal(resolveNativeWorkerRunId(null), undefined);
  assert.equal(resolveNativeWorkerRunId({ runId: '   ' }), undefined);
  assert.equal(resolveNativeWorkerRunId({ runId: 'run-42' }), 'run-42');
  assert.equal(resolveNativeWorkerRunId({ runId: ' run-42 ' }), 'run-42');
  assert.equal(resolveNativeWorkerRunId({ runId: 'run-42' }, { fixedTarget: true }), undefined);
});

test('runProgressQueryTarget derives canonical task.progress params and attempt-scoped key', () => {
  assert.equal(runProgressQueryTarget(undefined), undefined);
  const monitorTarget = runProgressQueryTarget(sampleRun());
  assert.deepEqual(monitorTarget?.params, {
    slotId: 'slot-1',
    runId: 'run-42',
  });
  assert.equal(
    runProgressQueryTarget(sampleRun({ status: 'done', taskFile: undefined })),
    undefined,
  );
  assert.deepEqual(
    runProgressQueryTarget(sampleRun({ status: 'done', taskFile: 'TASK.md', slotId: 'slot-1' }))
      ?.params,
    { slotId: 'slot-1', runId: 'run-42' },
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
        runId: 'run-42',
        role: 'review',
        label: 'Reviewer',
        status: 'working',
        slotId: 'slot-1',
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
        runId: 'run-42',
        role: 'review-fix',
        label: 'Worker fix',
        status: 'working',
        slotId: 'slot-1',
        startedAt: '2026-12-01T00:10:00Z',
        attemptStartedAt: '2026-12-01T00:10:00Z',
      },
    ],
  });
  const reviewTarget = runProgressQueryTarget(reviewRun);
  const fixTarget = runProgressQueryTarget(reviewFixRun);
  assert.ok(reviewTarget && fixTarget);
  assert.deepEqual(reviewTarget.params, fixTarget.params);
  assert.notEqual(reviewTarget.key, fixTarget.key);
});

test('selectMatchingTaskProgress rejects stale checklist from a previous role or attempt', () => {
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
        runId: 'run-42',
        role: 'review-fix',
        label: 'Worker fix',
        status: 'working',
        slotId: 'slot-1',
        startedAt: '2026-12-01T00:10:00Z',
        attemptStartedAt: '2026-12-01T00:10:00Z',
      },
    ],
  });

  // Stale 100% review checklist must be rejected once the run moves to review-fix.
  const staleReviewResult: TaskProgressResult = {
    slotId: 'slot-1',
    role: 'review',
    contextId: 'rev-1',
    markdown: '',
    structured: sampleProgress(8, 8, {
      schemaVersion: 1,
      events: [],
      startedAt: '2026-12-01T00:05:00Z',
    }),
  };
  assert.equal(selectMatchingTaskProgress(reviewFixRun, staleReviewResult), null);

  // Earlier attempt on the same role/context with older timing must also be rejected.
  const staleAttemptTiming: TaskProgressResult = {
    slotId: 'slot-1',
    role: 'review-fix',
    contextId: 'fix-2',
    markdown: '',
    structured: sampleProgress(8, 8, {
      schemaVersion: 1,
      events: [],
      startedAt: '2026-12-01T00:06:00Z',
      finishedAt: '2026-12-01T00:09:00Z',
    }),
  };
  assert.equal(selectMatchingTaskProgress(reviewFixRun, staleAttemptTiming), null);

  // Matching role, context, and attempt start time is accepted.
  const currentAttemptResult: TaskProgressResult = {
    slotId: 'slot-1',
    role: 'review-fix',
    contextId: 'fix-2',
    markdown: '',
    structured: sampleProgress(2, 5, {
      schemaVersion: 1,
      events: [],
      startedAt: '2026-12-01T00:10:05Z',
    }),
  };
  assert.equal(selectMatchingTaskProgress(reviewFixRun, currentAttemptResult)?.completedSteps, 2);
});

test('buildNativeRunStripModel computes active step, step pills, and checklist progress summary', () => {
  assert.equal(buildNativeRunStripModel(undefined, undefined), null);

  const run = sampleRun();
  const progress = sampleProgress(6, 8);
  const model = buildNativeRunStripModel(run, progress);
  assert.ok(model);
  assert.equal(model.runId, 'run-42');
  assert.equal(model.ticketOrPr, 'PR #420');
  assert.equal(model.status, 'monitoring');
  assert.equal(model.statusLabel, 'Monitoring');
  assert.equal(model.activeStepName, 'monitor');
  assert.equal(model.activeStepIndex, 4);
  assert.equal(model.activeStepLabel, 'step 4/9: monitor');
  assert.equal(model.completedSteps, 3);
  assert.equal(model.totalSteps, 9);
  assert.equal(model.stepPills.length, 9);
  assert.equal(model.stepPills[3]?.active, true);
  assert.equal(model.stepPills[3]?.name, 'monitor');
  assert.ok(model.progressSummary);
  assert.equal(model.progressSummary.counts, '6/8');
  assert.equal(model.progressSummary.percent, 75);
  assert.equal(model.checklistItems.length, 8);
  assert.equal(model.checklistItems[6]?.active, true);
  assert.equal(model.checklistItems[6]?.name, 'Check 7');

  // Collapsed option skips flattening checklist item rows.
  const collapsed = buildNativeRunStripModel(run, progress, { includeItems: false });
  assert.ok(collapsed);
  assert.deepEqual(collapsed.checklistItems, []);
  assert.equal(collapsed.progressSummary?.counts, '6/8');
});

test('buildNativeRunStripModel does not highlight paused, needs-decision, or idle human-gate steps as active', () => {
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
  const paused = buildNativeRunStripModel(pausedRun, sampleProgress(3, 8));
  assert.ok(paused);
  assert.equal(paused.activeStepName, null);
  assert.equal(paused.activeStepIndex, null);
  assert.equal(paused.activeStepLabel, 'Paused · 3/5 steps');
  assert.equal(
    paused.stepPills.some((pill) => pill.active || pill.status === 'running'),
    false,
    'paused run must not highlight its retained running monitor step as active',
  );

  const waitingRun = sampleRun({
    status: 'needs-decision',
    steps: [
      { name: 'prepare', status: 'done' },
      { name: 'monitor', status: 'running' },
    ],
  });
  const waiting = buildNativeRunStripModel(waitingRun, null);
  assert.ok(waiting);
  assert.equal(waiting.activeStepName, null);
  assert.equal(waiting.stepPills[1]?.active, false);
  assert.equal(waiting.stepPills[1]?.status, 'blocked');

  const idleGateRun = sampleRun({
    status: 'human-gating',
    steps: [
      { name: 'monitor', status: 'done' },
      { name: 'human-gate', status: 'running' },
    ],
  });
  const idleGate = buildNativeRunStripModel(idleGateRun, null);
  assert.ok(idleGate);
  assert.equal(idleGate.activeStepName, null);
  assert.equal(idleGate.stepPills[1]?.active, false);
  assert.equal(idleGate.stepPills[1]?.status, 'blocked');
});

test('renderNativeRunProgressStrip mounts canonical run-checklist-progress and expands step pills & checklist items', () => {
  const run = sampleRun();
  const progress = sampleProgress(6, 8);
  const model = buildNativeRunStripModel(run, progress);
  let toggled = 0;

  const collapsed = renderNativeRunProgressStrip({
    run,
    model,
    progress,
    expanded: false,
    onToggle: () => {
      toggled++;
    },
  });
  const collapsedText = litText(collapsed);
  assert.match(collapsedText, /native-run-progress-strip/);
  assert.match(collapsedText, /PR #420/);
  assert.match(collapsedText, /Monitoring/);
  assert.match(collapsedText, /step 4\/9: monitor/);
  assert.match(collapsedText, /6\/8 · 75%/);
  assert.match(collapsedText, /<run-checklist-progress/);
  assert.doesNotMatch(collapsedText, /native-run-progress-details/);
  assert.equal(litBinding(collapsed, /\.showSubtasks=$/), false);

  const toggle = litBinding(collapsed, /@click=$/);
  assert.equal(typeof toggle, 'function');
  (toggle as () => void)();
  assert.equal(toggled, 1);

  const expanded = renderNativeRunProgressStrip({
    run,
    model,
    progress,
    expanded: true,
    onToggle: () => undefined,
  });
  const expandedText = litText(expanded);
  assert.match(expandedText, /native-run-progress-details/);
  assert.match(expandedText, /find-slot/);
  assert.match(expandedText, /Check 7/);
  assert.equal(litBinding(expanded, /\.showSubtasks=$/), true);
});

test('NativeSessionView observes cached run/progress, retires stale checklists on attempt change, and memoizes strip projection', async () => {
  const scope = {
    gatewayUrl: 'ws://run-strip.invalid',
    principalId: 'owner-1',
    principalGeneration: 0,
  };
  const authority = { roles: [], workspaceAccess: 'farm' as const };
  const store = createMemoryResourceStore();
  await store.setMetadata({ scope, authority });

  const run = sampleRun();
  const progress = sampleProgress(6, 8);
  const runGet = resourceQuery(Methods.RUN_GET, { runId: run.id });
  const taskProgress = resourceQuery<TaskProgressResult>(Methods.TASK_PROGRESS, {
    slotId: run.slotId ?? '',
    runId: run.id,
  });
  await store.putQuery({
    id: runGet.id,
    data: { run },
    bytes: JSON.stringify({ run }).length,
    observedAt: 1000,
  });
  const progressPayload: TaskProgressResult = {
    slotId: run.slotId ?? '',
    structured: progress,
    markdown: '',
  };
  await store.putQuery({
    id: taskProgress.id,
    data: progressPayload,
    bytes: JSON.stringify(progressPayload).length,
    observedAt: 1000,
  });

  const transport = new ResourceCacheConformanceTransport(scope);
  transport.connection.authority = authority;
  mockedCache = createGatewayResourceCache({ transport, store });
  mockedWorkspaceAccess = 'farm';

  const view = new NativeSessionView();
  try {
    // Standalone chat (no worker) must not subscribe or render the strip.
    Reflect.get(view, 'syncRunProgressObservation').call(view);
    assert.equal(Reflect.get(view, 'linkedRun'), undefined);
    assert.doesNotMatch(
      litText(Reflect.get(view, 'render').call(view)),
      /native-run-progress-strip/,
    );

    // Farm worker attaches run + progress from shared resource cache.
    view.worker = {
      runId: run.id,
      contextId: 'ctx-1',
      label: 'Primary worker',
      readOnly: false,
      binding: {
        sessionId: 'sess-1',
        executionNodeId: 'local',
        ownerPrincipalId: 'owner-1',
        leaseId: 'lease-1',
        commandId: 'cmd-1',
        generation: 'gen-1',
        acceptedAt: '2026-12-01T00:00:00Z',
      },
    };
    Reflect.get(view, 'syncRunProgressObservation').call(view);
    for (let i = 0; i < 10; i++) await new Promise<void>((resolve) => setImmediate(resolve));

    assert.equal(Reflect.get(view, 'linkedRun')?.id, 'run-42');
    assert.equal(Reflect.get(view, 'linkedRunProgress')?.completedSteps, 6);
    const rendered = litText(Reflect.get(view, 'render').call(view));
    assert.match(rendered, /native-run-progress-strip/);
    assert.match(rendered, /PR #420/);
    assert.match(rendered, /step 4\/9: monitor/);
    assert.equal(transport.requestCount, 0);

    // Strip projection is memoized across repeated renders while collapsed and defers item flattening.
    const modelFirst = Reflect.get(view, 'runStripModel').call(view);
    const modelSecond = Reflect.get(view, 'runStripModel').call(view);
    assert.equal(modelFirst, modelSecond);
    assert.deepEqual(modelFirst?.checklistItems, []);

    Reflect.set(view, 'runStripExpanded', true);
    const expandedModel = Reflect.get(view, 'runStripModel').call(view);
    assert.notEqual(expandedModel, modelFirst);
    assert.equal(expandedModel?.checklistItems.length, 8);

    // Transitioning to a new review-fix attempt on the same slot retires the prior cached checklist.
    Reflect.set(
      view,
      'linkedRun',
      sampleRun({
        status: 'fixing',
        activeTaskFile: 'REVIEW-FIX.md',
        steps: [
          { name: 'monitor', status: 'done' },
          { name: 'review', status: 'running', startedAt: '2026-12-01T00:10:00Z' },
        ],
        agentContexts: [
          {
            id: 'fix-1',
            runId: run.id,
            role: 'review-fix',
            label: 'Worker fix',
            status: 'working',
            slotId: 'slot-1',
            startedAt: '2026-12-01T00:10:00Z',
            attemptStartedAt: '2026-12-01T00:10:00Z',
          },
        ],
      }),
    );
    Reflect.get(view, 'syncTaskProgressObservation').call(view);
    for (let i = 0; i < 10; i++) await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(
      Reflect.get(view, 'linkedRunProgress'),
      null,
      'cached checklist from the prior attempt must be withheld after attempt transition',
    );

    // Compact embedded worker stops observation and suppresses the duplicate run strip.
    view.compact = true;
    Reflect.get(view, 'syncRunProgressObservation').call(view);
    assert.equal(Reflect.get(view, 'linkedRun'), undefined);
    assert.equal(Reflect.get(view, 'runStop'), undefined);
    assert.doesNotMatch(
      litText(Reflect.get(view, 'render').call(view)),
      /native-run-progress-strip/,
    );
    view.compact = false;
    Reflect.get(view, 'syncRunProgressObservation').call(view);

    // Non-farm access stops observation and hides strip.
    mockedWorkspaceAccess = 'native';
    Reflect.get(view, 'syncRunProgressObservation').call(view);
    assert.equal(Reflect.get(view, 'linkedRun'), undefined);
    assert.equal(Reflect.get(view, 'runStop'), undefined);
    assert.equal(Reflect.get(view, 'runProgressStop'), undefined);
  } finally {
    Reflect.get(view, 'stopRunProgressObservation').call(view);
    await mockedCache.dispose();
    mockedCache = undefined;
    mockedWorkspaceAccess = 'farm';
  }
});
