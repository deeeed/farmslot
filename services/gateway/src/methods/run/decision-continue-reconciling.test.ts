import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import type { Run, RunDecision, RunStep } from '@farmslot/protocol';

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
    resolvedAt: '2026-12-18T10:05:00.000Z',
    resolvedAction: 'continue',
    actions: [{ id: 'continue', label: 'Continue', style: 'primary' }],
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

async function runReconcilingContinuationCase(
  t: test.TestContext,
  options: {
    decision?: (runId: string) => RunDecision;
    extraDecisions?: RunDecision[];
    runningStep?: 'monitor' | 'review';
    reviewWorkspaceTarget?: Run['reviewWorkspaceTarget'];
    isRunEngineDriven?: boolean;
  },
): Promise<{ runId: string; resumedIds: string[] }> {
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
  t.mock.timers.enable({ apis: ['setTimeout'] });
  continueResolvedRunDecision(
    {
      runId: run.id,
      decisionId: decision.id,
      actionId: decision.resolvedAction ?? 'continue',
    },
    () => {},
    {
      resumeRun: async (id) => {
        resumedIds.push(id);
      },
      isRunEngineDriven: () => options.isRunEngineDriven ?? false,
    },
    3,
  );
  t.mock.timers.tick(1);
  await new Promise<void>((resolve) => setImmediate(resolve));
  return { runId: run.id, resumedIds };
}

test('resumes stranded reconciling run when monitor decision resolves with no live engine', async (t) => {
  const { runId, resumedIds } = await runReconcilingContinuationCase(t, {});
  assert.deepEqual(resumedIds, [runId]);
  const updated = getRun(runId)!;
  assert.equal(updated.status, 'created');
  assert.equal(updated.steps.find((s) => s.name === 'monitor')?.status, 'pending');
});

test('does not auto-resume reconciling run when resolved decision is output-review', async (t) => {
  const { runId, resumedIds } = await runReconcilingContinuationCase(t, {
    decision: (id) => ({
      id: `output-review-${id}`,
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
    }),
  });
  assert.deepEqual(resumedIds, []);
  assert.equal(getRun(runId)!.status, 'reconciling');
});

test('does not auto-resume reconciling run when review step is running instead of monitor', async (t) => {
  const { runId, resumedIds } = await runReconcilingContinuationCase(t, {
    runningStep: 'review',
  });
  assert.deepEqual(resumedIds, []);
  assert.equal(getRun(runId)!.status, 'reconciling');
});

test('does not auto-resume reconciling run when reviewWorkspaceTarget is set', async (t) => {
  const { runId, resumedIds } = await runReconcilingContinuationCase(t, {
    reviewWorkspaceTarget: { machine: 'macwork' },
  });
  assert.deepEqual(resumedIds, []);
  assert.equal(getRun(runId)!.status, 'reconciling');
});

test('does not auto-resume reconciling run when isRunEngineDriven is true', async (t) => {
  const { runId, resumedIds } = await runReconcilingContinuationCase(t, {
    isRunEngineDriven: true,
  });
  assert.deepEqual(resumedIds, []);
  assert.equal(getRun(runId)!.status, 'reconciling');
});

test('does not auto-resume reconciling run when another decision remains unresolved', async (t) => {
  const { runId, resumedIds } = await runReconcilingContinuationCase(t, {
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
  assert.equal(getRun(runId)!.status, 'reconciling');
});
