import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';

import {
  FLOW_STEPS,
  NodeLinkFailure,
  PipelineSteps as S,
  type Run,
  type RunStep,
} from '@farmslot/protocol';

const root = await mkdtemp(path.join(os.tmpdir(), 'reviewer-capacity-'));
process.env.FARMSLOT_HOME = path.join(root, 'home');
process.env.FARMSLOT_RUNS_DIR = path.join(root, 'runs');
process.env.FARMSLOT_POOL_DIR = path.join(root, 'pool');
process.env.FARMSLOT_PROJECTS_DIR = path.join(root, 'projects');
after(() => rm(root, { recursive: true, force: true }));
await import('../runtime/mock-pty.test-support.js');

const { makeRun } = await import('./test-fixtures.js');
const {
  isRecoverableReviewInfrastructureError,
  isRecoverableReviewStartupError,
  isReviewerCapacityError,
  ReviewerExitedError,
  ReviewerProviderFailureError,
  ReviewerStartupError,
  ReviewSnapshotUnavailableError,
} = await import('../review/terminal-result.js');
const { GatewayMethodError } = await import('../core/method-error.js');
const { ACP_AUTH_REQUIRED_CODE, NativeRunnerAuthError } =
  await import('@farmslot/agent-runtime/native/auth-error');
const { PUBLICATION_REVIEW_LAUNCH_REJECTION_CODES } = await import('@farmslot/protocol');
const { NodeTransportUnavailableError } = await import('../fleet/node-rpc.js');
let run: Run;
let failure: Error;
let duringReview: (context?: {
  stepPartialIO?: Map<
    string,
    { inputs?: Record<string, unknown>; outputs?: Record<string, unknown> }
  >;
}) => void = () => {};
let reviewCalls = 0;
const stopForCapacity = async (
  _runId: string,
  context?: {
    stepPartialIO?: Map<
      string,
      { inputs?: Record<string, unknown>; outputs?: Record<string, unknown> }
    >;
  },
) => {
  reviewCalls++;
  duringReview(context);
  throw failure;
};
mock.module('./post-dispatch-steps.js', {
  namedExports: {
    executeReviewStep: stopForCapacity,
    executeHumanGateStep: async () => assert.fail('publication review handles its own failures'),
    executeMonitorStep: async () => assert.fail('worker monitor must not rerun'),
    executeCompleteStep: async () => assert.fail('review has no verdict'),
    holdInteractiveCompletionForOperator: () => assert.fail('unexpected completion'),
    isFlowTerminalStep: () => false,
    readyGateReviewSubjectMatches: () => false,
    persistedUpdateBranchNeedsReview: () => false,
    shouldSkipRetrospectiveAtComplete: () => false,
    baseReviewPolicy: () => 'static-code',
    holdSlotForPublicationGate: () => assert.fail('unexpected publication'),
    rerunReviewIfReviewedInputsChanged: () => assert.fail('unexpected extra review'),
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
  },
});
const { startRun } = await import('./orchestrator.js');
const message = 'Selected model is at capacity. Please try a different model.';

function setup() {
  const at = S.REVIEW;
  reviewCalls = 0;
  duringReview = () => {};
  failure = new Error(message);
  const steps = FLOW_STEPS.dev;
  run = makeRun({
    id: `capacity-${at}`,
    flowType: 'dev',
    mode: 'autonomous',
    status: 'reviewing',
    slotId: 'owned-slot',
    taskFile: path.join(root, 'tasks/TASK.md'),
    engineState: { generation: 1 },
    steps: steps.map((name, index) => ({
      name,
      status: index < steps.indexOf(at) ? 'done' : 'pending',
    })),
  });
  run.reviewRoundAdmissions = ['original-no-verdict'];
  run.reviewRoundSettlements = {
    'original-no-verdict': { reason: message, at: '2026-10-29T17:16:58.248Z' },
  };
  run.agentContexts = [
    {
      id: 'original-worker',
      role: 'dev',
      label: 'Worker',
      status: 'complete',
      runId: run.id,
      slotId: run.slotId,
      runnerSessionId: 'original-session',
      taskFile: run.taskFile,
    },
  ];
}

test('review capacity refusal holds for the operator', async () => {
  setup();
  const contexts = structuredClone(run.agentContexts);
  const receipts = structuredClone(run.reviewRoundSettlements);
  const dispatch = structuredClone(run.steps.find((step) => step.name === S.DISPATCH));
  failure = new ReviewerExitedError(message);
  await startRun(run.id);
  assert.equal(run.status, 'review-failed');
  assert.equal(run.engineState?.publishGate?.reviewRecovery?.status, 'operator-required');
  assert.equal(run.engineState?.publishGate?.reviewRecovery?.lastError, message);
  assert.equal(run.steps.find((step) => step.name === S.REVIEW)?.status, 'failed');
  assert.equal(run.error, message);
  assert.equal(run.slotId, 'owned-slot');
  assert.equal(run.completedAt, undefined);
  assert.notEqual(run.metrics.outcome, 'failure');
  assert.deepEqual(run.agentContexts, contexts);
  assert.deepEqual(run.reviewRoundSettlements, receipts, 'no-verdict refund is retained');
  assert.deepEqual(
    run.steps.find((step) => step.name === S.DISPATCH),
    dispatch,
  );
  assert.equal(reviewCalls, 1, 'no unbounded retry or replacement');
});

for (const interrupt of ['cancel', 'replay'] as const) {
  test(`${interrupt} before capacity returns cannot restore an obsolete hold`, async () => {
    setup();
    duringReview = () => {
      if (interrupt === 'cancel') run.status = 'cancelled';
      else run.engineState = { generation: 2 };
    };
    await startRun(run.id);
    assert.equal(run.engineState?.publishGate?.reviewRecovery, undefined);
    assert.equal(run.status, interrupt === 'cancel' ? 'cancelled' : 'reviewing');
  });
}

test('only the observed provider capacity refusal is classified for this hold', () => {
  assert.equal(isReviewerCapacityError(new Error(message)), true);
  assert.equal(isReviewerCapacityError(new AggregateError([new Error(message)], message)), true);
  for (const other of [
    undefined,
    message,
    new Error('Invalid reviewer artifact'),
    new Error('Disk capacity is exhausted'),
    new Error('Authentication failed'),
  ])
    assert.equal(isReviewerCapacityError(other), false);
});

test('recoverable review snapshot and node-link failures hold as review-failed without releasing the slot', async () => {
  const resultExpired = new NodeLinkFailure(
    'RESULT_EXPIRED',
    'Output window is incomplete; reconcile the known outcome without replay.',
  );
  const outcomeUnknown = new NodeLinkFailure(
    'OUTCOME_UNKNOWN',
    'Execution outcome is unknown; reconcile before retrying.',
  );
  for (const recoverable of [
    new ReviewSnapshotUnavailableError('slot-exec-error', resultExpired.message, resultExpired),
    new ReviewSnapshotUnavailableError('slot-exec-error', outcomeUnknown.message, outcomeUnknown),
    new NodeLinkFailure('CAPACITY', 'Node grant capacity exhausted.', { admitted: false }),
    new NodeTransportUnavailableError('mini', 'disconnected', 'Node disconnected', {
      admitted: false,
    }),
  ]) {
    setup();
    failure = recoverable;
    await startRun(run.id);
    assert.equal(run.status, 'review-failed');
    assert.equal(run.engineState?.publishGate?.reviewRecovery?.status, 'operator-required');
    assert.equal(run.engineState?.publishGate?.reviewRecovery?.lastError, recoverable.message);
    assert.equal(run.steps.find((step) => step.name === S.REVIEW)?.status, 'failed');
    assert.equal(run.slotId, 'owned-slot');
    assert.equal(run.completedAt, undefined);
    assert.notEqual(run.metrics.outcome, 'failure');
  }
  assert.equal(
    isRecoverableReviewInfrastructureError(outcomeUnknown),
    false,
    'bare OUTCOME_UNKNOWN outside read-only snapshot capture can reflect an unconfirmed staging write',
  );
  assert.equal(
    isRecoverableReviewInfrastructureError(resultExpired),
    false,
    'bare RESULT_EXPIRED outside read-only snapshot capture must not skip command fence reconciliation',
  );
  const policyRefused = new NodeLinkFailure('POLICY_REFUSED', 'Denied by policy');
  assert.equal(isRecoverableReviewInfrastructureError(policyRefused), false);
  assert.equal(
    isRecoverableReviewInfrastructureError(
      new NodeLinkFailure('UNSUPPORTED_OPERATION', 'Configured node link lacks this operation.'),
    ),
    false,
    'a connected node lacking an operation is permanent and must not hold the slot',
  );
  assert.equal(
    isRecoverableReviewInfrastructureError(
      new ReviewSnapshotUnavailableError('slot-exec-error', policyRefused.message, policyRefused),
    ),
    false,
    'permanent POLICY_REFUSED wrapped in ReviewSnapshotUnavailableError must not hold the slot',
  );
  assert.equal(
    isRecoverableReviewInfrastructureError(
      new ReviewSnapshotUnavailableError('diff-artifact-too-large', 'maxBuffer exceeded'),
    ),
    false,
    'permanent snapshot failures must not hold the slot for operator replay',
  );
  assert.equal(
    isRecoverableReviewInfrastructureError(new Error('Invalid reviewer artifact')),
    false,
  );

  // stepPartialIO inputs/outputs stashed during review must be persisted and cleared on hold.
  setup();
  let capturedPartialIO: Map<string, unknown> | undefined;
  duringReview = (context) => {
    capturedPartialIO = context?.stepPartialIO;
    context?.stepPartialIO?.set(run.id, {
      inputs: { reviewSelection: { profile: 'codex-static' } },
      outputs: { round: 3 },
    });
  };
  failure = new ReviewSnapshotUnavailableError(
    'slot-exec-error',
    resultExpired.message,
    resultExpired,
  );
  await startRun(run.id);
  assert.equal(run.status, 'review-failed');
  assert.deepEqual(run.steps.find((step) => step.name === S.REVIEW)?.inputs, {
    reviewSelection: { profile: 'codex-static' },
  });
  assert.deepEqual(run.steps.find((step) => step.name === S.REVIEW)?.outputs, { round: 3 });
  assert.equal(capturedPartialIO?.has(run.id), false, 'stepPartialIO must be cleared on hold');

  // A confirmed ReviewerExitedError wrapping an uncertainty + transport diagnostic cause
  // must NOT be treated as uncertain OR as a recoverable infrastructure error.
  // Likewise, a finishReviewCleanup AggregateError whose authoritative `cause` is a
  // confirmed ReviewerExitedError must NOT be reclassified by a secondary cleanup transport error.
  const { NativeWorkerOperationUncertainError } = await import('../runners/native/worker-error.js');
  const confirmedExit = new ReviewerExitedError('runner initialization failed', {
    cause: new NativeWorkerOperationUncertainError(
      'launch',
      'lost reply',
      new NodeTransportUnavailableError('mini', 'disconnected', 'Node disconnected'),
    ),
  });
  assert.equal(isRecoverableReviewInfrastructureError(confirmedExit), false);
  const cleanupAggregate = new AggregateError(
    [
      confirmedExit,
      new NodeTransportUnavailableError('mini', 'disconnected', 'checklist restore failed'),
    ],
    'runner initialization failed; cleanup also failed',
    { cause: confirmedExit },
  );
  assert.equal(
    isRecoverableReviewInfrastructureError(cleanupAggregate),
    false,
    'secondary cleanup transport error must not override authoritative primary exit',
  );
  assert.equal(
    isRecoverableReviewInfrastructureError(
      new NodeLinkFailure('BACKPRESSURE', 'Link queue byte limit reached.', { admitted: false }),
    ),
    true,
    'pre-admission node queue backpressure must be recoverable for replay',
  );
  const { NodeExecUnconfirmedError, NodeRpcTimeoutError } = await import('../fleet/node-rpc.js');
  assert.equal(
    isRecoverableReviewInfrastructureError(
      new NodeExecUnconfirmedError('mini', 'cmd-mutation-1', 'timeout'),
    ),
    false,
    'bare NodeExecUnconfirmedError (possible in-flight review mutation) must not hold for replay',
  );
  const rpcTimeout = new NodeRpcTimeoutError('mini', 15_000, ' during fs.writeFiles');
  assert.equal(
    isRecoverableReviewInfrastructureError(rpcTimeout),
    false,
    'bare post-dispatch NodeRpcTimeoutError must not hold an unconfirmed review mutation for replay',
  );
  assert.equal(
    isRecoverableReviewInfrastructureError(
      new NodeTransportUnavailableError('mini', 'disconnected', 'Node disconnected after dispatch'),
    ),
    false,
    'bare NodeTransportUnavailableError without admitted: false must not hold for replay',
  );
  assert.equal(
    isRecoverableReviewInfrastructureError(
      new ReviewSnapshotUnavailableError('slot-exec-error', rpcTimeout.message, rpcTimeout),
    ),
    true,
    'read-only snapshot capture wrapped around NodeRpcTimeoutError remains recoverable',
  );

  // Structured reviewer launch/delivery/stop uncertainty (direct or wrapped in AggregateError
  // alongside cleanup transport failures) must keep routing to the reconciling handler
  // (preserving nativeWorkerOperationUncertain), not review-failed.
  for (const [uncertain, expectedOp] of [
    [
      new NativeWorkerOperationUncertainError(
        'launch',
        'lost reply',
        new NodeTransportUnavailableError('mini', 'disconnected', 'Node disconnected'),
      ),
      'launch',
    ],
    [
      new AggregateError(
        [
          new NativeWorkerOperationUncertainError('launch', 'lost reply', new Error('timed out')),
          new NodeTransportUnavailableError('mini', 'disconnected', 'cleanup failed'),
        ],
        'launch uncertain + cleanup transport failure',
      ),
      'launch',
    ],
    [
      new AggregateError(
        [
          new Error('Invalid reviewer artifact'),
          new NativeWorkerOperationUncertainError(
            'stop',
            'reviewer process cleanup is unconfirmed',
            new NodeTransportUnavailableError('mini', 'timeout', 'cancel timed out'),
          ),
        ],
        'Invalid reviewer artifact; reviewer process cleanup is unconfirmed',
      ),
      'stop',
    ],
    [
      new AggregateError(
        [
          new Error('the retained reviewer could not resume', {
            cause: new NativeWorkerOperationUncertainError(
              'handoff',
              'transfer reply lost',
              new Error('disconnected'),
            ),
          }),
          new NativeWorkerOperationUncertainError(
            'stop',
            'reviewer process cleanup is unconfirmed',
            new NodeTransportUnavailableError('mini', 'timeout', 'cancel timed out'),
            { contextId: 'rev-handoff-dest', leaseId: 'lease-dest-1' },
          ),
        ],
        'the retained reviewer could not resume; reviewer process cleanup is unconfirmed',
      ),
      'stop',
    ],
  ] as const) {
    assert.equal(isRecoverableReviewInfrastructureError(uncertain), false);
    setup();
    failure = uncertain;
    await startRun(run.id);
    assert.equal(run.status, 'reconciling');
    const reviewOutputs = run.steps.find((step) => step.name === S.REVIEW)?.outputs;
    assert.equal(reviewOutputs?.nativeWorkerOperationUncertain, expectedOp);
    if (
      uncertain instanceof AggregateError &&
      uncertain.errors.some(
        (e) =>
          e instanceof NativeWorkerOperationUncertainError && e.contextId === 'rev-handoff-dest',
      )
    ) {
      assert.equal(reviewOutputs?.nativeWorkerOperationUncertainContextId, 'rev-handoff-dest');
      assert.equal(reviewOutputs?.nativeWorkerOperationUncertainLeaseId, 'lease-dest-1');
    }
  }
});

test('structured reviewer startup, auth, and launch-gate errors hold in review-failed without matching arbitrary prose', async () => {
  const { NativeWorkerOperationUncertainError } = await import('../runners/native/worker-error.js');
  const { NodeExecUnconfirmedError } = await import('../fleet/node-rpc.js');
  const { ResultDecisionHoldError } = await import('../run-completion/result-decision.js');

  const acpAuthError = Object.assign(new Error('ACP request failed (-32000): auth required'), {
    code: ACP_AUTH_REQUIRED_CODE,
  });

  const recoverableStartupErrors: Error[] = [
    new ReviewerStartupError('Missing environment variable: CODEX_LB_API_KEY'),
    new ReviewerStartupError(
      'Native reviewer stopped without a valid terminal signal (Missing environment variable: CODEX_LB_API_KEY)',
    ),
    new ReviewerStartupError('Proxy response error 502 from codex-lb'),
    new ReviewerStartupError('runner initialization failed'),
    new ReviewerProviderFailureError('HTTP 503 cooling down', { httpStatusCode: 503 }),
    new ReviewerProviderFailureError('upstream failed', {
      code: 'httpConnectionFailed',
      httpStatusCode: 502,
    }),
    new NativeRunnerAuthError({
      runner: 'codex',
      node: 'macpro',
      detail: 'CLI is not signed in',
    }),
    new GatewayMethodError(
      PUBLICATION_REVIEW_LAUNCH_REJECTION_CODES.runnerAuthRequired,
      'Native runner codex on macpro requires authentication.',
      { userAction: 'Run codex login' },
    ),
    new GatewayMethodError(
      PUBLICATION_REVIEW_LAUNCH_REJECTION_CODES.gitProbeFailed,
      'Cannot verify the slot worktree before review: git status failed',
      { userAction: 'Repair git state' },
    ),
    new GatewayMethodError(
      PUBLICATION_REVIEW_LAUNCH_REJECTION_CODES.launchRejected,
      'Review launch refused: the slot has a dirty tree',
      { userAction: 'Commit changes' },
    ),
    acpAuthError,
  ];

  for (const startupErr of recoverableStartupErrors) {
    assert.equal(
      isRecoverableReviewStartupError(startupErr),
      true,
      `expected recoverable startup error: ${startupErr.message}`,
    );
    setup();
    failure = startupErr;
    await startRun(run.id);
    assert.equal(run.status, 'review-failed', `expected review-failed for: ${startupErr.message}`);
    assert.equal(run.engineState?.publishGate?.reviewRecovery?.status, 'operator-required');
    assert.equal(run.steps.find((step) => step.name === S.REVIEW)?.status, 'failed');
    assert.equal(run.slotId, 'owned-slot');
    assert.equal(run.completedAt, undefined);
    assert.notEqual(run.metrics.outcome, 'failure');
  }

  // Arbitrary Error prose (including ResultDecisionHoldError finding prose mentioning
  // env vars, 502, or rate limits), non-startup ReviewerExitedError, permanent snapshot
  // errors, unconfirmed writes, and uncertain operations must NOT classify as startup errors.
  const policyRefused = new NodeLinkFailure('POLICY_REFUSED', 'Denied by policy');
  const findingProseHold = new ResultDecisionHoldError(
    'Review found 1 issue: Missing environment variable: CODEX_LB_API_KEY and HTTP 502 rate limit handling',
    { validationDepth: 'static-code' },
    { verdict: 'issues' },
  );
  for (const nonStartup of [
    undefined,
    'Missing environment variable: CODEX_LB_API_KEY',
    findingProseHold,
    new Error('Missing environment variable: CODEX_LB_API_KEY'),
    new Error('Proxy response error 502'),
    new Error('Authentication failed: invalid API key'),
    new ReviewerExitedError('Missing environment variable: CODEX_LB_API_KEY'),
    new Error('Invalid reviewer artifact'),
    new Error('terminated'),
    policyRefused,
    new ReviewSnapshotUnavailableError('slot-exec-error', policyRefused.message, policyRefused),
    new ReviewSnapshotUnavailableError('diff-artifact-too-large', 'maxBuffer exceeded'),
    new NodeExecUnconfirmedError('mini', 'cmd-write-1', 'timeout'),
    new NodeTransportUnavailableError('mini', 'disconnected', 'Node disconnected'),
    new GatewayMethodError(
      PUBLICATION_REVIEW_LAUNCH_REJECTION_CODES.roundLimitReached,
      'The review round budget is spent.',
    ),
    new NativeWorkerOperationUncertainError(
      'launch',
      'Missing environment variable: CODEX_LB_API_KEY',
      new Error('lost reply'),
    ),
    new AggregateError(
      [
        new ReviewerStartupError('Missing environment variable: CODEX_LB_API_KEY'),
        new NativeWorkerOperationUncertainError(
          'stop',
          'reviewer process cleanup is unconfirmed',
          new Error('timeout'),
        ),
      ],
      'Missing environment variable: CODEX_LB_API_KEY; reviewer process cleanup is unconfirmed',
    ),
  ]) {
    assert.equal(
      isRecoverableReviewStartupError(nonStartup),
      false,
      `must NOT classify as recoverable startup error: ${String(nonStartup)}`,
    );
  }

  // Combined AggregateError with an uncertain stop MUST still route to reconciling.
  setup();
  failure = new AggregateError(
    [
      new ReviewerStartupError('Missing environment variable: CODEX_LB_API_KEY'),
      new NativeWorkerOperationUncertainError(
        'stop',
        'reviewer process cleanup is unconfirmed',
        new Error('timeout'),
      ),
    ],
    'Missing environment variable: CODEX_LB_API_KEY; reviewer process cleanup is unconfirmed',
  );
  await startRun(run.id);
  assert.equal(run.status, 'reconciling');
  assert.equal(
    run.steps.find((step) => step.name === S.REVIEW)?.outputs?.nativeWorkerOperationUncertain,
    'stop',
  );
});
