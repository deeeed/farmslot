import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import { NATIVE_HOST_VERSION_SKEW } from '@farmslot/agent-runtime/native/host-unavailable';
import type { AgentContext, NativeSessionReadResult, Run } from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { NativeWorkerOperationUncertainError } from '../runners/native/worker-error.js';

import {
  classifyNativeReviewerCommandFailure,
  classifyNativeReviewerProviderFailure,
  findUncertainReviewerOperation,
  isRecoverableReviewInfrastructureError,
  isRecoverableReviewStartupError,
  isUncertainReviewerOperation,
  nativeReviewerFailure,
  ReviewerExitedError,
  reviewerExitForNativeSnapshot,
  ReviewerProviderFailureError,
  ReviewerStartupError,
  TerminalReviewArtifactError,
} from './terminal-result.js';

await import('../runtime/mock-pty.test-support.js');
const store = await import('../runs/store.js');
const node = await import('../runners/native/node.js');
const owner = await import('../security/native-worker-owner.js');
const { makeRun } = await import('../run-engine/test-fixtures.js');
let current: Run;
let response: NativeSessionReadResult;
let duringRead: () => void;
let readError: Error | undefined;
mock.module('../runs/store.js', {
  namedExports: {
    ...store,
    getRun: () => current,
    updateRun: (_id: string, patch: Partial<Run>) => Object.assign(current, patch),
  },
});
mock.module('../security/native-worker-owner.js', {
  namedExports: {
    ...owner,
    assertNativeRunOwner: () => {},
  },
});
mock.module('../runners/native/node.js', {
  namedExports: {
    ...node,
    routeNativeExecution: async () => {
      if (readError) throw readError;
      const snapshot = structuredClone(response);
      duringRead();
      return snapshot;
    },
  },
});
const { continueNativeReviewCompletion, NativeReviewCompletionError } =
  await import('./native-review-completion.js');
const {
  readNativeWorkerSnapshot,
  readNativeWorkerCommandError,
  readNativeWorkerCommandFailureSummary,
  confirmNativeWorkerStopped,
} = await import('../runners/native/worker-control.js');
const { publicationReviewLaunchRejectionFromError } =
  await import('../run-engine/review-launch-gate.js');
beforeEach(() => {
  const context: AgentContext = {
    id: 'reviewer',
    role: 'review',
    label: 'Review',
    runId: 'run-1',
    slotId: 'slot-1',
    status: 'launching',
    runner: 'claude',
    model: 'opus',
    nativeSession: {
      sessionId: 'reserved',
      leaseId: 'lease',
      commandId: 'command',
      executionNodeId: 'node',
      ownerPrincipalId: 'owner',
    },
  };
  current = { ...makeRun({ status: 'reviewing' }), transport: 'native', agentContexts: [context] };
  duringRead = () => {};
  readError = undefined;
  response = {
    session: {
      id: 'reserved',
      generation: 'created-generation',
      hostPid: 122,
      workerLeaseId: 'lease',
      executionNodeId: 'node',
      ownerPrincipalId: 'owner',
      state: 'failed',
      error: 'runner initialization failed',
      runner: 'claude',
      nativeSessionId: 'conversation',
      accountContextId: 'account',
      cwd: '/fixture',
      executable: 'claude',
      version: 'fixture',
      mode: 'default',
      accountMode: 'native',
      capabilities: {
        modes: ['default'],
        streaming: true,
        tools: true,
        approvals: true,
        questions: true,
        interrupt: true,
        resume: true,
      },
    },
    events: [],
    pendingRequests: [],
    commands: [],
    cursor: 0,
    hasMore: false,
  };
});
const read = () => readNativeWorkerSnapshot(current.id, 'review', 'reviewer');
const failure = () =>
  new NativeWorkerOperationUncertainError('launch', 'launch unconfirmed', undefined);

test('initialization death is classified from the exact reserved worker before a generation was saved', async () => {
  const original = failure();
  const error = await nativeReviewerFailure(original, read);
  assert.ok(error instanceof ReviewerExitedError);
  assert.equal(error.message, 'runner initialization failed');
  assert.equal(error.cause, original);
  assert.equal(
    findUncertainReviewerOperation(error),
    undefined,
    'confirmed exit is authoritative and must not unwrap its diagnostic uncertainty cause',
  );
  assert.equal(isUncertainReviewerOperation(error), false);
  assert.equal(isRecoverableReviewInfrastructureError(error), false);
  assert.equal(
    current.agentContexts![0]!.nativeSession!.generation,
    undefined,
    'reading a creation failure must not adopt a generation or grant control',
  );
  await assert.rejects(
    confirmNativeWorkerStopped(current.id, 'reviewer'),
    /no current process generation/,
  );
});

test('a stopped process during task acceptance is eligible for the same bounded relaunch', async () => {
  current.agentContexts![0]!.nativeSession!.generation = 'created-generation';
  response.session.processPid = 123;
  response.session.processStopped = true;
  response.session.error = 'runner exited while accepting task';
  const original = new NativeWorkerOperationUncertainError(
    'delivery',
    'acceptance unconfirmed',
    undefined,
  );
  const error = await nativeReviewerFailure(original, read);
  assert.ok(error instanceof ReviewerExitedError);
  assert.equal(error.message, response.session.error);
});

test('failed state with an unconfirmed live process never authorizes relaunch', async () => {
  response.session.processPid = 123;
  response.session.processStopped = false;
  const original = failure();
  assert.equal(await nativeReviewerFailure(original, read), original);
});

test('a launch that is still starting remains uncertain', async () => {
  response.session.state = 'starting';
  const original = failure();
  assert.equal(await nativeReviewerFailure(original, read), original);
});

for (const changed of ['generation', 'leaseId'] as const) {
  test(`a changed ${changed} during startup observation cannot authorize relaunch`, async () => {
    duringRead = () => {
      current.agentContexts![0]!.nativeSession![changed] = 'replacement';
    };
    const original = failure();
    const error = await nativeReviewerFailure(original, read);
    assert.ok(error instanceof NativeWorkerOperationUncertainError);
    assert.equal(error.message, original.message);
    assert.ok(error.cause instanceof AggregateError);
  });
}

test('an unavailable host preserves dispatch uncertainty and both errors', async () => {
  readError = new Error('node temporarily unavailable');
  const original = failure();
  const error = await nativeReviewerFailure(original, read);
  assert.ok(error instanceof NativeWorkerOperationUncertainError);
  assert.ok(error.cause instanceof AggregateError);
  assert.deepEqual(error.cause.errors, [original, readError]);
});

test('a completed invalid report is never reclassified as a native startup exit', async () => {
  const error = new TerminalReviewArtifactError('completed report is invalid');
  assert.equal(
    await nativeReviewerFailure(error, async () => assert.fail('no startup observation')),
    error,
  );
});

function failedCommandEvent(): NativeSessionReadResult['events'][number] {
  return {
    sessionId: 'reserved',
    generation: 'created-generation',
    commandId: 'command',
    sequence: 1,
    at: '2026-10-27T17:21:59.552Z',
    type: 'error',
    text: 'This content was flagged for possible cybersecurity risk.',
    data: { error: { codexErrorInfo: 'cyberPolicy' }, willRetry: false },
  };
}

test('failed reviewer commands retain the structured refusal while the process is still alive', async () => {
  current.agentContexts![0]!.nativeSession!.generation = 'created-generation';
  response.session.state = 'idle';
  response.session.processPid = 123;
  response.session.processStopped = false;
  delete response.session.error;
  response.events = [failedCommandEvent()];
  const error = await readNativeWorkerCommandError(current.id, 'review', 'reviewer');
  assert.equal(error?.message, failedCommandEvent().text);
  assert.deepEqual(error?.cause, failedCommandEvent().data);
  assert.equal(error instanceof ReviewerExitedError, false);
});

test('command failure diagnostics drain earlier history and ignore foreign commands and generations', async () => {
  current.agentContexts![0]!.nativeSession!.generation = 'created-generation';
  response.events = [
    { ...failedCommandEvent(), commandId: 'older-command', text: 'old failure' },
    { ...failedCommandEvent(), generation: 'older-generation', text: 'foreign generation' },
    { ...failedCommandEvent(), sessionId: 'other-session', text: 'foreign session' },
  ];
  response.hasMore = true;
  response.cursor = 500;
  duringRead = () => {
    response.events = [failedCommandEvent()];
    response.hasMore = false;
  };
  const error = await readNativeWorkerCommandError(current.id, 'review', 'reviewer');
  assert.equal(error?.message, failedCommandEvent().text);
  response.events = [{ ...failedCommandEvent(), commandId: 'older-command' }];
  duringRead = () => {};
  assert.equal(await readNativeWorkerCommandError(current.id, 'review', 'reviewer'), undefined);
});

test('a replacement command cannot inherit the failed command diagnostic', async () => {
  current.agentContexts![0]!.nativeSession!.generation = 'created-generation';
  response.events = [failedCommandEvent()];
  duringRead = () => {
    current.agentContexts![0]!.nativeSession!.commandId = 'replacement';
  };
  await assert.rejects(
    readNativeWorkerCommandError(current.id, 'review', 'reviewer'),
    /command changed during failure observation/,
  );
});

test('failure diagnostics reject a history cursor that stops advancing', async () => {
  current.agentContexts![0]!.nativeSession!.generation = 'created-generation';
  response.hasMore = true;
  response.cursor = 0;
  await assert.rejects(
    readNativeWorkerCommandError(current.id, 'review', 'reviewer'),
    /failure history cursor did not advance/,
  );
});

test('unauthenticated stopped native reviewer surfaces RUNNER_AUTH_REQUIRED and preserves uncertainty while process is still live', async () => {
  current.agentContexts![0]!.runner = 'antigravity';
  current.agentContexts![0]!.nativeSession!.executionNodeId = 'macpro';
  response.session.runner = 'antigravity';
  response.session.executionNodeId = 'macpro';
  response.session.errorCode = 'RUNNER_AUTH_REQUIRED';
  response.session.errorUserAction =
    'Sign in to antigravity on macpro by running `agy acp --login`, then retry.';
  response.session.error =
    'Native runner antigravity on macpro requires authentication: Please sign in';

  const original = new NativeWorkerOperationUncertainError(
    'launch',
    'Native worker launch is unconfirmed: ACP request failed (-32000): Please sign in',
    new Error('Uncertain launch'),
  );

  // While the process is still running (or stop is unconfirmed), preserve uncertainty.
  response.session.state = 'running';
  response.session.processPid = 4242;
  response.session.processStopped = false;
  assert.equal(await nativeReviewerFailure(original, read), original);

  response.session.state = 'failed';
  response.session.processPid = 4242;
  response.session.processStopped = false;
  assert.equal(await nativeReviewerFailure(original, read), original);

  // Once terminal state and confirmed process stop are observed, classify RUNNER_AUTH_REQUIRED.
  response.session.state = 'failed';
  response.session.processStopped = true;
  const error = await nativeReviewerFailure(original, read);
  assert.ok(error instanceof GatewayMethodError);
  assert.equal(error.code, 'RUNNER_AUTH_REQUIRED');
  assert.doesNotMatch(error.message, /Native reviewer stopped without a valid terminal signal/);
  assert.match(error.message, /antigravity on macpro requires authentication/i);
  assert.match(error.userAction ?? '', /macpro/);
  assert.match(error.userAction ?? '', /agy acp --login/);

  const rejection = publicationReviewLaunchRejectionFromError(error);
  assert.ok(rejection);
  assert.equal(rejection.code, 'RUNNER_AUTH_REQUIRED');
  assert.equal(rejection.userAction, error.userAction);

  // Without structured errorCode, redacted stderrTail is kept as explanatory text (not RUNNER_AUTH_REQUIRED).
  delete response.session.errorCode;
  delete response.session.errorUserAction;
  delete response.session.error;
  response.session.stderrTail = ['Helper script is not logged in'];
  const nonAuth = await nativeReviewerFailure(original, read);
  assert.ok(nonAuth instanceof ReviewerExitedError);
  assert.ok(nonAuth instanceof ReviewerStartupError);
  assert.equal(isRecoverableReviewStartupError(nonAuth), true);
  assert.match(nonAuth.message, /Helper script is not logged in/);

  // A post-startup exit (no `{ startup: true }`) stays plain ReviewerExitedError and is not startup-classified.
  const midTurnExit = reviewerExitForNativeSnapshot(response);
  assert.ok(midTurnExit instanceof ReviewerExitedError);
  assert.equal(midTurnExit instanceof ReviewerStartupError, false);
  assert.equal(isRecoverableReviewStartupError(midTurnExit), false);
});

test('classifyNativeReviewerProviderFailure uses only structured error fields and ignores free-form prose/stderr', () => {
  // Structured Codex httpConnectionFailed + HTTP 502 after turn.started.
  const http502 = classifyNativeReviewerProviderFailure(
    new Error('upstream connection failed', {
      cause: {
        error: { codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 502 } } },
        willRetry: false,
      },
    }),
    response,
  );
  assert.ok(http502 instanceof ReviewerProviderFailureError);
  assert.ok(http502 instanceof ReviewerExitedError);
  assert.equal(http502.code, 'httpConnectionFailed');
  assert.equal(http502.httpStatusCode, 502);
  assert.equal(isRecoverableReviewStartupError(http502), true);

  // Structured usageLimitExceeded, RUNNER_AUTH_REQUIRED, ACP -32000, and HTTP 503.
  const rateLimit = classifyNativeReviewerProviderFailure(
    new Error('Rate limit exceeded', {
      cause: { error: { codexErrorInfo: 'usageLimitExceeded' }, willRetry: false },
    }),
    response,
  );
  assert.ok(rateLimit instanceof ReviewerProviderFailureError);
  assert.equal(isRecoverableReviewStartupError(rateLimit), true);

  const acpAuth = classifyNativeReviewerProviderFailure(
    new Error('Please sign in', { cause: { error: { code: -32000 } } }),
    response,
  );
  assert.ok(acpAuth instanceof ReviewerProviderFailureError);
  assert.equal(acpAuth.code, '-32000');
  assert.equal(isRecoverableReviewStartupError(acpAuth), true);

  const http503 = classifyNativeReviewerProviderFailure(
    new Error('Service unavailable', { cause: { statusCode: 503 } }),
    response,
  );
  assert.ok(http503 instanceof ReviewerProviderFailureError);
  assert.equal(http503.httpStatusCode, 503);
  assert.equal(isRecoverableReviewStartupError(http503), true);

  // Unstructured error prose or stderrTail warnings must NOT classify as provider failures.
  const withNoisyStderr: NativeSessionReadResult = {
    ...response,
    session: {
      ...response.session,
      error: undefined,
      stderrTail: ['WARN: earlier probe saw HTTP 502 Bad Gateway; cooling down'],
    },
  };
  for (const text of [
    'Proxy response error 502',
    'HTTP 503 cooling down',
    'Missing environment variable: CODEX_LB_API_KEY',
    '504 Gateway Timeout',
    'Review failed after seeing rate limit note in diff',
  ]) {
    assert.equal(
      classifyNativeReviewerProviderFailure(new Error(text), withNoisyStderr),
      undefined,
      `unstructured message must not classify as provider failure: ${text}`,
    );
  }

  // Non-retryable policy refusal (cyberPolicy) must NOT classify as a retryable provider error.
  const policyRefusal = classifyNativeReviewerProviderFailure(
    new Error('This content was flagged for possible cybersecurity risk.', {
      cause: { error: { codexErrorInfo: 'cyberPolicy' }, willRetry: false },
    }),
    response,
  );
  assert.equal(policyRefusal, undefined);
});

test('readNativeWorkerCommandError inspects turn.completed.data.error for the exact commandId', async () => {
  current.agentContexts![0]!.nativeSession!.generation = 'created-generation';
  response.session.state = 'idle';
  response.session.processPid = 123;
  response.session.processStopped = false;
  delete response.session.error;
  response.events = [
    {
      sessionId: 'reserved',
      generation: 'created-generation',
      commandId: 'older-command',
      sequence: 1,
      at: '2026-10-27T17:21:58.000Z',
      type: 'turn.completed',
      status: 'failed',
      data: {
        status: 'failed',
        error: { message: 'foreign command 502', codexErrorInfo: 'serverOverloaded' },
      },
    },
    {
      sessionId: 'reserved',
      generation: 'created-generation',
      commandId: 'command',
      sequence: 2,
      at: '2026-10-27T17:21:59.552Z',
      type: 'turn.completed',
      status: 'failed',
      data: {
        status: 'failed',
        error: {
          message: 'Upstream proxy returned 502',
          codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 502 } },
        },
      },
    },
  ];
  const failure = await readNativeWorkerCommandError(current.id, 'review', 'reviewer');
  assert.equal(failure?.message, 'Upstream proxy returned 502');
  const classified = classifyNativeReviewerCommandFailure(failure, response, { startup: false });
  assert.ok(classified instanceof ReviewerProviderFailureError);
  assert.equal(classified.httpStatusCode, 502);
  assert.equal(isRecoverableReviewStartupError(classified), true);
});

test('continueNativeReviewCompletion classifies structured provider failures during completion re-ask', async () => {
  const ctx = current.agentContexts![0]!;
  ctx.status = 'working';
  ctx.taskFile = '.farmslot/tasks/t1/review.md';
  ctx.reviewResultFile = 'review-result.json';
  ctx.runnerSessionId = 'conversation';
  ctx.nativeCommandId = 'completion-cmd';
  ctx.nativeCommandText = 'finish review';
  ctx.nativeSession!.generation = 'created-generation';
  ctx.nativeSession!.commandId = 'completion-cmd';
  response.session.state = 'idle';
  response.session.processPid = 123;
  response.session.processStopped = false;
  delete response.session.error;
  response.commands = [
    {
      generation: 'created-generation',
      commandId: 'completion-cmd',
      state: 'failed',
      submitted: true,
      accepted: true,
      outcome: 'failed',
    },
  ];
  response.events = [
    {
      sessionId: 'reserved',
      generation: 'created-generation',
      commandId: 'completion-cmd',
      sequence: 1,
      at: '2026-10-27T17:22:00.000Z',
      type: 'turn.completed',
      status: 'failed',
      data: {
        status: 'failed',
        error: {
          message: 'Provider overloaded',
          codexErrorInfo: 'serverOverloaded',
        },
      },
    },
  ];

  let caught: unknown;
  try {
    await continueNativeReviewCompletion({
      runId: current.id,
      context: ctx,
      vars: { slotId: 'slot-1' } as never,
      snapshot: structuredClone(response),
      probe: { ok: false, code: 'non_terminal', message: 'not complete', signalFile: null },
      assertCurrent: () => {},
    });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof NativeReviewCompletionError);
  assert.ok(caught.cause instanceof ReviewerProviderFailureError);
  assert.equal(isRecoverableReviewStartupError(caught), true);
});

test('readNativeWorkerCommandFailureSummary preserves structured error metadata across message-only turn.completed and tracks turnStarted in one pass', async () => {
  current.agentContexts![0]!.nativeSession!.generation = 'created-generation';
  response.session.state = 'idle';
  response.session.processPid = 123;
  response.session.processStopped = false;
  delete response.session.error;

  // Page 1: foreign command turn.started + current command structured provider error.
  // Page 2: current command turn.started + message-only turn.completed.data.error.
  response.events = [
    {
      sessionId: 'reserved',
      generation: 'created-generation',
      commandId: 'older-command',
      sequence: 1,
      at: '2026-10-27T17:21:58.000Z',
      type: 'turn.started',
    },
    {
      sessionId: 'reserved',
      generation: 'created-generation',
      commandId: 'command',
      sequence: 2,
      at: '2026-10-27T17:21:59.000Z',
      type: 'error',
      text: 'Upstream 502 Bad Gateway',
      data: {
        error: { codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 502 } } },
        willRetry: false,
      },
    },
  ];
  response.hasMore = true;
  response.cursor = 500;
  duringRead = () => {
    response.events = [
      {
        sessionId: 'reserved',
        generation: 'created-generation',
        commandId: 'command',
        sequence: 501,
        at: '2026-10-27T17:21:59.500Z',
        type: 'turn.started',
      },
      {
        sessionId: 'reserved',
        generation: 'created-generation',
        commandId: 'command',
        sequence: 502,
        at: '2026-10-27T17:22:00.000Z',
        type: 'turn.completed',
        status: 'failed',
        data: {
          status: 'failed',
          error: { message: 'Turn failed after upstream disconnect' },
        },
      },
    ];
    response.hasMore = false;
    response.cursor = 502;
  };

  const summary = await readNativeWorkerCommandFailureSummary(current.id, 'review', 'reviewer');
  assert.equal(summary.turnStarted, true);
  assert.equal(summary.failure?.message, 'Turn failed after upstream disconnect');
  const classified = classifyNativeReviewerCommandFailure(summary.failure, response, {
    startup: !summary.turnStarted,
  });
  assert.ok(classified instanceof ReviewerProviderFailureError);
  assert.equal(classified.code, 'httpConnectionFailed');
  assert.equal(classified.httpStatusCode, 502);
  assert.equal(isRecoverableReviewStartupError(classified), true);
});

test('real ACP -32000 and Claude 429 adapter error payloads flow end-to-end into ReviewerProviderFailureError', async () => {
  current.agentContexts![0]!.nativeSession!.generation = 'created-generation';
  response.session.state = 'idle';
  response.session.processPid = 123;
  response.session.processStopped = false;
  delete response.session.error;

  // Exact event pair emitted by acp.ts on JSON-RPC -32000 rejection.
  response.events = [
    {
      sessionId: 'reserved',
      generation: 'created-generation',
      commandId: 'command',
      sequence: 1,
      at: '2026-10-27T17:22:00.000Z',
      type: 'error',
      text: 'ACP request failed (-32000): Please sign in',
      data: { error: { code: -32000, message: 'ACP request failed (-32000): Please sign in' } },
    },
    {
      sessionId: 'reserved',
      generation: 'created-generation',
      commandId: 'command',
      sequence: 2,
      at: '2026-10-27T17:22:00.100Z',
      type: 'turn.completed',
      status: 'failed',
      data: { error: { code: -32000, message: 'ACP request failed (-32000): Please sign in' } },
    },
  ];
  const acpSummary = await readNativeWorkerCommandFailureSummary(current.id, 'review', 'reviewer');
  const acpClassified = classifyNativeReviewerProviderFailure(acpSummary.failure, response);
  assert.ok(acpClassified instanceof ReviewerProviderFailureError);
  assert.equal(acpClassified.code, '-32000');
  assert.equal(isRecoverableReviewStartupError(acpClassified), true);

  // Exact event pair emitted by claude.ts on stream-json is_error result with status_code 429.
  response.events = [
    {
      sessionId: 'reserved',
      generation: 'created-generation',
      commandId: 'command',
      sequence: 1,
      at: '2026-10-27T17:22:01.000Z',
      type: 'turn.started',
    },
    {
      sessionId: 'reserved',
      generation: 'created-generation',
      commandId: 'command',
      sequence: 2,
      at: '2026-10-27T17:22:01.100Z',
      type: 'error',
      text: 'Rate limit exceeded',
      data: {
        subtype: 'error_during_execution',
        httpStatusCode: 429,
        error: { type: 'rate_limit_error', message: 'Too many requests' },
      },
    },
    {
      sessionId: 'reserved',
      generation: 'created-generation',
      commandId: 'command',
      sequence: 3,
      at: '2026-10-27T17:22:01.200Z',
      type: 'turn.completed',
      status: 'failed',
      data: {
        subtype: 'error_during_execution',
        isError: true,
        httpStatusCode: 429,
        error: { type: 'rate_limit_error', message: 'Too many requests' },
      },
    },
  ];
  const claudeSummary = await readNativeWorkerCommandFailureSummary(
    current.id,
    'review',
    'reviewer',
  );
  assert.equal(claudeSummary.turnStarted, true);
  const claudeClassified = classifyNativeReviewerProviderFailure(claudeSummary.failure, response);
  assert.ok(claudeClassified instanceof ReviewerProviderFailureError);
  assert.equal(claudeClassified.httpStatusCode, 429);
  assert.equal(isRecoverableReviewStartupError(claudeClassified), true);
});

test('transient willRetry: true error metadata does not bleed into a subsequent non-retryable terminal failure', async () => {
  current.agentContexts![0]!.nativeSession!.generation = 'created-generation';
  response.session.state = 'idle';
  response.session.processPid = 123;
  response.session.processStopped = false;
  delete response.session.error;

  response.events = [
    {
      sessionId: 'reserved',
      generation: 'created-generation',
      commandId: 'command',
      sequence: 1,
      at: '2026-10-27T17:22:00.000Z',
      type: 'turn.started',
    },
    {
      sessionId: 'reserved',
      generation: 'created-generation',
      commandId: 'command',
      sequence: 2,
      at: '2026-10-27T17:22:01.000Z',
      type: 'error',
      text: 'Transient upstream 502; retrying',
      data: {
        error: { codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 502 } } },
        willRetry: true,
      },
    },
    {
      sessionId: 'reserved',
      generation: 'created-generation',
      commandId: 'command',
      sequence: 3,
      at: '2026-10-27T17:22:05.000Z',
      type: 'turn.completed',
      status: 'failed',
      data: {
        status: 'failed',
        error: { message: 'Context window exceeded' },
      },
    },
  ];

  const summary = await readNativeWorkerCommandFailureSummary(current.id, 'review', 'reviewer');
  assert.equal(summary.turnStarted, true);
  assert.equal(summary.failure?.message, 'Context window exceeded');
  assert.equal(classifyNativeReviewerProviderFailure(summary.failure, response), undefined);
  const classified = classifyNativeReviewerCommandFailure(summary.failure, response, {
    startup: false,
  });
  assert.equal(classified instanceof ReviewerProviderFailureError, false);
  assert.equal(isRecoverableReviewStartupError(classified), false);
});

test('readNativeWorkerCommandFailureSummary honors startCursor and maxPages for bounded turn-start probes', async () => {
  current.agentContexts![0]!.nativeSession!.generation = 'created-generation';
  response.session.state = 'closed';
  response.session.processStopped = true;
  delete response.session.error;

  const cursorsSeen: Array<number | undefined> = [];
  let pageNum = 0;
  const customRead = async (
    _runId: string,
    _role?: string,
    _contextId?: string,
    history?: { after?: number; limit?: number },
  ): Promise<NativeSessionReadResult> => {
    cursorsSeen.push(history?.after);
    pageNum += 1;
    return {
      ...structuredClone(response),
      events: [],
      cursor: (history?.after ?? 0) + 500,
      hasMore: pageNum < 5,
    };
  };

  const summary = await readNativeWorkerCommandFailureSummary(
    current.id,
    'review',
    'reviewer',
    customRead,
    { startCursor: 1000, maxPages: 2, stopOnTurnStart: true },
  );
  assert.deepEqual(cursorsSeen, [1000, 1500]);
  assert.equal(summary.turnStarted, false);
  assert.equal(summary.truncated, true);
});

test('NATIVE_HOST_VERSION_SKEW is a recoverable review infrastructure error, never uncertain', async () => {
  const skew = Object.assign(
    new Error(
      'Native host on worker-node remained on an older runtime after waiting 600 s of 600 s.',
    ),
    { code: NATIVE_HOST_VERSION_SKEW },
  );
  assert.equal(findUncertainReviewerOperation(skew), undefined);
  assert.equal(isUncertainReviewerOperation(skew), false);
  assert.equal(isRecoverableReviewInfrastructureError(skew), true);
  assert.equal(await nativeReviewerFailure(skew, read), skew);
});
