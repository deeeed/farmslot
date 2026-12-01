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

function sampleProgress(completed = 6, total = 8): TaskProgressStructured {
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

test('runProgressQueryTarget derives canonical task.progress params when run has task source or active checklist', () => {
  assert.equal(runProgressQueryTarget(undefined), undefined);
  assert.deepEqual(runProgressQueryTarget(sampleRun()), {
    slotId: 'slot-1',
    runId: 'run-42',
  });
  assert.equal(
    runProgressQueryTarget(sampleRun({ status: 'done', taskFile: undefined })),
    undefined,
  );
  assert.deepEqual(
    runProgressQueryTarget(sampleRun({ status: 'done', taskFile: 'TASK.md', slotId: 'slot-1' })),
    { slotId: 'slot-1', runId: 'run-42' },
  );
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

test('NativeSessionView observes cached run and progress for farm workers, skips non-farm/standalone, and disposes cleanly', async () => {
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
