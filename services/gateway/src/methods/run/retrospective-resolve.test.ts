import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, afterEach, beforeEach } from 'node:test';

import {
  Events,
  RETROSPECTIVE_BATCH_EXTRACTED_ACTION,
  type Run,
  type RunDecision,
} from '@farmslot/protocol';

import { installCurationFixture } from '../../intelligence/learning-curation.test-support.js';
import { __setLearningsClassifierForTest } from '../../intelligence/learnings-router.js';
import { createRun, deleteRun, getRun, runRecordPath, updateRun } from '../../runs/store.js';
import { decisionResolve } from '../decisions.js';
import { runResolveDecision } from '../run.js';

import { __setImprovementAnalyzerForTest } from './propose-improvement.js';

let resetCuration: () => void;
beforeEach(() => {
  resetCuration = installCurationFixture();
});
afterEach(() => {
  __setImprovementAnalyzerForTest(null);
  resetCuration();
});

__setLearningsClassifierForTest(async (entries) => entries.map(() => 'system' as const));
after(() => __setLearningsClassifierForTest(null));

function createCompletedRunWithRetrospective(decisionId = 'retro-1'): {
  run: Run;
  decision: RunDecision;
  tmpDir: string;
} {
  const tmpDir = mkdtempSync(path.join(tmpdir(), 'farmslot-retro-resolve-'));
  const taskDir = path.join(tmpDir, 'tasks', 'PROJ-retro');
  mkdirSync(path.join(taskDir, 'artifacts'), { recursive: true });
  const taskFile = path.join(taskDir, 'TASK.md');
  writeFileSync(taskFile, '# task\n', 'utf-8');
  writeFileSync(
    path.join(taskDir, 'artifacts', 'learnings.md'),
    '- Worker found a recurring contract drift in gateway validation.\n',
    'utf-8',
  );

  const created = createRun({
    flowType: 'fix-bug',
    project: 'example-mobile-farm',
    ticketOrPr: `PROJ-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
  });
  const decision: RunDecision = {
    id: decisionId,
    type: 'retrospective',
    title: `Review run ${created.id.slice(0, 8)}`,
    description: 'fix-bug run completed',
    actions: [
      { id: 'accept', label: 'Accept for Learning', style: 'primary' },
      { id: 'rework', label: 'Reject Learning', style: 'secondary' },
      { id: 'dismiss', label: 'Dismiss', style: 'secondary' },
    ],
    createdAt: new Date().toISOString(),
    payload: {
      kind: 'retrospective',
      outcome: 'success',
      whatThisIs: 'Completed run retrospective.',
      workerLearnings: 'Worker found a recurring contract drift.',
      actionEffects: [],
    },
  };
  const run = updateRun(created.id, {
    status: 'done',
    completedAt: new Date().toISOString(),
    taskFile,
    decisions: [decision],
  });
  return { run, decision, tmpDir };
}

async function cleanupRun(runId: string, tmpDir: string): Promise<void> {
  updateRun(runId, { status: 'done', completedAt: new Date().toISOString() });
  await deleteRun(runId);
  rmSync(tmpDir, { recursive: true, force: true });
}

test('runResolveDecision accepts batch-extracted on retrospective decisions and skips improvement-engine', async (t) => {
  const { run, decision, tmpDir } = createCompletedRunWithRetrospective('retro-batch-1');
  t.after(() => cleanupRun(run.id, tmpDir));

  let analyzerCalls = 0;
  __setImprovementAnalyzerForTest(async () => {
    analyzerCalls += 1;
  });

  const emitted: Array<{ event: string; payload: unknown }> = [];
  const result = await runResolveDecision(
    {
      runId: run.id,
      decisionId: decision.id,
      actionId: RETROSPECTIVE_BATCH_EXTRACTED_ACTION,
    },
    (event, payload) => {
      emitted.push({ event, payload });
    },
  );

  // Give any fire-and-forget microtasks/timers a chance to run if mistakenly triggered.
  await new Promise((resolve) => setTimeout(resolve, 40));

  assert.equal(analyzerCalls, 0, 'batch-extracted must not invoke improvement-engine');
  const storedRun = getRun(run.id);
  const stored = storedRun?.decisions.find((d) => d.id === decision.id);
  assert.ok(stored?.resolvedAt);
  assert.equal(stored?.resolvedAction, 'batch-extracted');
  assert.equal(
    storedRun?.decisions.some((d) => d.type === 'improvement'),
    false,
    'batch-extracted must not create an improvement placeholder decision',
  );
  assert.equal(
    result.run.decisions.find((d) => d.id === decision.id)?.resolvedAction,
    'batch-extracted',
  );
  const onDisk = JSON.parse(readFileSync(runRecordPath(run.id), 'utf-8')) as Run;
  assert.equal(
    onDisk.decisions.find((d) => d.id === decision.id)?.resolvedAction,
    'batch-extracted',
    'batch-extracted must be durably persisted to disk before returning',
  );
  assert.ok(
    emitted.some(
      (entry) =>
        entry.event === Events.RUN_DECISION_RESOLVED &&
        (entry.payload as { actionId?: string; decisionId?: string }).decisionId === decision.id &&
        (entry.payload as { actionId?: string }).actionId === 'batch-extracted',
    ),
    'RUN_DECISION_RESOLVED should broadcast actionId=batch-extracted',
  );
  assert.ok(emitted.some((entry) => entry.event === Events.RUN_UPDATED));
});

test('runResolveDecision triggers improvement-engine on accept while skipping it on dismiss', async (t) => {
  const acceptedFixture = createCompletedRunWithRetrospective('retro-accept-1');
  const dismissedFixture = createCompletedRunWithRetrospective('retro-dismiss-1');
  t.after(async () => {
    await cleanupRun(acceptedFixture.run.id, acceptedFixture.tmpDir);
    await cleanupRun(dismissedFixture.run.id, dismissedFixture.tmpDir);
  });

  const analyzedRunIds: string[] = [];
  let resolveAcceptAnalysis!: () => void;
  const acceptAnalysisTriggered = new Promise<void>((resolve) => {
    resolveAcceptAnalysis = resolve;
  });
  __setImprovementAnalyzerForTest(async (runId) => {
    analyzedRunIds.push(runId);
    resolveAcceptAnalysis();
  });

  await runResolveDecision(
    {
      runId: dismissedFixture.run.id,
      decisionId: dismissedFixture.decision.id,
      actionId: 'dismiss',
    },
    () => {},
  );
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(analyzedRunIds, []);
  assert.equal(
    getRun(dismissedFixture.run.id)?.decisions.find((d) => d.id === dismissedFixture.decision.id)
      ?.resolvedAction,
    'dismiss',
  );

  await runResolveDecision(
    {
      runId: acceptedFixture.run.id,
      decisionId: acceptedFixture.decision.id,
      actionId: 'accept',
    },
    () => {},
  );
  await acceptAnalysisTriggered;
  assert.deepEqual(analyzedRunIds, [acceptedFixture.run.id]);
  assert.equal(
    getRun(acceptedFixture.run.id)?.decisions.find((d) => d.id === acceptedFixture.decision.id)
      ?.resolvedAction,
    'accept',
  );
});

test('runResolveDecision rejects batch-extracted on non-retrospective decisions', async (t) => {
  const created = createRun({
    flowType: 'fix-bug',
    project: 'example-mobile-farm',
    ticketOrPr: `PROJ-${Date.now()}-non-retro`,
  });
  const gateDecision: RunDecision = {
    id: 'gate-non-retro',
    type: 'engine_human_gate',
    title: 'Publish gate',
    description: 'Approve publish',
    actions: [
      { id: 'approve-publish', label: 'Approve', style: 'primary' },
      { id: 'hold', label: 'Hold', style: 'secondary' },
    ],
    createdAt: new Date().toISOString(),
  };
  updateRun(created.id, { status: 'human-gating', decisions: [gateDecision] });
  t.after(async () => {
    updateRun(created.id, { status: 'done', completedAt: new Date().toISOString() });
    await deleteRun(created.id);
  });

  await assert.rejects(
    () =>
      runResolveDecision(
        {
          runId: created.id,
          decisionId: gateDecision.id,
          actionId: RETROSPECTIVE_BATCH_EXTRACTED_ACTION,
        },
        () => {},
      ),
    /only valid for retrospective decisions/i,
  );

  const stored = getRun(created.id)?.decisions.find((d) => d.id === gateDecision.id);
  assert.equal(stored?.resolvedAt, undefined);
  assert.equal(stored?.resolvedAction, undefined);
});

test('runResolveDecision rejects batch-extracted while the run is still active', async (t) => {
  const { run, decision, tmpDir } = createCompletedRunWithRetrospective('retro-active-1');
  updateRun(run.id, { status: 'monitoring', completedAt: undefined });
  t.after(() => cleanupRun(run.id, tmpDir));

  await assert.rejects(
    () =>
      runResolveDecision(
        {
          runId: run.id,
          decisionId: decision.id,
          actionId: RETROSPECTIVE_BATCH_EXTRACTED_ACTION,
        },
        () => {},
      ),
    /requires a terminal run/i,
  );

  const stored = getRun(run.id)?.decisions.find((d) => d.id === decision.id);
  assert.equal(stored?.resolvedAt, undefined);
  assert.equal(stored?.resolvedAction, undefined);
});

test('decisionResolve routes batch-extracted cleanly for retrospective decisions', async (t) => {
  const { run, decision, tmpDir } = createCompletedRunWithRetrospective('retro-via-inbox-1');
  t.after(() => cleanupRun(run.id, tmpDir));

  let analyzerCalls = 0;
  __setImprovementAnalyzerForTest(async () => {
    analyzerCalls += 1;
  });

  const res = await decisionResolve({
    decisionId: decision.id,
    actionId: RETROSPECTIVE_BATCH_EXTRACTED_ACTION,
  });
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.deepEqual(res, { resolved: true });
  assert.equal(analyzerCalls, 0);
  const stored = getRun(run.id)?.decisions.find((d) => d.id === decision.id);
  assert.equal(stored?.resolvedAction, 'batch-extracted');
  assert.ok(stored?.resolvedAt);
});
