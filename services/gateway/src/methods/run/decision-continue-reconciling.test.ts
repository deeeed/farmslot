import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import {
  interactiveHandoffDecisionActions,
  type Run,
  type RunCancelParams,
  type RunDecision,
  type RunStep,
} from '@farmslot/protocol';

const isolatedRoot = mkdtempSync(path.join(tmpdir(), 'farmslot-decision-continue-reconciling-'));
const isolatedHome = path.join(isolatedRoot, 'home');
const isolatedRuns = path.join(isolatedRoot, 'runs');
const isolatedStatusFile = path.join(isolatedRoot, 'status.json');
mkdirSync(path.join(isolatedRoot, 'scripts'), { recursive: true });
mkdirSync(path.join(isolatedRoot, 'services', 'gateway'), { recursive: true });
mkdirSync(isolatedHome, { recursive: true });
mkdirSync(isolatedRuns, { recursive: true });
writeFileSync(path.join(isolatedRoot, 'CLAUDE.md'), '# test farm root\n');
writeFileSync(path.join(isolatedRoot, 'scripts', 'dev.sh'), '#!/usr/bin/env bash\n');
writeFileSync(
  path.join(isolatedRoot, 'services', 'gateway', 'package.json'),
  '{"name":"@farmslot/gateway"}\n',
);
process.env.NODE_TEST_CONTEXT = '1';
process.env.FARMSLOT_ROOT = isolatedRoot;
process.env.FARMSLOT_HOME = isolatedHome;
process.env.FARMSLOT_RUNS_DIR = isolatedRuns;
process.env.FARMSLOT_TEST_STATUS_FILE = isolatedStatusFile;

const { createRun, deleteRun, getRun, updateRun } = await import('../../runs/store.js');
const { continueResolvedRunDecision } = await import('./decision-continue.js');
const { runResolveDecision } = await import('./resolve-decision.js');

after(() => {
  rmSync(isolatedRoot, { recursive: true, force: true });
});

function makeMonitorHandoffDecision(runId: string): RunDecision {
  return {
    id: `handoff-${runId}`,
    type: 'monitor_interactive_handoff',
    title: 'Interactive handoff',
    description: 'Worker paused for operator input.',
    createdAt: '2026-12-18T10:00:00.000Z',
    actions: interactiveHandoffDecisionActions({ extendMinutes: 90 }),
    context: { extendMinutes: 90 },
  };
}

function makeSteps(runningStep: 'monitor' | 'review'): RunStep[] {
  return [
    { name: 'prepare', status: 'done' },
    { name: 'dispatch', status: 'done' },
    { name: 'monitor', status: runningStep === 'monitor' ? 'running' : 'done' },
    ...(runningStep === 'review' ? [{ name: 'review', status: 'running' as const }] : []),
  ];
}

async function resolveReconcilingDecisionCase(
  t: test.TestContext,
  options: {
    actionId?: string;
    decision?: (runId: string) => RunDecision;
    extraDecisions?: RunDecision[];
    runningStep?: 'monitor' | 'review';
    reviewWorkspaceTarget?: Run['reviewWorkspaceTarget'];
    isRunEngineDriven?: boolean;
  },
): Promise<{ runId: string; resumedIds: string[]; cancelledCalls: RunCancelParams[] }> {
  const run = createRun({
    flowType: 'dev',
    mode: 'interactive',
    project: 'reconciling-continue',
    ticketOrPr: 'MANUAL-RECONCILING',
  });
  const decision = (options.decision ?? makeMonitorHandoffDecision)(run.id);
  updateRun(run.id, {
    status: 'reconciling',
    engineState: { generation: 3 },
    ...(options.reviewWorkspaceTarget
      ? { reviewWorkspaceTarget: options.reviewWorkspaceTarget }
      : {}),
    decisions: [decision, ...(options.extraDecisions ?? [])],
    steps: makeSteps(options.runningStep ?? 'monitor'),
  });
  t.after(async () => {
    updateRun(run.id, { status: 'done' });
    await deleteRun(run.id);
  });

  const resumedIds: string[] = [];
  const cancelledCalls: RunCancelParams[] = [];
  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    await runResolveDecision(
      {
        runId: run.id,
        decisionId: decision.id,
        actionId: options.actionId ?? 'continue',
      },
      () => {},
      {
        resumeRun: async (id) => {
          resumedIds.push(id);
        },
        cancelRun: async (cancelParams) => {
          cancelledCalls.push(cancelParams);
        },
        isRunEngineDriven: () => options.isRunEngineDriven ?? false,
      },
    );
    t.mock.timers.tick(1);
    await new Promise<void>((resolve) => setImmediate(resolve));
  } finally {
    t.mock.timers.reset();
  }
  return { runId: run.id, resumedIds, cancelledCalls };
}

test('resumes stranded reconciling run via run.resolveDecision when monitor handoff continues', async (t) => {
  const { runId, resumedIds, cancelledCalls } = await resolveReconcilingDecisionCase(t, {
    actionId: 'continue',
  });
  assert.deepEqual(resumedIds, [runId]);
  assert.deepEqual(cancelledCalls, []);
  const updated = getRun(runId)!;
  assert.equal(updated.status, 'created');
  assert.equal(updated.steps.find((s) => s.name === 'monitor')?.status, 'pending');
  assert.equal(updated.decisions[0]?.resolvedAction, 'continue');
});

test('cancels instead of restarting monitoring when handoff card resolves with abort after restart', async (t) => {
  const { runId, resumedIds, cancelledCalls } = await resolveReconcilingDecisionCase(t, {
    actionId: 'abort',
  });
  assert.deepEqual(resumedIds, []);
  assert.equal(cancelledCalls.length, 1);
  assert.equal(cancelledCalls[0]?.runId, runId);
  const updated = getRun(runId)!;
  assert.equal(updated.status, 'reconciling');
  assert.equal(updated.steps.find((s) => s.name === 'monitor')?.status, 'running');
  assert.equal(updated.decisions[0]?.resolvedAction, 'abort');
});

test('cancels instead of restarting when monitor_timeout resolves with abort after restart', async (t) => {
  const { runId, resumedIds, cancelledCalls } = await resolveReconcilingDecisionCase(t, {
    actionId: 'abort',
    decision: (id) => ({
      id: `timeout-${id}`,
      type: 'monitor_timeout',
      title: 'Monitor timeout',
      description: 'Run exceeded timeout',
      createdAt: '2026-12-18T10:00:00.000Z',
      actions: [
        { id: 'continue', label: 'Extend timeout', style: 'primary' },
        { id: 'abort', label: 'Abort Run', style: 'danger' },
      ],
    }),
  });
  assert.deepEqual(resumedIds, []);
  assert.equal(cancelledCalls.length, 1);
  assert.equal(cancelledCalls[0]?.runId, runId);
  assert.equal(getRun(runId)!.steps.find((s) => s.name === 'monitor')?.status, 'running');
});

test('does not auto-resume reconciling run when resolved decision is output-review', async (t) => {
  const run = createRun({
    flowType: 'dev',
    mode: 'interactive',
    project: 'reconciling-continue',
    ticketOrPr: 'MANUAL-RECONCILING-OUTPUT',
  });
  const decision: RunDecision = {
    id: `output-review-${run.id}`,
    type: 'engine_output_review',
    title: 'Output review',
    description: 'Advisory review acknowledgement.',
    createdAt: '2026-12-18T10:00:00.000Z',
    resolvedAt: '2026-12-18T10:05:00.000Z',
    resolvedAction: 'mark-reviewed',
    actions: [{ id: 'mark-reviewed', label: 'Mark reviewed', style: 'primary' }],
    payload: {
      kind: 'output-review',
      manifestDigest: 'sha256:test',
      reportPath: 'artifacts/report.md',
    },
  };
  updateRun(run.id, {
    status: 'reconciling',
    engineState: { generation: 3 },
    decisions: [decision],
    steps: makeSteps('monitor'),
  });
  t.after(async () => {
    updateRun(run.id, { status: 'done' });
    await deleteRun(run.id);
  });

  const resumedIds: string[] = [];
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    continueResolvedRunDecision(
      { runId: run.id, decisionId: decision.id, actionId: 'mark-reviewed' },
      () => {},
      {
        resumeRun: async (id) => {
          resumedIds.push(id);
        },
        isRunEngineDriven: () => false,
      },
      3,
    );
    t.mock.timers.tick(1);
    await new Promise<void>((resolve) => setImmediate(resolve));
  } finally {
    t.mock.timers.reset();
  }
  assert.deepEqual(resumedIds, []);
  assert.equal(getRun(run.id)!.status, 'reconciling');
});

test('does not auto-resume reconciling run when review step is running instead of monitor', async (t) => {
  const { runId, resumedIds, cancelledCalls } = await resolveReconcilingDecisionCase(t, {
    runningStep: 'review',
  });
  assert.deepEqual(resumedIds, []);
  assert.deepEqual(cancelledCalls, []);
  assert.equal(getRun(runId)!.status, 'reconciling');
});

test('does not auto-resume reconciling run when reviewWorkspaceTarget is set', async (t) => {
  const { runId, resumedIds, cancelledCalls } = await resolveReconcilingDecisionCase(t, {
    reviewWorkspaceTarget: { machine: 'macwork' },
  });
  assert.deepEqual(resumedIds, []);
  assert.deepEqual(cancelledCalls, []);
  assert.equal(getRun(runId)!.status, 'reconciling');
});

test('does not auto-resume or cancel reconciling run when isRunEngineDriven is true', async (t) => {
  const cont = await resolveReconcilingDecisionCase(t, {
    actionId: 'continue',
    isRunEngineDriven: true,
  });
  assert.deepEqual(cont.resumedIds, []);
  assert.deepEqual(cont.cancelledCalls, []);
  assert.equal(getRun(cont.runId)!.status, 'reconciling');

  const aborted = await resolveReconcilingDecisionCase(t, {
    actionId: 'abort',
    isRunEngineDriven: true,
  });
  assert.deepEqual(aborted.resumedIds, []);
  assert.deepEqual(aborted.cancelledCalls, []);
  assert.equal(getRun(aborted.runId)!.status, 'reconciling');
});

test('does not auto-resume reconciling run when another decision remains unresolved', async (t) => {
  const { runId, resumedIds, cancelledCalls } = await resolveReconcilingDecisionCase(t, {
    extraDecisions: [
      {
        id: 'still-open-1',
        type: 'monitor_interactive_handoff',
        title: 'Still waiting',
        description: 'Second unresolved monitor card.',
        createdAt: '2026-12-18T10:01:00.000Z',
        actions: [{ id: 'continue', label: 'Continue', style: 'primary' }],
      },
    ],
  });
  assert.deepEqual(resumedIds, []);
  assert.deepEqual(cancelledCalls, []);
  assert.equal(getRun(runId)!.status, 'reconciling');
});
