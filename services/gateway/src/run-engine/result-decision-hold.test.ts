// ADR-065 Amendment 7: a delivered result that review or a completion
// prerequisite did not accept waits in `needs-decision` instead of `failed`.
// Driven through the real engine with the states of runs 8cff6e80 and 3e2f400a.
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import {
  Events,
  FLOW_STEPS,
  hasUnsettledRunExecution,
  isCompletionPrerequisiteFailure,
  pendingResultDecision,
  type PipelineStep,
  PipelineSteps as S,
  type ResultDecisionPayload,
  type Run,
  type RunStep,
} from '@farmslot/protocol';

import '../runtime/mock-pty.test-support.js';

import { recordedReviewRounds } from '../review/recorded-review-rounds.test-support.js';

import { makeRun } from './test-fixtures.js';

let run: Run;
const opusFindings = [
  {
    file: 'src/features/perpetuals/queries/invalidate-live-trading-queries.ts',
    line: 31,
    description: 'No test covers the marginModeLock invalidation AC2 rests on.',
  },
  {
    file: 'temp/tasks/feat/tat-4145-opus-1018-135546/artifacts/pr-description.md',
    line: 3,
    description:
      'DIFF_CHANGE_NOT_DESCRIBED: useOrderMarginMode.ts:48-50 never offers Cross in the desktop app.',
  },
];
const refusalReasons = [
  {
    code: 'deterministic-not-passed' as const,
    prerequisite: 'deterministic' as const,
    message: 'A declared deterministic check has no current passing receipt.',
    actionId: 'hold' as const,
  },
  {
    code: 'evidence-policy-unsatisfied' as const,
    prerequisite: 'evidence' as const,
    evidencePolicy: 'claim-verdict' as const,
    message: 'Recorded claim verdicts do not satisfy publication policy.',
    actionId: 'hold' as const,
  },
  {
    code: 'run-progress-unconfirmed' as const,
    prerequisite: 'lifecycle' as const,
    message: 'The current runner operation cannot be confirmed idle.',
    actionId: 'hold' as const,
  },
];
let failHoldPersist = false;
/** Fails the durable write of a refused trial's failure, before its teardown. */
let failTrialPersist = false;
/** What REVIEW throws; the 8cff6e80 hold unless a test sets another. */
let reviewError: (() => Promise<Error>) | null = null;
/** What COMPLETE throws; the gate refusal of 3e2f400a unless a test sets another. */
let completeError: (() => Promise<Error>) | null = null;

/** Whether the run is a blind trial whose evidence is safe outside its slot. */
let trialKept = false;
let evidenceCopies = 0;
let duringEvidenceCopy: (() => void) | null = null;
/** Runs once the evidence identity is taken, before the refusal settles. */
let afterEvidenceKept: (() => void) | null = null;
const trialRefusal = await import('./trial-completion-refusal.js');
mock.module('./trial-completion-refusal.js', {
  namedExports: {
    ...trialRefusal,
    trialEvidenceRetained: async () => {
      evidenceCopies++;
      duringEvidenceCopy?.();
      const bundle = run.output?.artifactBundle;
      const kept =
        trialKept && bundle
          ? {
              capturedAt: run.output!.capturedAt,
              manifestDigest: run.output!.manifestDigest,
              bundleDigest: bundle.bundleDigest,
            }
          : undefined;
      afterEvidenceKept?.();
      return kept;
    },
  },
});
mock.module('./post-dispatch-steps.js', {
  namedExports: {
    executeReviewStep: async () => {
      if (reviewError) throw await reviewError();
      // REVIEW of 8cff6e80: 2 issues after 1/2 fix attempts, all 5 rounds spent.
      const { ResultDecisionHoldError } = await import('../run-completion/result-decision.js');
      throw new ResultDecisionHoldError(
        'Review found 2 issue(s) after 1/2 fix attempts in src/features/perpetuals/queries/invalidate-live-trading-queries.ts:31: No test covers the marginModeLock invalidation AC2 rests on.',
        { validationDepth: 'full-live' },
        {
          verdict: 'issues',
          issues: opusFindings,
          retryCount: 1,
          maxRetries: 2,
          maxRetriesExhausted: true,
          reviewSnapshot: { headSha: '3522954595facf528417ec6dfa65fd83d2aba02e' },
        },
      );
    },
    executeCompleteStep: async () => {
      if (completeError) throw await completeError();
      // COMPLETE of 3e2f400a: the deterministic check has no passing receipt.
      const { RunGateNotReadyError } = await import('./gate-prerequisites.js');
      throw new RunGateNotReadyError(
        { state: 'not-ready', identity: { runId: run.id, generation: 5 }, reasons: refusalReasons },
        refusalReasons,
      );
    },
    executeMonitorStep: async () => {
      throw new Error('Unexpected monitor');
    },
    executeHumanGateStep: async () => ({ inputs: {}, outputs: { skipped: true } }),
    holdInteractiveCompletionForOperator: () => {
      throw new Error('Unexpected hold');
    },
    isFlowTerminalStep: () => false,
    readyGateReviewSubjectMatches: () => false,
    persistedUpdateBranchNeedsReview: () => false,
    shouldSkipRetrospectiveAtComplete: () => true,
    baseReviewPolicy: () => 'full-live',
    holdSlotForPublicationGate: () => {
      throw new Error('Unexpected hold');
    },
    rerunReviewIfReviewedInputsChanged: async () => false,
  },
});
mock.module('./finalize-step.js', {
  namedExports: {
    executeFinalizeStep: async () => {
      if (completeError) throw await completeError();
      throw new Error('Unexpected finalize');
    },
  },
});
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
      if (failHoldPersist && reason === 'held for a result decision') throw new Error('disk full');
      if (failTrialPersist && reason === 'refused trial completion failed')
        throw new Error('disk full');
    },
  },
});
/** Events the engine broadcast; a quiet hold sends no decision card. */
const broadcasts: string[] = [];
let terminalAfterEffects = 0;
mock.module('../server.js', {
  namedExports: { broadcastEvent: (event: string) => broadcasts.push(event) },
});
const backlog = await import('../backlog/store.js');
mock.module('../backlog/store.js', {
  namedExports: {
    ...backlog,
    // A terminal transition's first after-effect: it ran only if teardown was let start.
    markBacklogRunObserved: async () => {
      terminalAfterEffects++;
    },
  },
});
/** Runs while a recorded hold waits for resource reconciliation, before any send-back. */
let afterHoldPersisted: (() => Promise<void>) | null = null;
const posture = await import('./resource-posture.js');
mock.module('./resource-posture.js', {
  namedExports: {
    ...posture,
    reconcileRunPosture: async () => {
      await afterHoldPersisted?.();
      return { result: undefined };
    },
  },
});
/** Completion feedback a send-back delivered to the retained worker. */
const sendBacks: Array<{ runId: string; feedback: string; note?: string }> = [];
let sendBackError: Error | null = null;
/** Whether the feedback was typed at the worker before `sendBackError`. */
let feedbackTyped = false;
const completionSendBack = await import('../run-completion/completion-send-back.js');
mock.module('../run-completion/completion-send-back.js', {
  namedExports: {
    ...completionSendBack,
    sendBackCompletion: async (
      sent: Run,
      _decisionId: string,
      feedback: string,
      _emit: unknown,
      note?: string,
    ) => {
      sendBacks.push({ runId: sent.id, feedback, note });
      if (feedbackTyped)
        Object.assign(run.steps.find((step) => step.name === S.DISPATCH)!, {
          outputs: {
            completionSendBackDelivery: {
              key: 'feedback',
              text: feedback,
              slotId: 'slot-1',
              contextId: 'primary',
              confirmed: false,
              startedAt: 1,
            },
          },
        });
      if (sendBackError) throw sendBackError;
    },
  },
});
const { resumeStaleReceiptHold, startRun } = await import('./orchestrator.js');
const { reconcileOrphanedSlots, restartDisposition } = await import('./recovery.js');
const { whenTrialFreed } = await import('./refused-completion.js');

function delivered(flowType: Run['flowType'], status: Run['status'], at: PipelineStep): Run {
  const steps = FLOW_STEPS[flowType];
  return makeRun({
    flowType,
    mode: 'autonomous',
    status,
    slotId: null,
    completionPolicy: 'artifact-only',
    engineState: { generation: 1 },
    steps: steps.map((name, index) => ({
      name,
      status: index < steps.indexOf(at) ? 'done' : name === at ? 'running' : 'pending',
      ...(name === S.MONITOR
        ? {
            outputs: {
              workerSignal: { status: 'complete' },
              pushVerification: { verified: true, dirtyFiles: 0, unpushedCommits: 1 },
            },
          }
        : {}),
    })),
  });
}

function heldPayload(): ResultDecisionPayload {
  const decision = run.decisions.find((entry) => entry.payload?.kind === 'result-decision');
  assert.ok(decision, 'a result decision is pending');
  assert.equal(decision.resolvedAt, undefined);
  assert.equal(decision.type, 'engine_result_decision');
  return decision.payload as ResultDecisionPayload;
}

const action = (payload: ResultDecisionPayload, id: string) =>
  payload.actions.find((entry) => entry.id === id)!;

test('8cff6e80: review findings on a pushed comparison result need a decision, not failed', async () => {
  run = {
    ...delivered('dev', 'reviewing', S.REVIEW),
    id: '8cff6e80-6b53-44a0-9834-9f0a44631aad',
    lane: 'comparison',
    branch: 'feat/tat-4145-opus',
    ...recordedReviewRounds(Array.from({ length: 5 }, (_, i) => `admission-${i}`)),
    output: {
      capturedAt: '2026-10-18T10:50:00.000Z',
      workerFinished: false,
      artifactManifest: [],
      manifestDigest: '9bbbd8fd973fb29c2afd3757f74bd0324d8d8c8070a0135fe0e5c8ba73425cfe',
      reportPath: 'artifacts/pr-description.md',
    },
  };

  await startRun(run.id);

  assert.equal(run.status, 'needs-decision');
  assert.match(run.error ?? '', /^Review found 2 issue\(s\) after 1\/2 fix attempts/);
  assert.equal(run.steps.find((step) => step.name === S.REVIEW)?.status, 'failed');
  assert.equal(run.steps.find((step) => step.name === S.COMPLETE)?.status, 'pending');
  const payload = heldPayload();
  assert.equal(payload.stoppedAt, 'review');
  assert.equal(
    payload.reason,
    'Review found 2 issues (2 major) after 1/2 fix attempts. The review rounds are spent.',
  );
  assert.deepEqual(payload.findings, opusFindings);
  assert.deepEqual(payload.delivered, {
    headSha: '3522954595facf528417ec6dfa65fd83d2aba02e',
    branch: 'feat/tat-4145-opus',
  });
  assert.equal(action(payload, 'send-back').available, false, 'all review rounds are spent');
  assert.match(action(payload, 'send-back').unavailableReason ?? '', /review rounds/);
  assert.equal(action(payload, 'accept-result').available, true);
  assert.equal(action(payload, 'accept-result').requiresReason, true);
  assert.equal(action(payload, 'close-result').available, true);
});

function qaRun(output: Run['output']): Run {
  return {
    ...delivered('qa', 'completing', S.COMPLETE),
    id: '3e2f400a-2e87-409e-92e6-2557c5dfbc8a',
    lane: 'production',
    output,
    decisions: [
      {
        id: 'output-review-1',
        type: 'engine_output_review',
        title: 'Review run output',
        description: 'Review the captured report',
        actions: [
          { id: 'mark-reviewed', label: 'Mark reviewed', style: 'primary' },
          { id: 'close-run', label: 'Close run', style: 'secondary' },
        ],
        createdAt: '2026-10-16T21:40:00.000Z',
        payload: {
          kind: 'output-review',
          manifestDigest: '22a459709567397a8346c40c15cc33ac6c230257999bb32b17dd53a84a0266fe',
          reportPath: 'artifacts/report.html',
        },
      },
    ],
  };
}

const qaOutput: NonNullable<Run['output']> = {
  capturedAt: '2026-10-16T21:40:00.000Z',
  workerFinished: true,
  artifactManifest: [],
  manifestDigest: '22a459709567397a8346c40c15cc33ac6c230257999bb32b17dd53a84a0266fe',
  reportPath: 'artifacts/report.html',
};

test('3e2f400a: a refused QA completion with a captured report needs a decision', async () => {
  run = qaRun(qaOutput);

  await startRun(run.id);

  assert.equal(run.status, 'needs-decision');
  const complete = run.steps.find((step) => step.name === S.COMPLETE)!;
  assert.equal(complete.status, 'failed');
  assert.ok(complete.outputs?.gatePrerequisiteRefusal, 'Amendment 6 keeps the refusal record');
  const payload = heldPayload();
  assert.equal(payload.stoppedAt, 'complete');
  assert.equal(payload.reason, 'COMPLETE was refused: 3 prerequisites not met.');
  assert.deepEqual(payload.refusal?.reasons, refusalReasons);
  assert.deepEqual(payload.delivered, {
    reportPath: 'artifacts/report.html',
    manifestDigest: qaOutput.manifestDigest,
  });
  assert.equal(payload.outputReviewDecisionId, 'output-review-1');
  assert.equal(action(payload, 'send-back').available, true, 'the completion replay');
  assert.equal(action(payload, 'accept-result').available, false);
  assert.equal(action(payload, 'close-result').available, true);
});

test('a refused completion without a delivered result stays failed (Amendment 6)', async () => {
  run = qaRun({ ...qaOutput, captureError: 'Artifact mirror unavailable' });

  await startRun(run.id);

  assert.equal(run.status, 'failed');
  assert.equal(
    run.decisions.some((entry) => entry.payload?.kind === 'result-decision'),
    false,
  );
});

test('a hold that cannot be recorded fails the run instead of leaving it completing', async () => {
  run = qaRun(qaOutput);
  failHoldPersist = true;
  try {
    await startRun(run.id);
  } finally {
    failHoldPersist = false;
  }

  assert.equal(run.status, 'failed', 'Amendment 6 settles it');
  assert.equal(
    run.decisions.some((entry) => entry.payload?.kind === 'result-decision'),
    false,
    'no decision is left pending on a failed run',
  );
});

// TAT-4146 v2 (70bf7864): a publishing comparison run pushed its branch and passed
// review, then COMPLETE could not build its publish package from its evidence.
const v2Refusal =
  'Artifact mirror refresh failed; cannot build an authoritative publish package: Publication declaration artifacts/recipe-baseline-run/setup-reload-with-position/capture.png belongs to another recipe attempt. Before evidence must be captured by this run on its unchanged baseline.';

function tat4146v2(output: Run['output']): Run {
  return {
    ...delivered('dev', 'completing', S.COMPLETE),
    id: '70bf7864-0000-4000-8000-000000004146',
    lane: 'comparison',
    completionPolicy: undefined,
    branch: 'feat/tat-4146-v2',
    output,
  };
}

const v2Output: NonNullable<Run['output']> = {
  capturedAt: '2026-10-18T19:10:00.000Z',
  workerFinished: false,
  artifactManifest: [],
  manifestDigest: '886ffd132c20b25443b4565e15c0dd0ae7a93e290599aa89501a8adac2cb2152',
  reportPath: 'artifacts/pr-description.md',
};

test('TAT-4146 v2: a refused publish package on a delivered result needs a decision', async () => {
  run = tat4146v2(v2Output);
  completeError = async () => {
    const { PublishPackageRefusedError } =
      await import('../run-completion/publish-package-refused.js');
    return new PublishPackageRefusedError(v2Refusal);
  };
  try {
    await startRun(run.id);
  } finally {
    completeError = null;
  }

  assert.equal(run.status, 'needs-decision');
  assert.equal(run.steps.find((step) => step.name === S.COMPLETE)?.status, 'failed');
  const payload = heldPayload();
  assert.equal(payload.stoppedAt, 'complete');
  assert.equal(payload.reason, v2Refusal);
  assert.deepEqual(payload.refusal, { message: v2Refusal, reasons: [] });
  assert.deepEqual(payload.delivered, {
    reportPath: 'artifacts/pr-description.md',
    manifestDigest: v2Output.manifestDigest,
  });
  assert.equal(action(payload, 'send-back').available, true, 'the completion replay');
  assert.equal(action(payload, 'accept-result').available, false);
  assert.equal(action(payload, 'close-result').available, true);
});

test('a refused publish package without a delivered result still fails', async () => {
  run = tat4146v2({ ...v2Output, captureError: 'Artifact mirror unavailable' });
  completeError = async () => {
    const { PublishPackageRefusedError } =
      await import('../run-completion/publish-package-refused.js');
    return new PublishPackageRefusedError(v2Refusal);
  };
  try {
    await startRun(run.id);
  } finally {
    completeError = null;
  }

  assert.equal(run.status, 'failed');
  assert.equal(
    run.decisions.some((entry) => entry.payload?.kind === 'result-decision'),
    false,
  );
});

for (const step of [S.COMPLETE, S.FINALIZE]) {
  for (const persistFails of [false, true]) {
    test(`${step} package refusal retains its worker with result-decision persistence failure ${persistFails}`, async () => {
      run = delivered('dev', 'completing', step);
      run.output = persistFails
        ? v2Output
        : { ...v2Output, captureError: 'Artifact mirror unavailable' };
      const worker = {
        id: 'primary',
        role: 'primary' as const,
        label: 'Retained worker',
        status: 'working' as const,
        slotId: 'retained-slot',
        runId: run.id,
      };
      run.agentContexts = [worker];
      completeError = async () => {
        const { PublishPackageRefusedError } =
          await import('../run-completion/publish-package-refused.js');
        return new PublishPackageRefusedError(v2Refusal);
      };
      failHoldPersist = persistFails;
      try {
        await startRun(run.id);
      } finally {
        completeError = null;
        failHoldPersist = false;
      }
      assert.equal(run.status, 'failed');
      assert.equal(run.error, v2Refusal);
      assert.equal(run.metrics.outcome, 'failure');
      assert.equal(isCompletionPrerequisiteFailure(run), true);
      assert.equal(hasUnsettledRunExecution(run), true);
      assert.deepEqual(run.agentContexts, [worker]);
      run.slotId = worker.slotId;
      const retained = structuredClone(run);
      await startRun(run.id);
      assert.deepEqual(run, retained, 're-entry cannot retire the original worker or slot');
    });
  }
}

// 961d55d3 (TAT-4769): COMPLETE found REVIEW-FIX.md step 4 ci.local_check stale (later
// commits changed its inputs) and failed the run. A stale mark is the worker's to rerun:
// the run sends it back once with the step and command, and holds on a second refusal.
const staleReason = {
  code: 'deterministic-stale',
  prerequisite: 'deterministic' as const,
  reference: 'ci.local_check',
  message:
    'REVIEW-FIX.md step 4 (ci.local_check) is stale: Command or publishable inputs changed; rerun this mark step. Mark it again with `/task/mark --checklist REVIEW-FIX.md --signal REVIEW-FIX-SIGNAL.json 4` (it runs `yarn ci:local`) to record a current receipt.',
  actionId: 'hold',
};
const failedReason = {
  ...staleReason,
  code: 'deterministic-failed',
  message:
    'REVIEW-FIX.md step 4 (ci.local_check) is failed: Command did not pass, exit 1. Mark it again with `/task/mark --checklist REVIEW-FIX.md --signal REVIEW-FIX-SIGNAL.json 4` (it runs `yarn ci:local`) to record a current receipt.',
};
const gateBlocked = (reasons: (typeof staleReason)[]) => async () => {
  const { DeterministicGateBlockedError } = await import('../tasks/worker-terminal-contract.js');
  return new DeterministicGateBlockedError(
    'Deterministic CI gate blocked: REVIEW-FIX.md step 4 (ci.local_check) did not pass',
    reasons,
  );
};

/** The worker answered the send-back; COMPLETE runs again on the run that keeps its decisions. */
function backAtComplete() {
  run.status = 'completing';
  run.error = undefined;
  // A completion replay drops resolved decisions (replay-step.ts), so the once-marker
  // cannot live there.
  run.decisions = run.decisions.filter((entry) => !entry.resolvedAt);
  const steps = FLOW_STEPS[run.flowType];
  for (const step of run.steps) {
    const index = steps.findIndex((name) => name === step.name);
    if (index === steps.indexOf(S.COMPLETE))
      Object.assign(step, { status: 'running', outputs: undefined, detail: undefined });
    else if (index > steps.indexOf(S.COMPLETE)) step.status = 'pending';
  }
}

async function completeRefused(reasons: (typeof staleReason)[]) {
  completeError = gateBlocked(reasons);
  try {
    await startRun(run.id);
  } finally {
    completeError = null;
  }
}

test('961d55d3: a stale CI receipt at COMPLETE sends the worker back once to rerun its mark', async () => {
  run = tat4146v2(v2Output);
  sendBacks.length = 0;

  await completeRefused([staleReason]);

  assert.equal(sendBacks.length, 1, 'one send-back');
  assert.match(
    sendBacks[0]!.feedback,
    /Mark it again with `\/task\/mark --checklist REVIEW-FIX\.md .* 4`/,
  );
  assert.equal(sendBacks[0]!.note, undefined, 'no operator note: the engine sent it');
  const decision = run.decisions.find((entry) => entry.payload?.kind === 'result-decision');
  assert.ok(decision);
  assert.equal(decision.resolvedAction, 'send-back');
  assert.deepEqual((decision.payload as ResultDecisionPayload).refusal?.reasons, [staleReason]);
  assert.equal(run.engineState?.staleReceiptSendBack?.decisionId, decision.id);
  assert.equal(run.resultDecisionReceipt?.principalId, 'system', 'recorded as the engine');
});

test('961d55d3: a second stale receipt holds for a person instead of sending back again', async () => {
  run = tat4146v2(v2Output);
  sendBacks.length = 0;
  await completeRefused([staleReason]);
  backAtComplete();

  await completeRefused([staleReason]);

  assert.equal(sendBacks.length, 1, 'still one send-back');
  assert.equal(run.status, 'needs-decision');
  const held = pendingResultDecision(run);
  assert.ok(held, 'a decision waits for a person');
  const payload = held.payload as ResultDecisionPayload;
  assert.equal(payload.stoppedAt, 'complete');
  assert.deepEqual(payload.refusal?.reasons, [staleReason]);
  assert.equal(action(payload, 'send-back').available, true);
});

test('a failed CI check at COMPLETE holds for a person without a send-back', async () => {
  run = tat4146v2(v2Output);
  sendBacks.length = 0;

  await completeRefused([failedReason]);

  assert.equal(sendBacks.length, 0);
  assert.equal(run.status, 'needs-decision');
  assert.deepEqual(heldPayload().refusal?.reasons, [failedReason]);
});

test('a stale and a failed check together hold without a send-back', async () => {
  run = tat4146v2(v2Output);
  sendBacks.length = 0;

  await completeRefused([staleReason, { ...failedReason, reference: 'checks.unit' }]);

  assert.equal(sendBacks.length, 0);
  assert.equal(run.status, 'needs-decision');
});

test('961d55d3: a readiness refusal of only stale receipts sends the worker back too', async () => {
  run = qaRun(qaOutput);
  sendBacks.length = 0;
  completeError = async () => {
    const { RunGateNotReadyError } = await import('./gate-prerequisites.js');
    return new RunGateNotReadyError(
      { state: 'not-ready', identity: { runId: run.id, generation: 5 }, reasons: [staleReason] },
      [staleReason],
    );
  };
  try {
    await startRun(run.id);
  } finally {
    completeError = null;
  }

  assert.equal(sendBacks.length, 1);
  assert.match(sendBacks[0]!.feedback, /Mark it again with/);
  assert.equal(pendingResultDecision(run), undefined);
});

const decisionCards = () => broadcasts.filter((event) => event === Events.RUN_DECISION_NEW).length;

test('a stale-receipt hold the engine sends back shows no decision card; a failed check shows one', async () => {
  run = tat4146v2(v2Output);
  broadcasts.length = 0;
  await completeRefused([staleReason]);
  assert.equal(decisionCards(), 0);

  run = tat4146v2(v2Output);
  broadcasts.length = 0;
  await completeRefused([failedReason]);
  assert.equal(decisionCards(), 1);
});

test('a failed automatic send-back re-holds with exactly one decision card', async () => {
  run = tat4146v2(v2Output);
  sendBacks.length = 0;
  broadcasts.length = 0;
  sendBackError = new Error('worker pane is gone');
  try {
    await completeRefused([staleReason]);
  } finally {
    sendBackError = null;
  }
  assert.equal(sendBacks.length, 1);
  assert.ok(pendingResultDecision(run), 'held again for a person');
  assert.equal(decisionCards(), 1);
});

/** A delivered publishing run whose COMPLETE is about to be refused. */
const trialBundle = {
  storeId: 'store',
  bundleDigest: 'bundle',
  taskKey: 'task',
  manifestDigest: v2Output.manifestDigest,
};
const deliveredRun = () => tat4146v2({ ...v2Output, artifactBundle: trialBundle });
const settledTrial = () => {
  assert.equal(run.status, 'failed');
  assert.equal(isCompletionPrerequisiteFailure(run), false, 'nothing holds its slot');
  assert.equal(pendingResultDecision(run), undefined, 'nobody is asked');
};

test('a blind trial gets a stale receipt back once, then fails without a hold', async (t) => {
  trialKept = true;
  t.after(() => {
    trialKept = false;
  });
  run = deliveredRun();
  sendBacks.length = 0;
  broadcasts.length = 0;
  await completeRefused([staleReason]);
  assert.equal(sendBacks.length, 1);
  assert.notEqual(run.status, 'failed');
  backAtComplete();

  await completeRefused([staleReason]);
  assert.equal(sendBacks.length, 1, 'still one send-back');
  assert.equal(decisionCards(), 0);
  settledTrial();
});

test('a blind trial fails at once on a check that is not stale', async (t) => {
  trialKept = true;
  t.after(() => {
    trialKept = false;
  });
  run = deliveredRun();
  sendBacks.length = 0;
  await completeRefused([failedReason]);
  assert.equal(sendBacks.length, 0);
  settledTrial();
});

test('a blind trial whose worker cannot be reached fails instead of waiting for a person', async (t) => {
  trialKept = true;
  sendBackError = new Error('worker pane is gone');
  t.after(() => {
    trialKept = false;
    sendBackError = null;
  });
  run = deliveredRun();
  sendBacks.length = 0;
  broadcasts.length = 0;
  evidenceCopies = 0;
  await completeRefused([staleReason]);
  assert.equal(sendBacks.length, 1);
  assert.equal(evidenceCopies, 1, 'the copy made before the send-back still holds');
  assert.equal(decisionCards(), 0, 'the automatic re-hold asks nobody');
  settledTrial();
});

test('a blind trial whose worker may have the feedback stays held for a person', async (t) => {
  trialKept = true;
  feedbackTyped = true;
  sendBackError = new AggregateError(
    [new Error('delivery is unconfirmed'), new Error('monitoring could not be resumed')],
    'Completion feedback delivery is unconfirmed; monitoring could not be resumed',
  );
  t.after(() => {
    trialKept = false;
    feedbackTyped = false;
    sendBackError = null;
  });
  run = deliveredRun();
  sendBacks.length = 0;
  broadcasts.length = 0;
  await completeRefused([staleReason]);
  assert.equal(sendBacks.length, 1);
  assert.equal(run.status, 'needs-decision');
  assert.equal(isCompletionPrerequisiteFailure(run), true, 'the worker and slot stay held');
  assert.ok(pendingResultDecision(run));
  assert.equal(decisionCards(), 1);
  assert.equal(restartDisposition(run), 'present-decision', 'a restart asks again, never resends');
});

test('a trial whose kept evidence a refresh replaced during its quiet hold stays held', async (t) => {
  trialKept = true;
  sendBackError = new Error('worker pane is gone');
  // run.refreshMirror committed a new capture that left the recording on the slot (quota).
  afterHoldPersisted = async () => {
    run.output = {
      ...run.output!,
      artifactBundle: { ...trialBundle, bundleDigest: 'refreshed' },
      retentionMissingData: ['media-capacity:artifacts/recording.mp4'],
    };
  };
  t.after(() => {
    trialKept = false;
    sendBackError = null;
    afterHoldPersisted = null;
  });
  run = deliveredRun();
  sendBacks.length = 0;
  broadcasts.length = 0;
  await completeRefused([staleReason]);
  assert.equal(sendBacks.length, 1, 'the send-back was not delivered');
  assert.equal(run.status, 'needs-decision');
  assert.equal(isCompletionPrerequisiteFailure(run), true, 'the worker and slot stay held');
  assert.equal(run.engineState?.staleReceiptHold, undefined, 'handed to a person');
  assert.ok(pendingResultDecision(run));
  assert.equal(decisionCards(), 1);
});

/** Slot resets one orphan-reconciliation pass makes, with `run` the slot's owner. */
async function orphanResets(slotId: string): Promise<string[]> {
  const resets: string[] = [];
  const rows = new Map([[slotId, { lifecycle: 'busy', phase: 'working', current_run_id: run.id }]]);
  await reconcileOrphanedSlots({
    listRuns: () => ({ runs: [run], totalCount: 1 }),
    loadFleetStatus: async () => ({
      slots: [...rows].map(([slot, row]) => ({ slot, lifecycle: row.lifecycle, phase: row.phase })),
    }),
    isTerminalTeardownInFlight: () => false,
    readSlotField: async (slot, field) =>
      (rows.get(slot) as Record<string, unknown> | undefined)?.[field] ?? null,
    getRun: (id) => (id === run.id ? run : undefined),
    updateRun: () => assert.fail('no run update expected'),
    resetSlot: async () => assert.fail('only conditional resets expected'),
    resetSlotIf: async (slot) => {
      resets.push(slot);
      return true;
    },
    updateSlotStatusIf: async () => false,
    broadcast: () => {},
    retryOccupiedRunSlot: async () => false,
    resumeInterruptedRecovery: () => {},
  });
  return resets;
}

test('a trial whose failure cannot be written keeps its worker and its slot', async (t) => {
  trialKept = true;
  failTrialPersist = true;
  t.after(() => {
    trialKept = false;
    failTrialPersist = false;
  });
  run = { ...deliveredRun(), slotId: 'slot-trial' };
  terminalAfterEffects = 0;
  await assert.rejects(completeRefused([failedReason]), /disk full/);
  assert.equal(terminalAfterEffects, 0, 'no teardown before the failure is on disk');
  assert.equal(run.status, 'completing', 'memory shows what disk has');
  assert.equal(isCompletionPrerequisiteFailure(run), false);
  assert.deepEqual(await orphanResets('slot-trial'), [], 'its live worker keeps the slot');

  failTrialPersist = false;
  run = deliveredRun();
  await completeRefused([failedReason]);
  settledTrial();
  assert.equal(terminalAfterEffects, 1, 'teardown follows a written failure');
});

test('a trial whose output a refresh replaced before its failure keeps its slot', async (t) => {
  trialKept = true;
  afterEvidenceKept = () => {
    run.output = {
      ...run.output!,
      capturedAt: '2026-10-18T19:15:00.000Z',
      artifactBundle: { ...trialBundle, bundleDigest: 'refreshed' },
      retentionMissingData: ['media-capacity:artifacts/recording.mp4'],
    };
  };
  t.after(() => {
    trialKept = false;
    afterEvidenceKept = null;
  });
  run = deliveredRun();
  await completeRefused([failedReason]);
  assert.equal(run.status, 'failed');
  assert.equal(isCompletionPrerequisiteFailure(run), true, 'the worker and slot stay held');
  const refused = run.steps.find((step) => step.name === S.COMPLETE)?.outputs;
  assert.equal(refused?.trialCompletionRefusal, undefined);
});

test('a trial teardown follows the failure that was written, not the one requested', async () => {
  const stopped: string[] = [];
  const stop = (what: string) => async () => {
    stopped.push(what);
  };
  const shared = { settleBacklog: async () => {}, tickWorkGraph: async () => {}, emit: () => {} };
  const collaborators = whenTrialFreed(
    {
      freeSlot: () => ({
        ...shared,
        cleanupEvalHarness: stop('worker'),
        cleanupSlot: stop('slot'),
        cleanupWorkspace: stop('workspace'),
      }),
      keepSlot: () => ({
        ...shared,
        cleanupEvalHarness: null,
        cleanupSlot: null,
        cleanupWorkspace: null,
      }),
    },
    S.COMPLETE,
    undefined,
  );
  const teardown = async (outputs: Record<string, unknown>) => {
    const failed = { ...deliveredRun(), status: 'failed' as const };
    failed.steps = failed.steps.map((step) =>
      step.name === S.COMPLETE ? { ...step, status: 'failed' as const, outputs } : step,
    );
    for (const name of ['cleanupEvalHarness', 'cleanupSlot', 'cleanupWorkspace'] as const)
      await collaborators[name]?.(failed);
  };
  await teardown({ gatePrerequisiteRefusal: {} });
  assert.deepEqual(stopped, [], 'a refusal still on the step keeps the worker and slot');
  await teardown({ trialCompletionRefusal: {} });
  assert.deepEqual(stopped, ['worker', 'slot', 'workspace']);
});

test('a trial cancelled while its evidence is copied stays cancelled', async (t) => {
  trialKept = true;
  duringEvidenceCopy = () => (run.status = 'cancelled');
  t.after(() => {
    trialKept = false;
    duringEvidenceCopy = null;
  });
  run = deliveredRun();
  sendBacks.length = 0;
  await completeRefused([staleReason]);
  assert.equal(run.status, 'cancelled');
  assert.equal(sendBacks.length, 0);
  assert.equal(run.steps.find((step) => step.name === S.COMPLETE)?.outputs, undefined);
});

/** The run as a gateway that died while its quiet hold waited on resources left it on disk. */
async function diedInQuietHold(id: string): Promise<Run> {
  run = { ...deliveredRun(), id };
  sendBacks.length = 0;
  broadcasts.length = 0;
  const onDisk = await new Promise<Run>((resolve, reject) => {
    afterHoldPersisted = () => {
      resolve(JSON.parse(JSON.stringify(run)));
      // That gateway never gets further.
      return new Promise(() => {});
    };
    completeRefused([staleReason]).catch(reject);
  });
  afterHoldPersisted = null;
  completeError = null;
  assert.equal(onDisk.status, 'needs-decision');
  assert.equal(sendBacks.length, 0, 'it died before the send-back');
  return onDisk;
}

for (const reachable of [true, false]) {
  test(`a restart during a trial's quiet hold ${reachable ? 'sends the receipt back once' : 'frees the slot when the worker is gone'}`, async (t) => {
    trialKept = true;
    t.after(() => {
      trialKept = false;
      sendBackError = null;
    });
    run = await diedInQuietHold(`quiet-hold-${reachable}`);
    if (!reachable) sendBackError = new Error('worker pane is gone');

    assert.equal(restartDisposition(run), 'resume-send-back');
    await resumeStaleReceiptHold(run);

    assert.equal(sendBacks.length, 1);
    assert.equal(decisionCards(), 0);
    if (reachable) {
      assert.ok(run.engineState?.staleReceiptSendBack, 'the one send-back is spent');
      assert.equal(pendingResultDecision(run), undefined);
      assert.notEqual(run.status, 'failed');
    } else settledTrial();
  });
}

test('the hold lists only the reasons that gated COMPLETE, so one excluded reason does not block the send-back', async () => {
  run = qaRun(qaOutput);
  sendBacks.length = 0;
  const excluded = { ...refusalReasons[2]!, code: 'run-progress-unconfirmed' };
  completeError = async () => {
    const { RunGateNotReadyError } = await import('./gate-prerequisites.js');
    return new RunGateNotReadyError(
      {
        state: 'not-ready',
        identity: { runId: run.id, generation: 5 },
        reasons: [staleReason, excluded],
      },
      [staleReason],
    );
  };
  try {
    await startRun(run.id);
  } finally {
    completeError = null;
  }
  assert.equal(sendBacks.length, 1);
  const decision = run.decisions.find((entry) => entry.payload?.kind === 'result-decision');
  assert.deepEqual((decision?.payload as ResultDecisionPayload).refusal?.reasons, [staleReason]);
});

test('a ResultDecisionHoldError whose finding prose mentions Missing environment variable, 502, or rate limit still routes to needs-decision', async () => {
  run = {
    ...delivered('dev', 'reviewing', S.REVIEW),
    id: '8cff6e80-6b53-44a0-9834-9f0a44631aae',
    lane: 'comparison',
    branch: 'feat/tat-4145-opus',
    ...recordedReviewRounds(Array.from({ length: 5 }, (_, i) => `admission-${i}`)),
    output: {
      capturedAt: '2026-10-18T10:50:00.000Z',
      workerFinished: false,
      artifactManifest: [],
      manifestDigest: '9bbbd8fd973fb29c2afd3757f74bd0324d8d8c8070a0135fe0e5c8ba73425cfe',
      reportPath: 'artifacts/pr-description.md',
    },
  };
  reviewError = async () => {
    const { ResultDecisionHoldError } = await import('../run-completion/result-decision.js');
    return new ResultDecisionHoldError(
      'Review found 1 issue: Missing environment variable: CODEX_LB_API_KEY and HTTP 502 rate limit retry path is untested.',
      { validationDepth: 'full-live' },
      {
        verdict: 'issues',
        issues: opusFindings,
        retryCount: 1,
        maxRetries: 2,
        maxRetriesExhausted: true,
        reviewSnapshot: { headSha: '3522954595facf528417ec6dfa65fd83d2aba02e' },
      },
    );
  };
  try {
    await startRun(run.id);
  } finally {
    reviewError = null;
  }

  assert.equal(run.status, 'needs-decision', 'finding prose must never hijack into review-failed');
  assert.equal(run.engineState?.publishGate?.reviewRecovery, undefined);
  assert.ok(pendingResultDecision(run));
});
