// ADR-065 Amendment 7: one person settles a held result through Send back,
// Accept or Close; cancel, restart and the named discard respect the hold.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, beforeEach, mock, test } from 'node:test';

import {
  FLOW_STEPS,
  isSuccessfulRun,
  pendingResultDecision,
  type PipelineStep,
  PipelineSteps as S,
  PUBLICATION_REVIEW_LAUNCH_REJECTION_CODES,
  type ResultDecisionPayload,
  type Run,
  type RunReplayStepParams,
  type RunStep,
  type SlotReleaseParams,
  type WorkerSignal,
} from '@farmslot/protocol';

import '../runtime/mock-pty.test-support.js';

import { recordedReviewRounds } from '../review/recorded-review-rounds.test-support.js';
import { makeRun } from '../run-engine/test-fixtures.js';

let run: Run;
let finalRetentions: string[] = [];
let finalRetentionError: Error | null = null;
let afterFinalRetention: (() => void) | null = null;
let slotEpoch = 7;
let settlementEvents: string[] = [];
let replays: RunReplayStepParams[] = [];
let releases: SlotReleaseParams[] = [];
/** COMPLETE may already have released the slot, so the named discard finds nothing to release. */
let slotStillOwned = true;
let idleReturns: string[] = [];
let starts: string[] = [];
let replayError: Error | null = null;
let onReplay: (() => void) | null = null;
let failPersist: string | null = null;
let slotOwner: string | undefined;
let delivery: 'confirmed' | 'queued' | 'unconfirmed' | 'not-attempted' = 'confirmed';
let beforeDelivery: (() => void) | undefined;
let afterDelivery: (() => void) | undefined;
let deliveryError: Error | undefined;
let feedback: Array<{
  key: string;
  text: string;
  contextId?: string;
  observeSince?: number;
  commandId?: string;
}> = [];
const priorSignal: WorkerSignal = {
  status: 'complete',
  outcome: 'success',
  timestamp: '2026-10-28T00:16:00.000Z',
  attemptId: 'retained-attempt',
};
let currentSignal = priorSignal;
const analyticsDir = mkdtempSync(path.join(tmpdir(), 'result-decision-analytics-'));
process.env.FARMSLOT_ANALYTICS_DIR = analyticsDir;
after(() => rmSync(analyticsDir, { recursive: true, force: true }));

const store = await import('../runs/store.js');
mock.module('../runs/store.js', {
  namedExports: {
    ...store,
    getRun: (id: string) => (run?.id === id ? run : undefined),
    getAllRuns: () => (run ? [run] : []),
    updateRun: (_id: string, patch: Partial<Run>) => Object.assign(run, patch),
    updateRunStep: (_id: string, name: string, patch: Partial<RunStep>) =>
      Object.assign(run.steps.find((step) => step.name === name)!, patch),
    persistRunNow: async (_run: Run, reason: string) => {
      if (failPersist === reason) throw new Error('disk full');
    },
  },
});
const output = await import('./output.js');
mock.module('./output.js', {
  namedExports: {
    ...output,
    retainFinalRunArtifacts: async (runId: string) => {
      settlementEvents.push('retain');
      finalRetentions.push(runId);
      if (finalRetentionError) throw finalRetentionError;
      afterFinalRetention?.();
      return 1;
    },
  },
});
mock.module('../server.js', { namedExports: { broadcastEvent: () => {} } });
const state = await import('../core/state.js');
mock.module('../core/state.js', {
  namedExports: {
    ...state,
    readSlotField: async () => slotOwner ?? run.id,
    readSlotRow: async () => ({ current_run_id: slotOwner ?? run.id, slot_epoch: slotEpoch }),
  },
});
const instructions = await import('../runners/operator-instruction.js');
const { OperatorInstructionNotAttemptedError } = instructions;
mock.module('../runners/operator-instruction.js', {
  namedExports: {
    ...instructions,
    deliverOperatorInstruction: async (
      _run: Run,
      key: string,
      text: string,
      observeSince?: number,
      contextId?: string,
      commandId?: string,
      beforeInput?: () => Promise<void>,
    ) => {
      beforeDelivery?.();
      feedback.push({ key, text, contextId, observeSince, commandId });
      if (deliveryError) throw deliveryError;
      if (delivery !== 'not-attempted') await beforeInput?.();
      afterDelivery?.();
      return delivery;
    },
  },
});
const monitor = await import('../run-engine/run-monitor.js');
mock.module('../run-engine/run-monitor.js', {
  namedExports: {
    ...monitor,
    probeWorkerSignalForRun: async () => ({
      ok: monitor.isWorkerSignalFreshForRun(run, currentSignal),
      code: monitor.isWorkerSignalFreshForRun(run, currentSignal) ? 'ready' : 'stale',
      message: 'Current retained worker signal',
      signal: currentSignal,
    }),
  },
});
const backlog = await import('../backlog/store.js');
mock.module('../backlog/store.js', {
  namedExports: { ...backlog, markBacklogRunObserved: async () => undefined },
});
const posture = await import('../run-engine/resource-posture.js');
mock.module('../run-engine/resource-posture.js', {
  namedExports: { ...posture, reconcileRunPosture: async () => ({ result: undefined }) },
});
const replay = await import('../methods/run/replay-step.js');
mock.module('../methods/run/replay-step.js', {
  namedExports: {
    ...replay,
    runReplayStep: async (params: RunReplayStepParams) => {
      replays.push(params);
      if (replayError) throw replayError;
      onReplay?.();
      return { run };
    },
    continuePRCompletionStep: async (
      runId: string,
      stepName: 'monitor' | 'review' | 'complete',
      _emit: (event: string, payload: unknown) => void,
      acknowledge: () => Promise<boolean>,
    ) => {
      if (!(await acknowledge())) return { run, continued: false };
      replays.push({ runId, stepName, triggeredBy: 'operator' });
      if (replayError) throw replayError;
      onReplay?.();
      return { run, continued: true };
    },
  },
});
const release = await import('../methods/slot/release.js');
mock.module('../methods/slot/release.js', {
  namedExports: {
    ...release,
    slotRelease: async (params: SlotReleaseParams) => {
      settlementEvents.push('release');
      releases.push(params);
      return { released: slotStillOwned };
    },
  },
});
const safeIdle = await import('../run-lifecycle/safe-idle-slot.js');
mock.module('../run-lifecycle/safe-idle-slot.js', {
  namedExports: {
    ...safeIdle,
    returnReleasedCheckoutToIdle: async (released: Run) => {
      idleReturns.push(released.id);
      return { kind: 'ready' as const };
    },
  },
});
const orchestrator = await import('../run-engine/orchestrator.js');
mock.module('../run-engine/orchestrator.js', {
  namedExports: {
    ...orchestrator,
    startRun: async (runId: string) => {
      starts.push(runId);
    },
  },
});

const {
  buildResultDecision,
  closeDiscardedResult,
  holdRunForResultDecision,
  resolveResultDecision,
  takeSendBackReview,
} = await import('./result-decision.js');
const {
  aggregateAnalytics,
  appendAnalyticsRecord,
  buildAnalyticsRecord,
  emitAnalyticsForTerminalRun,
  readAllAnalyticsRecords,
} = await import('../runs/analytics.js');
const { sendBackStaleReceiptOnce } = await import('./stale-receipt-send-back.js');
const { restartDisposition, representResultDecisions } = await import('../run-engine/recovery.js');
const { runCancelTransitionLocked } = await import('../methods/run/lifecycle-control.js');

beforeEach(() => {
  finalRetentions = [];
  finalRetentionError = null;
  afterFinalRetention = null;
  slotEpoch = 7;
  settlementEvents = [];
  failPersist = null;
  replayError = null;
  onReplay = null;
  replays = [];
  releases = [];
  slotStillOwned = true;
  idleReturns = [];
  starts = [];
  slotOwner = undefined;
  delivery = 'confirmed';
  beforeDelivery = undefined;
  afterDelivery = undefined;
  feedback = [];
  deliveryError = undefined;
  currentSignal = priorSignal;
});

const findings = [
  {
    file: 'src/features/perpetuals/queries/invalidate-live-trading-queries.ts',
    line: 31,
    description: 'No test covers the marginModeLock invalidation AC2 rests on.',
  },
];

function stepsAt(flowType: Run['flowType'], at: PipelineStep, outputs: RunStep['outputs']) {
  const steps = FLOW_STEPS[flowType];
  return steps.map(
    (name, index): RunStep => ({
      name,
      status: index < steps.indexOf(at) ? 'done' : name === at ? 'failed' : 'pending',
      ...(name === S.MONITOR
        ? {
            outputs: {
              workerSignal: { status: 'complete' },
              pushVerification: { verified: true },
            },
          }
        : name === at
          ? { outputs }
          : {}),
    }),
  );
}

/** 8cff6e80 held after REVIEW: 1/2 fix attempts, all review rounds spent. */
async function heldOpus(
  admissions = 5,
  verdict: 'issues' | 'blocked' = 'issues',
  issues = findings,
): Promise<Run> {
  run = makeRun({
    id: '8cff6e80-6b53-44a0-9834-9f0a44631aad',
    flowType: 'dev',
    mode: 'autonomous',
    lane: 'comparison',
    status: 'failed',
    slotId: null,
    completionPolicy: 'artifact-only',
    branch: 'feat/tat-4145-opus',
    engineState: { generation: 3 },
    steps: stepsAt('dev', S.REVIEW, {
      verdict,
      issues,
      retryCount: 1,
      maxRetries: 2,
      reviewId: 'pipeline-review-1',
      mode: 'cold',
      reviewSnapshot: { headSha: '3522954d1f0b7c1f2a6c0f9d6b1e0c5a7e2d9f10' },
    }),
  });
  run.output = {
    capturedAt: '2026-10-18T10:50:00.000Z',
    workerFinished: false,
    artifactManifest: [],
    manifestDigest: '9bbbd8fd',
    reportPath: 'artifacts/pr-description.md',
  };
  Object.assign(
    run,
    recordedReviewRounds(Array.from({ length: admissions }, (_, i) => `admission-${i}`)),
  );
  const decision = await buildResultDecision(run, 'review');
  Object.assign(run, { status: 'needs-decision', decisions: [decision] });
  return run;
}

/** 3e2f400a held after a refused QA COMPLETE, with its output review pending. */
async function heldQa(): Promise<Run> {
  run = makeRun({
    id: '3e2f400a-2e87-409e-92e6-2557c5dfbc8a',
    flowType: 'qa',
    mode: 'autonomous',
    lane: 'production',
    status: 'failed',
    slotId: 'macwork-mmt-1',
    completionPolicy: 'artifact-only',
    engineState: { generation: 5 },
    steps: stepsAt('qa', S.COMPLETE, {
      gatePrerequisiteRefusal: { readiness: { state: 'not-ready', reasons: [] } },
    }),
    decisions: [
      {
        id: 'output-review-1',
        type: 'engine_output_review',
        title: 'Review run output',
        description: 'Review the captured report',
        actions: [],
        createdAt: '2026-10-16T21:40:00.000Z',
        payload: { kind: 'output-review', manifestDigest: '22a45970', reportPath: 'report.html' },
      },
    ],
  });
  run.output = {
    capturedAt: '2026-10-16T21:40:00.000Z',
    workerFinished: true,
    artifactManifest: [],
    manifestDigest: '22a45970',
    reportPath: 'artifacts/report.html',
  };
  run.agentContexts = [
    {
      id: 'retained-worker',
      role: 'primary',
      label: 'Worker',
      status: 'idle',
      runId: run.id,
      slotId: 'macwork-mmt-1',
      runnerSessionId: 'retained-session',
      signalAttemptId: priorSignal.attemptId,
      signalFile: '.task/fixture/SIGNAL.json',
    },
  ];
  run.steps.find((step) => step.name === S.MONITOR)!.outputs = { workerSignal: priorSignal };
  run.steps.find((step) => step.name === S.COMPLETE)!.detail =
    'A declared deterministic check has no current passing receipt.';
  const decision = await buildResultDecision(run, 'complete');
  Object.assign(run, { status: 'needs-decision', decisions: [...run.decisions, decision] });
  return run;
}

const pending = () => pendingResultDecision(run)!;

test('Accept settles an artifact-only result as a success, with its written reason', async () => {
  await heldOpus();
  const decision = pending();
  const params = { runId: run.id, decisionId: decision.id, actionId: 'accept-result' };

  await assert.rejects(resolveResultDecision(params), /needs a written reason/);
  await resolveResultDecision({ ...params, reason: 'Finding is test coverage only' });

  assert.equal(run.status, 'done');
  assert.equal(run.error, undefined, 'an accepted result settles its stop reason');
  assert.equal(run.resultDecisionReceipt?.action, 'accept-result');
  assert.equal(run.resultDecisionReceipt?.reason, 'Finding is test coverage only');
  assert.deepEqual(run.resultDecisionReceipt?.delivered, {
    headSha: '3522954d1f0b7c1f2a6c0f9d6b1e0c5a7e2d9f10',
    branch: 'feat/tat-4145-opus',
  });
  assert.equal(run.decisions[0].resolvedAction, 'accept-result');
  assert.equal(isSuccessfulRun(run), true);
  await assert.rejects(resolveResultDecision(params), /no longer pending/);
});

test('Accept is refused for a held run, whose candidate only COMPLETE checks and freezes', async () => {
  await heldOpus();
  run.completionPolicy = 'hold-for-promotion';
  const decision = await buildResultDecision(run, 'review');
  Object.assign(run, { decisions: [decision] });
  assert(decision.payload?.kind === 'result-decision');
  const accept = decision.payload.actions.find((action) => action.id === 'accept-result');
  assert.equal(accept?.available, false);
  await assert.rejects(
    resolveResultDecision({
      runId: run.id,
      decisionId: decision.id,
      actionId: 'accept-result',
      reason: 'Good enough',
    }),
    /checks and freezes a held candidate/,
  );
  assert.equal(run.status, 'needs-decision');
});

test('Send back needs a review round and never grants one', async () => {
  await heldOpus();
  await assert.rejects(
    resolveResultDecision({ runId: run.id, decisionId: pending().id, actionId: 'send-back' }),
    /review rounds/,
  );
  assert.equal(run.status, 'needs-decision');
  assert.deepEqual(starts, []);
});

test('Send back after REVIEW resumes the fix loop from the recorded findings', async () => {
  await heldOpus(1);
  await resolveResultDecision({ runId: run.id, decisionId: pending().id, actionId: 'send-back' });

  assert.equal(run.status, 'reviewing');
  assert.equal(run.decisions[0].resolvedAction, 'send-back');
  assert.deepEqual(starts, [run.id]);
  const resumed = takeSendBackReview(run.id);
  assert.equal(resumed?.verdict, 'issues');
  assert.deepEqual(resumed?.issues, findings);
  assert.equal(resumed?.retryCount, 1);
  assert.equal(takeSendBackReview(run.id), undefined, 'read once');
});

test('Send back after REVIEW carries the operator note as the first finding for REVIEW-FIX', async () => {
  await heldOpus(1);
  await resolveResultDecision({
    runId: run.id,
    decisionId: pending().id,
    actionId: 'send-back',
    reason: ' Keep the retry bounded. ',
  });
  const resumed = takeSendBackReview(run.id);
  assert.deepEqual(resumed?.issues, [
    { file: 'Operator feedback', description: 'Keep the retry bounded.' },
    ...findings,
  ]);
});

test('Send back resumes retained findings from a blocked review without rewriting its outcome', async () => {
  await heldOpus(1, 'blocked');
  await resolveResultDecision({ runId: run.id, decisionId: pending().id, actionId: 'send-back' });
  assert.equal(run.status, 'reviewing');
  assert.deepEqual(starts, [run.id]);
  assert.equal(run.steps.find((step) => step.name === S.REVIEW)?.outputs?.verdict, 'blocked');
  const resumed = takeSendBackReview(run.id);
  assert.equal(resumed?.verdict, 'issues');
  assert.deepEqual(resumed?.issues, findings);
  assert.equal(resumed?.retryCount, 1);
  assert.equal(resumed?.reviewId, 'pipeline-review-1');
});

test('a blocked review without resumable findings keeps Close and disables Send back', async () => {
  await heldOpus(1, 'blocked', []);
  const card = pending().payload;
  assert(card?.kind === 'result-decision');
  assert.equal(card.actions.find((action) => action.id === 'send-back')?.available, false);
  assert.equal(card.actions.find((action) => action.id === 'close-result')?.available, true);
});

test('Close of a refused completion is the named discard and is not a success', async () => {
  await heldQa();
  await assert.rejects(
    resolveResultDecision({
      runId: run.id,
      decisionId: pending().id,
      actionId: 'accept-result',
      reason: 'ok',
    }),
    /cannot be accepted/,
  );
  await resolveResultDecision({
    runId: run.id,
    decisionId: pending().id,
    actionId: 'close-result',
  });

  assert.equal(run.status, 'done');
  assert.equal(run.resultDecisionReceipt?.action, 'close-result');
  assert.equal(run.decisions[0].resolvedAction, 'close-run', 'the output review closes with it');
  assert.equal(isSuccessfulRun(run), false);
  assert.deepEqual(releases, [
    { slotId: 'macwork-mmt-1', forceReset: true, expectedRunId: run.id },
  ]);
  assert.deepEqual(idleReturns, [], 'the release itself returned the slot');
});

test('Close retains final result artifacts before discarding the refused workspace', async () => {
  await heldQa();
  const delivered = structuredClone(pending().payload);
  await resolveResultDecision({
    runId: run.id,
    decisionId: pending().id,
    actionId: 'close-result',
  });
  assert.deepEqual(settlementEvents, ['retain', 'release']);
  assert.deepEqual(finalRetentions, [run.id]);
  const receiptDelivered = run.resultDecisionReceipt?.delivered;
  assert.ok(receiptDelivered && 'manifestDigest' in receiptDelivered);
  assert.ok(delivered?.kind === 'result-decision' && 'manifestDigest' in delivered.delivered);
  assert.equal(receiptDelivered.manifestDigest, delivered.delivered.manifestDigest);
});

test('failed final retention leaves the result pending and never releases its source', async () => {
  await heldQa();
  const id = pending().id;
  finalRetentionError = new Error('Final proof could not be retained');
  await assert.rejects(
    resolveResultDecision({ runId: run.id, decisionId: id, actionId: 'close-result' }),
    /Final proof could not be retained/,
  );
  assert.equal(run.status, 'needs-decision');
  assert.equal(pending().id, id);
  assert.deepEqual(releases, []);
  assert.equal(run.resultDecisionReceipt, undefined);
});

test('Close refuses an output review superseded while final retention waits', async () => {
  await heldQa();
  const original = structuredClone(run.output);
  afterFinalRetention = () => {
    const payload = pending().payload;
    const outputReviewId =
      payload?.kind === 'result-decision' ? payload.outputReviewDecisionId : undefined;
    run.decisions = run.decisions.map((decision) =>
      decision.id === outputReviewId
        ? { ...decision, resolvedAt: new Date().toISOString(), resolvedAction: 'superseded' }
        : decision,
    );
    assert.ok(run.output);
    run.output = { ...run.output, manifestDigest: 'refreshed-output' };
  };
  await assert.rejects(
    resolveResultDecision({ runId: run.id, decisionId: pending().id, actionId: 'close-result' }),
    /The output changed/,
  );
  assert.equal(run.status, 'needs-decision');
  assert.equal(run.resultDecisionReceipt, undefined);
  assert.deepEqual(releases, []);
  assert.notEqual(run.output?.manifestDigest, original?.manifestDigest);
});

test('closing an old result never acquires artifacts from a foreign slot owner', async () => {
  await heldQa();
  slotOwner = 'another-run';
  slotStillOwned = false;
  await resolveResultDecision({
    runId: run.id,
    decisionId: pending().id,
    actionId: 'close-result',
  });
  assert.deepEqual(finalRetentions, []);
});

for (const changed of ['owner', 'epoch'] as const) {
  test(`a ${changed} change during final acquisition refuses settlement before cleanup`, async () => {
    await heldQa();
    afterFinalRetention = () => {
      if (changed === 'owner') slotOwner = 'another-run';
      else slotEpoch++;
    };
    await assert.rejects(
      resolveResultDecision({ runId: run.id, decisionId: pending().id, actionId: 'close-result' }),
      /Slot ownership changed/,
    );
    assert.equal(run.status, 'needs-decision');
    assert.equal(run.resultDecisionReceipt, undefined);
    assert.deepEqual(releases, []);
  });
}

test('Close of a refused completion whose slot COMPLETE already released returns that checkout', async () => {
  await heldQa();
  slotStillOwned = false;
  await resolveResultDecision({
    runId: run.id,
    decisionId: pending().id,
    actionId: 'close-result',
  });
  assert.equal(releases.length, 1);
  assert.deepEqual(idleReturns, [run.id]);
});

test('Send back delivers the refusal to the retained worker and resumes only monitoring', async () => {
  await heldQa();
  const decisionId = pending().id;
  await resolveResultDecision({ runId: run.id, decisionId, actionId: 'send-back' });

  assert.deepEqual(replays, [{ runId: run.id, stepName: 'monitor', triggeredBy: 'operator' }]);
  assert.equal(feedback.length, 1);
  assert.equal(feedback[0].key, `completion-send-back:${decisionId}`);
  assert.equal(feedback[0].contextId, 'retained-worker');
  assert.match(feedback[0].text, /A declared deterministic check has no current passing receipt/);
  assert.match(feedback[0].text, /new terminal signal/);
  assert.match(feedback[0].text, /\.task\/fixture\/SIGNAL.json/);
  assert.deepEqual(
    run.steps.find((step) => step.name === S.DISPATCH)?.outputs?.completionSendBackSignal,
    priorSignal,
  );
  assert.deepEqual(starts, [], 'COMPLETE is never started by the decision handler');
});

for (const stoppedAt of ['complete', 'finalize'] as const) {
  test(`a reattached publishing worker receives its exact ${stoppedAt} video refusal and note`, async () => {
    await heldQa();
    const refusal = 'Declared video is outside the selected recipe attempt.';
    run.flowType = 'dev';
    run.transport = 'tmux';
    run.completionPolicy = undefined;
    run.steps = stepsAt('dev', stoppedAt, {});
    run.steps.find((step) => step.name === stoppedAt)!.detail = refusal;
    run.agentContexts![0].role = 'dev';
    run.decisions = [await buildResultDecision(run, stoppedAt)];
    const generation = run.engineState!.generation!;
    await resolveResultDecision({
      runId: run.id,
      decisionId: pending().id,
      actionId: 'send-back',
      reason: 'Keep the accepted evidence and fix this declaration.',
    });
    assert.match(feedback[0].text, /Declared video is outside the selected recipe attempt/);
    assert.match(feedback[0].text, /Operator feedback: Keep the accepted evidence/);
    assert.equal(feedback[0].contextId, 'retained-worker');
    assert.equal(run.agentContexts![0].runnerSessionId, 'retained-session');
    assert.equal(run.engineState!.generation, generation + 1);
    assert.deepEqual(replays, [{ runId: run.id, stepName: 'monitor', triggeredBy: 'operator' }]);
  });
}

// Only an unattempted delivery leaves the old refusal true. This case keeps that
// behaviour: nothing reached the worker, so the decision it answers stays.
test('completion feedback not-attempted keeps a pending decision and never replays', async () => {
  await heldQa();
  delivery = 'not-attempted';
  await assert.rejects(
    resolveResultDecision({ runId: run.id, decisionId: pending().id, actionId: 'send-back' }),
    /delivery is not-attempted/,
  );
  assert.equal(run.status, 'needs-decision');
  assert.ok(pending());
  assert.deepEqual(replays, []);
  const intent = run.steps.find((step) => step.name === S.DISPATCH)?.outputs
    ?.completionSendBackDelivery;
  assert.ok(intent && typeof intent === 'object' && 'confirmed' in intent);
  assert.equal(intent.confirmed, false);
});

// Run 1ad82ba1 (deeeed/audiolab#526), from the lead's brief: the send-back RPC
// answered "delivery is unconfirmed" although the worker pane had the message
// and acted on it. 6 s later the engine re-presented the SAME stale refusal
// (android-010746 vs ios-011000) because the catch re-held the run on the old
// reason, and since monitoring never resumed, the corrected signal the worker
// wrote 7 minutes later was never read — monitor lastPollAt stayed at 17:16Z.
// The lead recovered it with `run.replayStep monitor`, which is exactly what the
// engine should have done itself.
//
// This changes a contract two of the three outcomes above used to pin: an
// instruction that was handed over cannot be un-sent, so the engine waits for
// the worker instead of re-raising what the worker is already fixing.
// Codex r5 and Grok r5, same finding: a native `queued` command has NOT been
// submitted — the host holds it until the running turn ends — so resuming the
// monitor there lets the running turn's signal end the step while the queued
// correction runs unwatched, which is 1ad82ba1 again from the other side. Only
// `unconfirmed` (a tmux composer took the text, acceptance unobserved) resumes.
test('completion feedback queued keeps its card, because the host has not submitted it', async () => {
  await heldQa();
  delivery = 'queued';
  await assert.rejects(
    resolveResultDecision({ runId: run.id, decisionId: pending().id, actionId: 'send-back' }),
    /delivery is queued/,
  );
  assert.equal(run.status, 'needs-decision');
  assert.ok(pending(), 'the card stays: nothing has reached the worker yet');
  assert.deepEqual(replays, [], 'and monitoring must not resume onto the running turn');
});

for (const outcome of ['unconfirmed'] as const) {
  test(`completion feedback ${outcome} resumes monitoring instead of re-raising the refusal`, async () => {
    await heldQa();
    const answered = pending().id;
    delivery = outcome;
    await assert.rejects(
      resolveResultDecision({ runId: run.id, decisionId: answered, actionId: 'send-back' }),
      new RegExp(`delivery is ${outcome}`),
    );

    assert.deepEqual(
      replays,
      [{ runId: run.id, stepName: 'monitor', triggeredBy: 'operator' }],
      'monitoring must resume, or the worker’s next signal is never read',
    );
    const stale = run.decisions.find(
      (decision) =>
        !decision.resolvedAt &&
        decision.id !== answered &&
        decision.type === 'engine_result_decision',
    );
    assert.equal(
      stale,
      undefined,
      `the stale refusal must not come back as a new decision: ${JSON.stringify(stale?.description)}`,
    );
    const intent = run.steps.find((step) => step.name === S.DISPATCH)?.outputs
      ?.completionSendBackDelivery;
    assert.ok(intent && typeof intent === 'object' && 'confirmed' in intent);
    assert.equal(intent.confirmed, false, 'and the delivery is still recorded as unconfirmed');
  });
}

test('a failed replay and restart reuse confirmed feedback without rejecting its saved signal', async () => {
  await heldQa();
  replayError = new Error('Frozen contract temporarily unavailable');
  await assert.rejects(
    resolveResultDecision({ runId: run.id, decisionId: pending().id, actionId: 'send-back' }),
    /Frozen contract/,
  );
  const first = feedback[0];
  const dispatch = run.steps.find((step) => step.name === S.DISPATCH)!;
  dispatch.outputs = JSON.parse(JSON.stringify(dispatch.outputs));
  await representResultDecisions([run]);
  replayError = null;
  await resolveResultDecision({ runId: run.id, decisionId: pending().id, actionId: 'send-back' });
  assert.equal(feedback.length, 1, 'Confirmed feedback must not be sent twice');
  assert.equal(feedback[0].key, first.key);
  assert.equal(replays.length, 2);
  assert.equal(replays[1].stepName, 'monitor');
});

test('uncertain native delivery keeps its command and observes the original acceptance window', async () => {
  await heldQa();
  run.transport = 'native';
  deliveryError = new Error('Native resume acknowledgement timed out');
  await assert.rejects(
    resolveResultDecision({
      runId: run.id,
      decisionId: pending().id,
      actionId: 'send-back',
      reason: 'Keep accepted evidence.',
    }),
    /acknowledgement timed out/,
  );
  deliveryError = undefined;
  await resolveResultDecision({ runId: run.id, decisionId: pending().id, actionId: 'send-back' });
  assert.equal(feedback.length, 2);
  assert.equal(feedback[1].key, feedback[0].key);
  assert.equal(feedback[1].text, feedback[0].text);
  assert.equal(feedback[1].commandId, feedback[0].commandId);
  assert.equal(feedback[0].observeSince, undefined);
  assert.equal(typeof feedback[1].observeSince, 'number');
  assert.equal(replays.length, 1);
});

test('a queued instruction can continue on its next signal without moving the original floor', async () => {
  await heldQa();
  delivery = 'queued';
  await assert.rejects(
    resolveResultDecision({ runId: run.id, decisionId: pending().id, actionId: 'send-back' }),
    /delivery is queued/,
  );
  currentSignal = { ...priorSignal, timestamp: '2026-10-28T00:16:01.000Z' };
  delivery = 'confirmed';
  await resolveResultDecision({ runId: run.id, decisionId: pending().id, actionId: 'send-back' });
  assert.equal(feedback[1].key, feedback[0].key);
  assert.deepEqual(
    run.steps.find((step) => step.name === S.DISPATCH)?.outputs?.completionSendBackSignal,
    priorSignal,
  );
  assert.equal(monitor.isWorkerSignalFreshForRun(run, currentSignal), true);
});

test('a later consumed worker signal starts a new feedback operation for another refusal', async () => {
  await heldQa();
  await resolveResultDecision({ runId: run.id, decisionId: pending().id, actionId: 'send-back' });
  currentSignal = { ...priorSignal, timestamp: '2026-10-28T00:16:01.000Z' };
  run.steps.find((step) => step.name === S.MONITOR)!.outputs = { workerSignal: currentSignal };
  await holdRunForResultDecision(run.id, 'complete', 'Completion refused again');
  await resolveResultDecision({ runId: run.id, decisionId: pending().id, actionId: 'send-back' });
  assert.equal(feedback.length, 2);
  assert.notEqual(feedback[1].key, feedback[0].key);
});

test('an unrecorded delivery confirmation reconciles its original intent on retry', async () => {
  await heldQa();
  failPersist = 'completion feedback delivered';
  await assert.rejects(
    resolveResultDecision({ runId: run.id, decisionId: pending().id, actionId: 'send-back' }),
    /disk full/,
  );
  failPersist = null;
  await resolveResultDecision({ runId: run.id, decisionId: pending().id, actionId: 'send-back' });
  assert.equal(feedback[1].key, feedback[0].key);
  assert.equal(typeof feedback[1].observeSince, 'number');
  assert.equal(replays.length, 1);
});

test('a definitely untouched delivery retries its original command as a new send', async () => {
  await heldQa();
  delivery = 'not-attempted';
  await assert.rejects(
    resolveResultDecision({ runId: run.id, decisionId: pending().id, actionId: 'send-back' }),
    /not-attempted/,
  );
  delivery = 'confirmed';
  await resolveResultDecision({ runId: run.id, decisionId: pending().id, actionId: 'send-back' });
  assert.equal(feedback[1].key, feedback[0].key);
  assert.equal(feedback[1].observeSince, undefined);
});

test('completion send-back refuses a foreign slot before delivering feedback', async () => {
  await heldQa();
  slotOwner = 'successor-run';
  await assert.rejects(
    resolveResultDecision({ runId: run.id, decisionId: pending().id, actionId: 'send-back' }),
    /no longer owns its slot/,
  );
  assert.deepEqual(feedback, []);
  assert.deepEqual(replays, []);
  assert.equal(run.status, 'needs-decision');
});

test('a cancel during feedback delivery cannot replay or revive the run', async () => {
  await heldQa();
  afterDelivery = () => Object.assign(run, { status: 'cancelled' });
  await assert.rejects(
    resolveResultDecision({ runId: run.id, decisionId: pending().id, actionId: 'send-back' }),
    /lost its retained worker or run generation/,
  );
  assert.equal(run.status, 'cancelled');
  assert.deepEqual(replays, []);
});

test('an unrecorded signal baseline cannot start monitoring or change freshness', async () => {
  await heldQa();
  failPersist = 'completion send-back signal baseline';
  await assert.rejects(
    resolveResultDecision({ runId: run.id, decisionId: pending().id, actionId: 'send-back' }),
    /disk full/,
  );
  assert.equal(run.status, 'needs-decision');
  assert.ok(pending());
  assert.deepEqual(replays, []);
  assert.equal(run.steps.find((step) => step.name === S.DISPATCH)?.outputs, undefined);
});

test('an action on a replaced output snapshot is refused and the decision re-presented', async () => {
  await heldQa();
  const stale = pending();
  // A recapture with changed bytes replaced the output review.
  run.decisions[0] = {
    ...run.decisions[0],
    resolvedAt: new Date().toISOString(),
    resolvedAction: 'superseded',
  };
  run.decisions.push({
    ...run.decisions[0],
    id: 'output-review-2',
    resolvedAt: undefined,
    resolvedAction: undefined,
  });

  await assert.rejects(
    resolveResultDecision({ runId: run.id, decisionId: stale.id, actionId: 'close-result' }),
    /output changed/,
  );
  assert.equal(run.status, 'needs-decision');
  assert.equal(
    stale.resolvedAction ?? run.decisions.find((d) => d.id === stale.id)?.resolvedAction,
    'superseded',
  );
  assert.equal(
    (pending().payload as ResultDecisionPayload).outputReviewDecisionId,
    'output-review-2',
  );
});

test('cancel refuses a held run and names its actions', async () => {
  await heldOpus();
  await assert.rejects(
    runCancelTransitionLocked({ runId: run.id }),
    /waits for a result decision. Send it back, accept or close it/,
  );
  assert.equal(run.status, 'needs-decision');
});

test('the named discard of a held run performs Close', async () => {
  await heldQa();
  await closeDiscardedResult(run.id);

  assert.equal(run.status, 'done');
  assert.equal(run.resultDecisionReceipt?.action, 'close-result');
  assert.deepEqual(releases, [], 'the discard already released the workspace');
});

test('restart re-presents a held decision and re-projects a delivered refused completion', async () => {
  await heldOpus();
  assert.equal(restartDisposition(run), 'present-decision');
  const first = pending().id;
  await representResultDecisions([run]);
  assert.equal(run.status, 'needs-decision');
  assert.notEqual(pending().id, first, 'the decision is re-presented, never resumed');

  await heldQa();
  Object.assign(run, { status: 'failed', decisions: [run.decisions[0]] });
  assert.equal(restartDisposition(run), 'present-decision');
  await representResultDecisions([run]);
  assert.equal(run.status, 'needs-decision');
  assert.equal((pending().payload as ResultDecisionPayload).stoppedAt, 'complete');
  assert.equal(restartDisposition({ ...run, status: 'monitoring' }), 'recover');
});

test('a run held again keeps exactly one pending decision', async () => {
  await heldQa();
  const first = pending().id;
  await holdRunForResultDecision(run.id, 'complete', 'COMPLETE was refused again');

  const open = run.decisions.filter(
    (entry) => entry.payload?.kind === 'result-decision' && !entry.resolvedAt,
  );
  assert.equal(open.length, 1);
  assert.notEqual(open[0].id, first);
  assert.equal(run.decisions.find((entry) => entry.id === first)?.resolvedAction, 'superseded');
});

test('a refused completion replay leaves the run held with a fresh decision', async () => {
  await heldQa();
  const first = pending().id;
  replayError = new Error('Slot is no longer reclaimable');

  await assert.rejects(
    resolveResultDecision({ runId: run.id, decisionId: first, actionId: 'send-back' }),
    /no longer reclaimable/,
  );
  assert.equal(run.status, 'needs-decision');
  assert.ok(pending(), 'Close and the named discard still have a decision to act on');
  assert.notEqual(pending().id, first);
});

test('settling a REVIEW hold skips the steps that never ran', async () => {
  await heldOpus();
  await resolveResultDecision({
    runId: run.id,
    decisionId: pending().id,
    actionId: 'close-result',
  });

  assert.equal(run.steps.find((step) => step.name === S.COMPLETE)?.status, 'skipped');
  assert.equal(
    run.steps.some((step) => step.status === 'pending'),
    false,
  );
});

test('a held run is not a failure in analytics, even after a failed record', async () => {
  await heldQa();
  const failed = buildAnalyticsRecord({ ...run, status: 'failed' });
  assert.equal(failed.failedStep, S.COMPLETE, 'the restart re-projects this earlier record');
  const held = buildAnalyticsRecord(run);
  assert.equal(held.failedStep, null);
  assert.equal(held.failureReason, null);

  const result = aggregateAnalytics([failed, held], {}, '2026-10-19T00:00:00.000Z');
  assert.deepEqual(result.failureByStep, {});
  assert.deepEqual(result.failureByReason, {});
});

test('restart re-projection replaces the failure record, and the next result is recorded', async () => {
  await heldQa();
  // 3e2f400a as main left it: failed, its failure record already written.
  Object.assign(run, {
    status: 'failed',
    decisions: [run.decisions[0]],
    analyticsEmittedAt: '2026-10-17T01:21:00.000Z',
  });
  await appendAnalyticsRecord(buildAnalyticsRecord(run));
  const at = '2026-10-19T00:00:00.000Z';

  await representResultDecisions([run]);

  assert.equal(run.status, 'needs-decision');
  assert.equal(run.analyticsEmittedAt, undefined);
  let { records } = await readAllAnalyticsRecords();
  assert.deepEqual(aggregateAnalytics(records, {}, at).failureByStep, {});

  // The monitor double models the later worker completion for this analytics check.
  onReplay = () =>
    Object.assign(run, { status: 'done', metrics: { ...run.metrics, outcome: 'success' } });
  await resolveResultDecision({ runId: run.id, decisionId: pending().id, actionId: 'send-back' });
  const emitted = emitAnalyticsForTerminalRun(run);
  assert.ok(emitted, 'the terminal record is emitted again');
  await emitted;

  ({ records } = await readAllAnalyticsRecords());
  const result = aggregateAnalytics(records, {}, at);
  assert.deepEqual(result.byStatus, { done: 1 });
  assert.equal(isSuccessfulRun(run), true);
});

test('the decision states why the run stopped in one line', async () => {
  await heldOpus();
  assert.equal(
    pending().payload.reason,
    'Review found 1 issue (1 major) after 1/2 fix attempts. Automatic fixing stopped before the fix rounds were spent.',
  );
  await heldQa();
  assert.equal(
    pending().payload.reason,
    'A declared deterministic check has no current passing receipt.',
  );
});

// 961d55d3 (TAT-4769): the no-verdict cap stopped automatic reviews before a fix round
// was spent, and the run said "fix attempts exhausted". Send back is only an informed
// click when the decision says which stop it was and what is still open.
test('961d55d3: the decision tells a no-verdict cap stop from spent fix rounds', async () => {
  const severe = [
    { ...findings[0]!, severity: 'blocker' as const },
    { file: 'b.ts', line: 2, description: 'No test covers the fix.', severity: 'major' as const },
    { file: 'c.ts', line: 3, description: 'Typo.', severity: 'nit' as const },
  ];
  const cap =
    '3/3 reviewer attempts ended without a verdict, so automatic reviews stopped. Request a review to retry. Last: timeout';
  await heldOpus(5, 'issues', severe);
  const review = run.steps.find((step) => step.name === S.REVIEW)!;
  review.outputs = { ...review.outputs, retryCount: 0, reason: cap, maxRetriesExhausted: false };
  run.decisions = [await buildResultDecision(run, 'review')];
  assert.equal(
    pending().payload.reason,
    `Review found 3 issues (1 blocker, 1 major, 1 nit) after 0/2 fix attempts. Automatic reviews stopped before the fix rounds were spent: ${cap}`,
  );
  assert.deepEqual(pending().payload.findings, severe);
  review.outputs = {
    ...review.outputs,
    retryCount: 2,
    reason: undefined,
    maxRetriesExhausted: true,
  };
  run.decisions = [await buildResultDecision(run, 'review')];
  assert.equal(
    pending().payload.reason,
    'Review found 3 issues (1 blocker, 1 major, 1 nit) after 2/2 fix attempts. The fix rounds are spent.',
  );
  const budget = 'All 5 review rounds are spent.';
  review.outputs = { ...review.outputs, retryCount: 1, reason: budget, maxRetriesExhausted: true };
  run.decisions = [await buildResultDecision(run, 'review')];
  assert.equal(
    pending().payload.reason,
    `Review found 3 issues (1 blocker, 1 major, 1 nit) after 1/2 fix attempts. The review rounds are spent: ${budget}`,
  );
  review.outputs = { ...review.outputs, retryCount: 0, maxRetries: 0, reason: undefined };
  run.decisions = [await buildResultDecision(run, 'review')];
  assert.equal(
    pending().payload.reason,
    'Review found 3 issues (1 blocker, 1 major, 1 nit) after 0/0 fix attempts. Automatic fix rounds are off for this run.',
  );
});

test('restart holds again a run a cut-short completion send-back left without a decision', async () => {
  await heldQa();
  Object.assign(run, {
    decisions: run.decisions.map((entry) =>
      entry.payload?.kind === 'result-decision'
        ? { ...entry, resolvedAt: '2026-10-19T00:00:00.000Z', resolvedAction: 'send-back' }
        : entry,
    ),
  });
  assert.equal(pending(), undefined);

  await representResultDecisions([run]);

  assert.equal(run.status, 'needs-decision');
  assert.equal(pending().payload.stoppedAt, 'complete');
});

const trialEvidence = { capturedAt: 'now', manifestDigest: 'manifest', bundleDigest: 'bundle' };

/** The QA hold refused only for a stale receipt, held for the engine's own send-back. */
async function heldForStaleReceipt(): Promise<void> {
  await heldQa();
  run.steps.find((step) => step.name === S.COMPLETE)!.outputs = {
    gatePrerequisiteRefusal: {
      reasons: [
        {
          code: 'deterministic-stale',
          prerequisite: 'deterministic',
          message: 'Step 4 is stale.',
          actionId: 'hold',
        },
      ],
    },
  };
  await holdRunForResultDecision(run.id, 'complete', 'COMPLETE was refused', {
    staleReceiptHold: { evidence: trialEvidence },
  });
}

const outcomes: Array<{
  name: string;
  arrange: () => void;
  outcome: 'sent' | 'unsent' | 'uncertain';
}> = [
  { name: 'confirmed and monitoring resumed', arrange: () => {}, outcome: 'sent' },
  {
    name: 'unacknowledged and monitoring resumed',
    arrange: () => (delivery = 'unconfirmed'),
    outcome: 'sent',
  },
  {
    name: 'refused because the pane is gone',
    arrange: () => (deliveryError = new OperatorInstructionNotAttemptedError('pane is gone')),
    outcome: 'unsent',
  },
  {
    name: 'left untyped by a held composer',
    arrange: () => (delivery = 'not-attempted'),
    outcome: 'unsent',
  },
  {
    name: 'unacknowledged and monitoring did not resume',
    arrange: () => {
      delivery = 'unconfirmed';
      replayError = new Error('monitor unavailable');
    },
    outcome: 'uncertain',
  },
  {
    name: 'confirmed and monitoring did not resume',
    arrange: () => (replayError = new Error('monitor unavailable')),
    outcome: 'uncertain',
  },
  {
    name: 'queued by the worker host',
    arrange: () => (delivery = 'queued'),
    outcome: 'uncertain',
  },
];
for (const { name, arrange, outcome } of outcomes)
  test(`an automatic send-back ${name} is ${outcome}`, async () => {
    await heldForStaleReceipt();
    arrange();
    assert.equal(await sendBackStaleReceiptOnce(run.id), outcome);
    assert.equal(feedback.length, 1);
    if (outcome !== 'sent') {
      assert.ok(pending(), 'held again');
      assert.deepEqual(run.engineState?.staleReceiptHold, { evidence: trialEvidence });
    }
  });

for (const acknowledged of [true, false])
  test(`a restart after ${acknowledged ? 'acknowledged' : 'unsent'} feedback ${acknowledged ? 'only resumes monitoring' : 'sends it once'}`, async () => {
    await heldForStaleReceipt();
    if (acknowledged) replayError = new Error('gateway stopped');
    else deliveryError = new OperatorInstructionNotAttemptedError('gateway stopped');
    // The re-hold is what the stopped gateway never wrote.
    failPersist = 'held for a result decision';
    await sendBackStaleReceiptOnce(run.id);
    failPersist = null;
    replayError = null;
    deliveryError = undefined;
    run = JSON.parse(JSON.stringify(run));
    assert.equal(pending(), undefined);
    assert.equal(restartDisposition(run), 'resume-send-back');
    const typed = feedback.length;
    replays = [];

    assert.equal(await sendBackStaleReceiptOnce(run.id), 'sent');

    assert.equal(feedback.length - typed, acknowledged ? 0 : 1);
    assert.equal(feedback.at(-1)!.key, feedback[0].key, 'the same instruction');
    assert.match(feedback.at(-1)!.text, /Step 4 is stale\./);
    assert.deepEqual(replays, [{ runId: run.id, stepName: 'monitor', triggeredBy: 'operator' }]);
  });

test('a send-back whose replay and re-hold both fail reports both', async () => {
  await heldQa();
  replayError = new Error('Slot is no longer reclaimable');
  failPersist = 'held for a result decision';

  await assert.rejects(
    resolveResultDecision({ runId: run.id, decisionId: pending().id, actionId: 'send-back' }),
    (error: unknown) =>
      error instanceof AggregateError &&
      /no longer reclaimable\. The run could not be held again: disk full/.test(error.message),
  );
  assert.equal(run.status, 'needs-decision');
});

test('a re-projected run with no earlier record appends nothing', async () => {
  await heldQa();
  Object.assign(run, { id: 'no-record-run', status: 'failed', decisions: [run.decisions[0]] });
  const before = (await readAllAnalyticsRecords()).records.length;

  await representResultDecisions([run]);

  assert.equal(run.status, 'needs-decision');
  assert.equal((await readAllAnalyticsRecords()).records.length, before);
});

test('a review whose fix never reached the worker says why in its decision', async () => {
  // TAT-4006 7721a02b: the worker's runner was out of quota when the fix was due.
  const quota =
    'Runner out of quota: grok hit a usage/rate limit — the composer will not accept prompts until the limit resets. Fix delivery and the relaunch stopped (REVIEW-FIX.md).';
  await heldOpus();
  const review = run.steps.find((step) => step.name === S.REVIEW)!;
  // Production sets both: the undelivered fix is the cause, not an automatic-review stop.
  review.outputs = {
    ...review.outputs,
    reason: `fix-delivery-unavailable: ${quota}`,
    fixDeliveryFailure: quota,
  };
  run.decisions = [await buildResultDecision(run, 'review')];
  assert.equal(
    pending().payload.reason,
    `Review found 1 issue (1 major) after 1/2 fix attempts. The fix was not delivered: ${quota}`,
  );
});

test('Send back resumes a recovered undelivered fix from the original reviewed head without output capture', async () => {
  await heldOpus(1);
  const originalSnapshot = {
    source: 'local-git' as const,
    headSha: '3522954d1f0b7c1f2a6c0f9d6b1e0c5a7e2d9f10',
    capturedAt: '2026-10-29T19:01:00Z',
  };
  run.steps.find((step) => step.name === S.REVIEW)!.outputs!.reviewSnapshot = originalSnapshot;
  run.output = undefined;
  const { undeliveredReviewFixResult } = await import('../review/orchestrator.js');
  const recovered = await undeliveredReviewFixResult({
    result: { verdict: 'blocked', issues: findings, reviewId: 'pipeline-review-1' },
    reason: 'Recovered fix prompt remained unconfirmed',
    run,
    attempts: [],
    retryCount: 1,
    maxRetries: 2,
    start: Date.now(),
  });
  run.steps.find((step) => step.name === S.REVIEW)!.outputs = { ...recovered };
  run.decisions = [await buildResultDecision(run, 'review')];
  const delivered = pending().payload.delivered;
  assert.ok('headSha' in delivered);
  assert.equal(delivered.headSha, originalSnapshot.headSha);
  assert.ok(pending().payload.actions.find((action) => action.id === 'send-back')?.available);
  await resolveResultDecision({ runId: run.id, decisionId: pending().id, actionId: 'send-back' });
  const resumed = takeSendBackReview(run.id);
  assert.equal(resumed?.verdict, 'issues');
  assert.deepEqual(resumed?.issues, findings);
  assert.deepEqual(resumed?.reviewSnapshot, originalSnapshot);
  assert.equal(resumed?.feedbackSent, false);
  assert.deepEqual(starts, [run.id]);
  assert.deepEqual(releases, []);
});

async function heldBudgetResult(): Promise<Run> {
  await heldOpus();
  run.completionPolicy = undefined;
  run.slotId = 'retained-budget-slot';
  run.steps.find((step) => step.name === S.REVIEW)!.outputs = {
    reviewLaunchRejection: {
      code: PUBLICATION_REVIEW_LAUNCH_REJECTION_CODES.roundLimitReached,
      message: 'The five review rounds are spent.',
      userAction: 'Wait for the operator.',
      rejectedAt: '2026-11-06T14:28:18Z',
    },
  };
  run.decisions = [await buildResultDecision(run, 'review')];
  return run;
}

test('a budget hold accepts an explicitly reasoned result without publishing', async () => {
  await heldBudgetResult();
  const decisionId = pending().id;
  await assert.rejects(
    resolveResultDecision({ runId: run.id, decisionId, actionId: 'accept-result' }),
    /written reason/,
  );
  assert.equal(run.status, 'needs-decision');
  assert.equal(run.slotId, 'retained-budget-slot');
  assert.deepEqual(releases, []);
  await resolveResultDecision(
    {
      runId: run.id,
      decisionId,
      actionId: 'accept-result',
      reason: 'Accept this scoped result without publishing it.',
    },
    { releaseSlot: false },
  );
  assert.equal(run.status, 'done');
  assert.equal(run.resultDecisionReceipt?.action, 'accept-result');
  assert.equal(run.output?.closedAt !== undefined, true);
  assert.equal(run.engineState?.publishGate?.publicationStatus, undefined);
  assert.deepEqual(starts, []);
});

test('an extended admission-only budget hold resumes review without inventing prior findings', async () => {
  await heldBudgetResult();
  await assert.rejects(
    resolveResultDecision({ runId: run.id, decisionId: pending().id, actionId: 'send-back' }),
    /review rounds/,
  );
  // The real grant/ownership RPC is covered separately; this action reads its persisted receipt.
  run.reviewBudgetExtensions = [
    {
      runId: run.id,
      requestId: 'budget-hold-extension',
      previousLimit: 5,
      limit: 6,
      headSha: 'a'.repeat(40),
      scopeBrief: 'One scoped review.',
      project: run.project,
      branch: run.branch!,
      principalId: 'fixture-lead',
      principalSubject: { type: 'service', displayName: 'Fixture lead' },
      approvedAt: '2026-11-06T14:30:00Z',
    },
  ];
  const before = run.slotId;
  // A fresh review has no handoff for a note: refused, not silently dropped.
  await assert.rejects(
    resolveResultDecision({
      runId: run.id,
      decisionId: pending().id,
      actionId: 'send-back',
      reason: 'Keep the retry bounded.',
    }),
    /cannot carry a note to the worker/,
  );
  assert.deepEqual(starts, []);
  await resolveResultDecision({ runId: run.id, decisionId: pending().id, actionId: 'send-back' });
  assert.equal(run.status, 'reviewing');
  assert.equal(run.slotId, before);
  assert.deepEqual(starts, [run.id]);
  assert.equal(takeSendBackReview(run.id), undefined, 'there was no verdict to resume');
  assert.deepEqual(releases, []);
});

test('publishing review holds without a budget refusal keep their existing acceptance policy', async () => {
  await heldOpus(1);
  run.completionPolicy = undefined;
  const decision = await buildResultDecision(run, 'review');
  assert(decision.payload?.kind === 'result-decision');
  assert.equal(
    decision.payload.actions.find((action) => action.id === 'accept-result')?.available,
    false,
  );
});

// Run 09501e29: a send-back whose feedback was never attempted left a retained
// delivery with `confirmed: false` and no `startedAt`. Its decision was then
// answered another way, so nothing would ever retry that exact instruction —
// and every later send-back carrying a different operator note was refused with
// "Reconcile the retained completion feedback before changing its operator
// note", with no reconciling move available: the retained delivery named a
// decision that no longer existed. Nothing was ever handed to the worker there,
// so a later card's note replaces it. A delivery that *was* handed over (any
// `startedAt`: typed, submitted, or queued on a native host) still refuses,
// because its text can still arrive — Codex and Grok both named that line.
test('a send-back is not blocked forever by an unattempted delivery of an answered card', async () => {
  await heldQa();
  delivery = 'not-attempted';
  await assert.rejects(
    resolveResultDecision({
      runId: run.id,
      decisionId: pending().id,
      actionId: 'send-back',
      reason: 'First note.',
    }),
    /delivery is not-attempted/,
  );
  const stale = run.steps.find((step) => step.name === S.DISPATCH)?.outputs
    ?.completionSendBackDelivery;
  assert.ok(stale && typeof stale === 'object' && 'confirmed' in stale);
  assert.equal(stale.confirmed, false, 'the retained delivery was never confirmed');
  assert.equal(
    (stale as { startedAt?: number }).startedAt,
    undefined,
    'and was never handed to the worker, which is what makes it replaceable',
  );

  // That card is answered and gone; the worker wrote a fresh terminal signal,
  // the hold comes back as a new decision, and the operator words the feedback
  // differently this time.
  delivery = 'confirmed';
  currentSignal = { ...priorSignal, timestamp: '2026-10-28T00:16:01.000Z' };
  run.decisions = [await buildResultDecision(run, 'complete')];
  const second = pending().id;
  assert.notEqual(
    `completion-send-back:${second}`,
    (stale as { key?: string }).key,
    'the new card is a different decision; this case is about the old one',
  );

  await resolveResultDecision({
    runId: run.id,
    decisionId: second,
    actionId: 'send-back',
    reason: 'Second note, after the first delivery was never confirmed.',
  });

  const delivered = feedback.at(-1);
  assert.equal(delivered?.key, `completion-send-back:${second}`, 'the new card owns the delivery');
  assert.match(delivered?.text ?? '', /Second note/);
  assert.deepEqual(replays.at(-1), {
    runId: run.id,
    stepName: 'monitor',
    triggeredBy: 'operator',
  });
});

// Codex r2 on #2354 read the real run record: 09501e29's delivery has
// `startedAt: 1794973740931` and the archived transcript shows the instruction
// reached the worker as a user message, so the incident is on the *guarded*
// side of a `startedAt` test, not the untouched side. My r1 premise was wrong.
// The worker also never wrote a newer signal, so the "operation is over" rule
// never fires either: the instruction can be neither retried (its card is gone)
// nor replaced. What replacement owes is telling the worker which message to
// follow, so a handed-over delivery is withdrawn by name in the new text.
test('a handed-over delivery is withdrawn by name when the next card changes the note', async () => {
  await heldQa();
  delivery = 'queued';
  await assert.rejects(
    resolveResultDecision({
      runId: run.id,
      decisionId: pending().id,
      actionId: 'send-back',
      reason: 'Keep the video.',
    }),
    /delivery is queued/,
  );
  const handed = run.steps.find((step) => step.name === S.DISPATCH)?.outputs
    ?.completionSendBackDelivery;
  assert.ok(handed && typeof handed === 'object' && 'startedAt' in handed);
  assert.ok(
    (handed as { startedAt?: number }).startedAt,
    'the first delivery was handed over: that is the case this covers',
  );

  // The card is answered another way and the hold comes back, with no new worker
  // signal — exactly 09501e29's state.
  delivery = 'confirmed';
  run.decisions = [await buildResultDecision(run, 'complete')];
  const second = pending().id;
  await resolveResultDecision({
    runId: run.id,
    decisionId: second,
    actionId: 'send-back',
    reason: 'Replace the video.',
  });

  const sent = feedback.at(-1);
  assert.equal(sent?.key, `completion-send-back:${second}`, 'the new card owns the delivery');
  assert.match(sent?.text ?? '', /An earlier instruction for this task is withdrawn/);
  assert.match(
    sent?.text ?? '',
    /carries the operator feedback "Keep the video\."/,
    'the withdrawal names the instruction it replaces, since that text can still arrive',
  );
  assert.match(sent?.text ?? '', /Replace the video\./);
  const withdrawn = run.steps.find((step) => step.name === S.DISPATCH)?.outputs
    ?.completionSendBackWithdrawn;
  assert.ok(Array.isArray(withdrawn) && withdrawn.length === 1, 'the run records what it withdrew');
});

// A confirmed delivery still refuses: the worker is known to be working from
// that wording, so the operator reconciles rather than withdrawing it underneath.
test('a changed note still refuses a confirmed delivery', async () => {
  await heldQa();
  await resolveResultDecision({
    runId: run.id,
    decisionId: pending().id,
    actionId: 'send-back',
    reason: 'First note.',
  });
  const saved = run.steps.find((step) => step.name === S.DISPATCH)?.outputs
    ?.completionSendBackDelivery;
  assert.ok(saved && typeof saved === 'object' && 'confirmed' in saved);
  assert.equal(saved.confirmed, true);

  run.decisions = [await buildResultDecision(run, 'complete')];
  await assert.rejects(
    resolveResultDecision({
      runId: run.id,
      decisionId: pending().id,
      actionId: 'send-back',
      reason: 'Second note.',
    }),
    /Reconcile the retained completion feedback/,
  );
});

// Codex r3 on #2354, first major: on a native host the handed-over command sits
// in a durable queue that nothing may cancel, so the withdrawn turn can still
// run, finish and write its own terminal signal — and a withdrawal carried in a
// message that arrives afterwards does not help. That case keeps refusing.
test('a queued native delivery cannot be withdrawn by a changed note', async () => {
  await heldQa();
  run.transport = 'native';
  delivery = 'queued';
  await assert.rejects(
    resolveResultDecision({
      runId: run.id,
      decisionId: pending().id,
      actionId: 'send-back',
      reason: 'Keep the video.',
    }),
    /delivery is queued/,
  );

  delivery = 'confirmed';
  run.decisions = [await buildResultDecision(run, 'complete')];
  await assert.rejects(
    resolveResultDecision({
      runId: run.id,
      decisionId: pending().id,
      actionId: 'send-back',
      reason: 'Replace the video.',
    }),
    /queued on the worker host and cannot be withdrawn/,
  );
});

// Codex r3, second major: a replacement that never reaches the composer leaves
// nothing retained, so keying the stale-signal allowance on the withdrawal
// stranded the operator's next edit — it failed on the signal probe instead of
// sending. The allowance follows what was retained when the send-back started.
test('a further note edit still sends after a replacement that was never attempted', async () => {
  await heldQa();
  delivery = 'not-attempted';
  await assert.rejects(
    resolveResultDecision({
      runId: run.id,
      decisionId: pending().id,
      actionId: 'send-back',
      reason: 'First note.',
    }),
    /delivery is not-attempted/,
  );

  // The operator edits the note again. The previous attempt left an untouched
  // delivery behind, and this one has to be able to proceed on the same signal.
  delivery = 'confirmed';
  run.decisions = [await buildResultDecision(run, 'complete')];
  const third = pending().id;
  await resolveResultDecision({
    runId: run.id,
    decisionId: third,
    actionId: 'send-back',
    reason: 'Second note.',
  });

  assert.equal(feedback.at(-1)?.key, `completion-send-back:${third}`);
  assert.match(feedback.at(-1)?.text ?? '', /Second note\./);
});

// Grok r3 and Codex r3 on #2354, same major: on Claude and pi the operator send
// is hook-only, so a composer still holding the old text makes the replacement
// *hold* rather than type over it. Overwriting the saved record before that is
// known loses the retry that would have submitted the old text, and every later
// attempt holds again — the worker never hears either message. A withdrawal only
// becomes durable once its replacement is confirmed.
test('a withdrawal that was not delivered leaves the original retryable', async () => {
  await heldQa();
  delivery = 'queued';
  await assert.rejects(
    resolveResultDecision({
      runId: run.id,
      decisionId: pending().id,
      actionId: 'send-back',
      reason: 'Keep the video.',
    }),
    /delivery is queued/,
  );
  const original = run.steps.find((step) => step.name === S.DISPATCH)?.outputs
    ?.completionSendBackDelivery;
  assert.ok(original && typeof original === 'object' && 'key' in original);

  // The first worker produced a new signal before the replacement was offered.
  // A composer hold must preserve both the original intent and its signal floor.
  currentSignal = { ...priorSignal, timestamp: '2026-10-28T00:17:00.000Z' };
  delivery = 'not-attempted';
  run.decisions = [await buildResultDecision(run, 'complete')];
  await assert.rejects(
    resolveResultDecision({
      runId: run.id,
      decisionId: pending().id,
      actionId: 'send-back',
      reason: 'Replace the video.',
    }),
    /delivery is not-attempted/,
  );

  const retained = run.steps.find((step) => step.name === S.DISPATCH)?.outputs
    ?.completionSendBackDelivery;
  assert.deepEqual(
    retained,
    original,
    'the original instruction must still be the retained one, or nothing can submit it',
  );
  assert.deepEqual(
    run.steps.find((step) => step.name === S.DISPATCH)?.outputs?.completionSendBackSignal,
    priorSignal,
  );
  const withdrawn = run.steps.find((step) => step.name === S.DISPATCH)?.outputs
    ?.completionSendBackWithdrawn;
  assert.ok(
    !Array.isArray(withdrawn) || withdrawn.length === 0,
    'and nothing is recorded as withdrawn, because nothing was',
  );
});

test('an uncertain edit keeps its delivery window until it can be confirmed', async () => {
  await heldQa();
  delivery = 'queued';
  await assert.rejects(
    resolveResultDecision({
      runId: run.id,
      decisionId: pending().id,
      actionId: 'send-back',
      reason: 'Keep the video.',
    }),
    /delivery is queued/,
  );
  const dispatchOutputs = () => run.steps.find((step) => step.name === S.DISPATCH)?.outputs;
  const original = dispatchOutputs()?.completionSendBackDelivery;
  const originalResult = { ...priorSignal, timestamp: '2026-10-28T00:17:00.000Z' };
  beforeDelivery = () => {
    assert.equal(dispatchOutputs()?.completionSendBackReplacement, undefined);
    currentSignal = originalResult;
  };
  delivery = 'unconfirmed';
  afterDelivery = () => {
    assert.deepEqual(dispatchOutputs()?.completionSendBackDelivery, original);
    assert.equal(dispatchOutputs()?.completionSendBackWithdrawn, undefined);
  };
  run.decisions = [await buildResultDecision(run, 'complete')];
  await assert.rejects(
    resolveResultDecision({
      runId: run.id,
      decisionId: pending().id,
      actionId: 'send-back',
      reason: 'Replace the video.',
    }),
    /delivery is unconfirmed/,
  );
  const edited = feedback.at(-1);
  assert.ok(edited);

  beforeDelivery = undefined;
  afterDelivery = undefined;
  delivery = 'confirmed';
  run.decisions = [await buildResultDecision(run, 'complete')];
  await resolveResultDecision({
    runId: run.id,
    decisionId: pending().id,
    actionId: 'send-back',
    reason: 'Replace the video.',
  });

  assert.equal(feedback.at(-1)?.key, edited.key);
  assert.equal(typeof feedback.at(-1)?.observeSince, 'number');
  assert.deepEqual(dispatchOutputs()?.completionSendBackSignal, originalResult);
  const withdrawn = dispatchOutputs()?.completionSendBackWithdrawn;
  assert.ok(Array.isArray(withdrawn) && withdrawn.length === 1);
});

// Codex r10, first major: `queued` described a command the host was holding, and
// confirmation spread it into the confirmed record, where it blocked retirement
// for good: a later refusal could neither re-word the feedback nor send a new one.
test('confirming a queued correction clears the marker that holds back retirement', async () => {
  await heldQa();
  run.transport = 'native';
  delivery = 'queued';
  await assert.rejects(
    resolveResultDecision({ runId: run.id, decisionId: pending().id, actionId: 'send-back' }),
    /delivery is queued/,
  );
  const dispatchOutputs = () => run.steps.find((step) => step.name === S.DISPATCH)?.outputs;
  assert.equal(
    (dispatchOutputs()?.completionSendBackDelivery as { queued?: boolean }).queued,
    true,
  );
  delivery = 'confirmed';
  run.decisions = [await buildResultDecision(run, 'complete')];
  await resolveResultDecision({
    runId: run.id,
    decisionId: pending().id,
    actionId: 'send-back',
  });
  const saved = dispatchOutputs()?.completionSendBackDelivery as {
    queued?: boolean;
    confirmed?: boolean;
  };
  assert.equal(saved.confirmed, true);
  assert.equal(saved.queued, undefined, 'the host accepted it, so it is no longer queued');
});

// Codex r10, second major: an edited instruction the composer took is recorded
// under `completionSendBackReplacement`, so a resume that looked for its key in
// `completionSendBackDelivery` threw, and the caller read that failure as proof
// the monitor had resumed — the run kept neither a decision nor a Replay. The
// edit is the live instruction, so promote it and its floor, then resume.
test('a handed-over edit becomes the live instruction before monitoring resumes', async () => {
  await heldQa();
  delivery = 'queued';
  await assert.rejects(
    resolveResultDecision({
      runId: run.id,
      decisionId: pending().id,
      actionId: 'send-back',
      reason: 'Keep the video.',
    }),
    /delivery is queued/,
  );
  const dispatchOutputs = () => run.steps.find((step) => step.name === S.DISPATCH)?.outputs;
  const editFloor = { ...priorSignal, timestamp: '2026-10-28T00:17:00.000Z' };
  beforeDelivery = () => {
    currentSignal = editFloor;
  };
  delivery = 'unconfirmed';
  run.decisions = [await buildResultDecision(run, 'complete')];
  await assert.rejects(
    resolveResultDecision({
      runId: run.id,
      decisionId: pending().id,
      actionId: 'send-back',
      reason: 'Replace the video.',
    }),
    /delivery is unconfirmed/,
  );
  beforeDelivery = undefined;
  const live = dispatchOutputs()?.completionSendBackDelivery as { key?: string };
  assert.equal(live.key, feedback.at(-1)?.key, 'the edit is the saved instruction');
  assert.equal(dispatchOutputs()?.completionSendBackReplacement, undefined);
  assert.deepEqual(
    dispatchOutputs()?.completionSendBackSignal,
    editFloor,
    'and the monitor reads the floor the edit was typed against, not the pre-edit one',
  );
  assert.ok(
    replays.some(({ stepName }) => stepName === 'monitor'),
    'monitoring resumed for the instruction it has',
  );
});

// Codex r5, third major: after a queued correction runs and its signal is
// consumed, a new refusal still saw the old delivery as unconfirmed — so a
// changed note hit the native withdrawal guard and an unchanged one retried the
// first command's wording. The intent has to retire once its result has been
// consumed, which is evidence the worker moved on whatever the delivery
// bookkeeping says.
test('a consumed newer signal retires an unconfirmed intent for the next refusal', async () => {
  await heldQa();
  run.transport = 'tmux';
  delivery = 'unconfirmed';
  await assert.rejects(
    resolveResultDecision({ runId: run.id, decisionId: pending().id, actionId: 'send-back' }),
    /delivery is unconfirmed/,
  );
  const first = run.steps.find((step) => step.name === S.DISPATCH)?.outputs
    ?.completionSendBackDelivery;
  assert.ok(first && typeof first === 'object' && 'key' in first);
  assert.equal((first as { confirmed?: boolean }).confirmed, false);

  // The composer's text reached the worker: it wrote a newer terminal signal and
  // the resumed monitor consumed it.
  currentSignal = { ...priorSignal, timestamp: '2026-10-28T00:16:01.000Z' };
  run.steps.find((step) => step.name === S.MONITOR)!.outputs = { workerSignal: currentSignal };
  delivery = 'confirmed';

  // A second refusal, worded differently, must now go through.
  await holdRunForResultDecision(run.id, 'complete', 'Completion refused again');
  const second = pending().id;
  await resolveResultDecision({
    runId: run.id,
    decisionId: second,
    actionId: 'send-back',
    reason: 'Different note for the second refusal.',
  });

  const sent = feedback.at(-1);
  assert.equal(
    sent?.key,
    `completion-send-back:${second}`,
    'the new refusal owns its own command instead of retrying the first one',
  );
  assert.match(sent?.text ?? '', /Different note for the second refusal\./);
  assert.doesNotMatch(
    sent?.text ?? '',
    /An earlier instruction for this task is withdrawn/,
    'and nothing is withdrawn, because the first instruction already ran',
  );
});

// The other half of that rule. A native host that queued a command has not
// submitted it, so a signal the running turn wrote is not an answer to it.
// Retiring the intent there would let this refusal queue a second correction
// beside the first, and both would run.
test('a consumed newer signal does not retire a correction the host still holds', async () => {
  await heldQa();
  run.transport = 'native';
  delivery = 'queued';
  await assert.rejects(
    resolveResultDecision({ runId: run.id, decisionId: pending().id, actionId: 'send-back' }),
    /delivery is queued/,
  );
  currentSignal = { ...priorSignal, timestamp: '2026-10-28T00:16:01.000Z' };
  run.steps.find((step) => step.name === S.MONITOR)!.outputs = { workerSignal: currentSignal };
  delivery = 'confirmed';
  await holdRunForResultDecision(run.id, 'complete', 'Completion refused again');
  const sentBefore = feedback.length;
  await assert.rejects(
    resolveResultDecision({
      runId: run.id,
      decisionId: pending().id,
      actionId: 'send-back',
      reason: 'Different note for the second refusal.',
    }),
    /queued on the worker host and cannot be withdrawn/,
  );
  assert.equal(feedback.length, sentBefore, 'no second correction is sent beside the queued one');
});
