import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import {
  FLOW_STEPS,
  isCompletionPrerequisiteFailure,
  PipelineSteps as S,
  type Run,
} from '@farmslot/protocol';

import '../runtime/mock-pty.test-support.js';

import { GatewayMethodError } from '../core/method-error.js';

import { makeRun } from './test-fixtures.js';

let run: Run;
let kind: 'making-progress' | 'idle' | 'unproven';
let runWrites = 0;
mock.module('../runners/run-progress.js', {
  namedExports: {
    readRunProgress: async () => ({ kind, activeRole: 'primary' }),
    // The former path preserves the active pipeline status and causes the repro.
    runDecisionWaitingStatus: (current: Run) => current.status,
    decisionWaitingStatus: (current: Run) => current.status,
  },
});
mock.module('./post-dispatch-steps.js', {
  namedExports: {
    executeCompleteStep: async () => {
      throw new GatewayMethodError('RUN_GATE_NOT_READY', 'Evidence package unavailable');
    },
    executeHumanGateStep: async () => {
      throw new Error('Unexpected gate');
    },
    executeMonitorStep: async () => {
      throw new Error('Unexpected monitor');
    },
    executeReviewStep: async () => {
      throw new Error('Unexpected review');
    },
    holdInteractiveCompletionForOperator: () => {
      throw new Error('Unexpected hold');
    },
    isFlowTerminalStep: () => false,
    readyGateReviewSubjectMatches: () => false,
    persistedUpdateBranchNeedsReview: () => false,
    shouldSkipRetrospectiveAtComplete: () => false,
    baseReviewPolicy: () => {
      throw new Error('Unexpected policy');
    },
    holdSlotForPublicationGate: () => {
      throw new Error('Unexpected hold');
    },
    rerunReviewIfReviewedInputsChanged: () => {
      throw new Error('Unexpected review');
    },
  },
});
// What ./trial-completion-refusal.test.ts covers: whether a trial's evidence was kept.
let evidenceKept = false;
const trialRefusal = await import('./trial-completion-refusal.js');
mock.module('./trial-completion-refusal.js', {
  namedExports: {
    ...trialRefusal,
    trialEvidenceRetained: async () =>
      evidenceKept
        ? { capturedAt: 'now', manifestDigest: 'manifest', bundleDigest: 'bundle' }
        : undefined,
  },
});
const store = await import('../runs/store.js');
mock.module('../runs/store.js', {
  namedExports: {
    ...store,
    getRun: (id: string) => (run?.id === id ? run : undefined),
    updateRun: (_id: string, patch: Partial<Run>) => {
      runWrites++;
      return Object.assign(run, patch);
    },
    // ./refused-trial-settlement.test.ts drives the real durable write.
    updateRunDurably: async (_id: string, patch: Partial<Run>) => {
      runWrites++;
      return Object.assign(run, patch);
    },
    updateRunStep: (_id: string, name: string, patch: Partial<Run['steps'][number]>) =>
      Object.assign(run.steps.find((step) => step.name === name)!, patch),
  },
});
const { startRun } = await import('./orchestrator.js');
// A held result announces its decision through the gateway's broadcaster: loaded once, up front.
await import('../server.js');
const { runDeliveredResult } = await import('../run-completion/result-decision.js');

for (const observed of ['making-progress', 'idle', 'unproven'] as const) {
  test(`completion prerequisite refusal settles the stopped pipeline with ${observed} worker`, async () => {
    const steps = FLOW_STEPS['pr-complete'];
    run = makeRun({
      id: `completion-${observed}`,
      flowType: 'pr-complete',
      status: 'monitoring',
      slotId: null,
      engineState: { generation: 0 },
      steps: steps.map((name, index) => ({
        name,
        status: index < steps.indexOf(S.COMPLETE) ? 'done' : 'pending',
      })),
    });
    const context = {
      id: 'primary',
      role: 'primary' as const,
      label: 'Primary',
      status: 'working' as const,
      slotId: 'retained-slot',
      runId: run.id,
    };
    run.agentContexts = [context];
    kind = observed;
    await startRun(run.id);
    assert.equal(run.status, 'failed');
    assert.equal(
      isCompletionPrerequisiteFailure(run),
      true,
      'missing error details still retain ownership',
    );
    assert.equal(run.steps.find((step) => step.name === S.COMPLETE)?.status, 'failed');
    assert.ok(
      run.steps.slice(steps.indexOf(S.COMPLETE) + 1).every((step) => step.status === 'skipped'),
    );
    assert.equal(run.error, 'Evidence package unavailable');
    assert.equal(run.metrics.outcome, 'partial');
    assert.deepEqual(run.agentContexts, [context], 'no worker retirement on prerequisite refusal');
    run.slotId = 'retained-slot';
    const retained = structuredClone(run);
    const beforeWrites = runWrites;
    await startRun(run.id);
    assert.equal(runWrites, beforeWrites, 'direct engine re-entry cannot settle or clean up');
    assert.deepEqual(run, retained, 'retained failure, worker and slot are untouched');
  });
}

for (const historicalDoneFlags of [false, true]) {
  test(`unapproved publication retains review-fix and slot with historical done flags ${historicalDoneFlags}`, async () => {
    const steps = FLOW_STEPS.dev;
    run = makeRun({
      id: `unapproved-finalize-${historicalDoneFlags}`,
      flowType: 'dev',
      mode: 'autonomous',
      status: 'fixing',
      slotId: 'retained-publication-slot',
      engineState: { generation: 0, publishGate: { publicationStatus: 'not_published' } },
      decisions: [
        {
          id: 'continue-fix',
          type: 'engine_human_gate',
          title: 'Publication gate',
          description: '',
          actions: [],
          createdAt: '2026-10-14T16:00:00Z',
          resolvedAt: '2026-10-14T16:01:00Z',
          resolvedAction: 'continue-review-fix',
        },
      ],
      steps: steps.map((name, index) => ({
        name,
        status: historicalDoneFlags || index < steps.indexOf(S.FINALIZE) ? 'done' : 'pending',
      })),
    });
    const worker = {
      id: 'review-fix',
      role: 'review-fix' as const,
      label: 'Review fix',
      status: 'working' as const,
      slotId: run.slotId!,
      runId: run.id,
    };
    run.agentContexts = [worker];
    kind = 'making-progress';
    await startRun(run.id);
    assert.equal(run.status, 'failed');
    assert.equal(run.steps.find((step) => step.name === S.FINALIZE)?.status, 'failed');
    assert.equal(isCompletionPrerequisiteFailure(run), true);
    assert.equal(run.slotId, worker.slotId);
    assert.deepEqual(run.agentContexts, [worker], 'active repair cannot be retired');
    assert.equal(run.engineState?.publishGate?.publicationStatus, 'not_published');
    const retained = structuredClone(run);
    await startRun(run.id);
    assert.deepEqual(run, retained, 're-entry cannot turn a refused finalize into DONE or release');
  });
}

for (const kept of [true, false]) {
  test(`refused completion of a delivered trial ${kept ? 'fails without holding its slot' : 'keeps the hold when its evidence was not kept'}`, async (t) => {
    evidenceKept = kept;
    t.after(() => {
      evidenceKept = false;
    });
    const steps = FLOW_STEPS.dev;
    run = makeRun({
      id: `refused-trial-${kept}`,
      flowType: 'dev',
      mode: 'autonomous',
      status: 'monitoring',
      slotId: null,
      completionPolicy: 'artifact-only',
      engineState: { generation: 0 },
      steps: steps.map((name, index) => ({
        name,
        status: index < steps.indexOf(S.COMPLETE) ? 'done' : 'pending',
        ...(name === S.MONITOR
          ? {
              outputs: {
                workerSignal: { status: 'complete' },
                pushVerification: { verified: true },
              },
            }
          : {}),
      })),
    });
    Object.assign(run, {
      output: {
        capturedAt: 'now',
        manifestDigest: 'manifest',
        artifactManifest: [],
        artifactBundle: { storeId: 's', bundleDigest: 'bundle', taskKey: 't', manifestDigest: 'm' },
      },
    });
    assert.equal(runDeliveredResult(run), true, 'this result would otherwise wait for a person');
    kind = 'idle';
    await startRun(run.id);
    const refused = run.steps.find((step) => step.name === S.COMPLETE);
    assert.equal(refused?.status, 'failed');
    assert.equal(run.status, kept ? 'failed' : 'needs-decision');
    assert.equal(isCompletionPrerequisiteFailure(run), !kept);
    assert.deepEqual(Object.keys(refused?.outputs ?? {}), [
      kept ? 'trialCompletionRefusal' : 'gatePrerequisiteRefusal',
    ]);
    assert.equal(run.decisions.length, kept ? 0 : 1);
  });
}
