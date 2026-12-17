import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, mock, test, type TestContext } from 'node:test';

import type { SlotVars } from '../core/config.js';
import { TMUX_FIELD_SEPARATOR } from '../core/tmux-fields.js';

import type {
  ObservabilityReading,
  RunnerActivity,
  RunnerSessionDeliveryState,
} from './observability-types.js';
import { makeVars } from './test-fixtures.js';

const vars = makeVars();
const target = 'test-1:dev';
// `list-windows -F` rows: the gateway separates index from name with
// TMUX_FIELD_SEPARATOR, so a window name holding a space stays one field.
const windowRows = (rows: string[][]) =>
  `${rows.map((fields) => fields.join(TMUX_FIELD_SEPARATOR)).join('\n')}\n`;
let windowInventory = windowRows([
  ['1', 'rev-codex'],
  ['2', 'review'],
  ['3', 'dev'],
]);
const message = 'Read and execute TASK.md in /tmp/repo/tasks/foo';

let activityReading: ObservabilityReading<RunnerActivity> | null = {
  value: 'idle',
  source: 'hook',
  confidence: 'high',
  observedAt: Date.now(),
};
let promptAcceptedReading: ObservabilityReading<boolean> | null = {
  value: true,
  source: 'hook',
  confidence: 'high',
  observedAt: Date.now(),
  exactPromptMatch: true,
};
let sessionDeliveryReading: ObservabilityReading<RunnerSessionDeliveryState> | null = null;
const callOrder: string[] = [];
let paneText = '❯\nctx:12%\n';
let paneCaptureCount = 0;
const paneCaptureCommands: string[] = [];
let paneClearsAfterSubmit = true;
let paneTextByCapture: string[] | null = null;
/** Scripts the pane by time or by what was sent; wins over every other pane source. */
let paneNow: ((command: string) => string) | null = null;
/** Overrides `activityReading` with a reading that changes over (virtual) time. */
let activityReadingProvider: (() => ObservabilityReading<RunnerActivity>) | null = null;
let paneTextAfterLiteralSend: string | null = null;
let paneTextAfterBareSend: string | null = null;
let handoffRequirePromptDigestValues: Array<boolean | undefined> = [];
let acceptDigestHandoff = false;
let acceptDigestHandoffAfterCall = Number.POSITIVE_INFINITY;
let handoffProbeCalls = 0;
let launchAckSnapshotReads = 0;
let grokPromptAcceptedCalls = 0;
let grokAcceptAfterInputProbes: number | undefined;
let grokPromptProbesAtInput = 0;
let grokPromptAcceptedAfterCall = Number.POSITIVE_INFINITY;
let grokPromptAcceptedAtMs = Number.POSITIVE_INFINITY;
let grokPromptAcceptanceBaselineMs = Date.now();
let grokBaselineFailure = false;
let grokActivityReads = 0;
let grokActivitySequence: RunnerActivity[] = ['idle'];
let failedPromptSends = 0;
let failedPromptSendExitCode = 85;
let foregroundCommand = 'claude';
let foregroundRunnerPresent = true;
let exitAfterLiteralSend = false;
let exitBeforeMutation = false;
let foregroundProbeUnknown = false;
const mutationRetryOptions: Array<boolean | undefined> = [];
const promptInputCommands: string[] = [];
let acknowledgePromptInput = false;
// How long each tmux input takes, as on a loaded CI runner.
let sendDelayMs = 0;
// readyTimeoutMs also bounds the whole delivery loop in wall-clock time. A loaded CI runner can
// spend 100 ms on one send, which ends the loop before the retry a test is about. Tests whose
// outcome is not the deadline get a budget they never reach; the two that wait it out keep theirs.
const deliveryBudgetMs = 10_000;

/**
 * Runs a send on a virtual clock. The send's real-time sleeps (1.5 s busy polls, 500 ms receipt
 * probes) are the only timers on this path, so each one is fired as soon as the event loop turns,
 * and Date.now() jumps with it. Deadlines and retry counts behave exactly as in wall-clock time.
 */
async function withVirtualTime<Result>(
  t: TestContext,
  send: () => Promise<Result>,
): Promise<Result> {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  let settled = false;
  const pump = (async () => {
    while (!settled) {
      await new Promise((resolve) => setImmediate(resolve));
      t.mock.timers.runAll();
    }
  })();
  try {
    return await send();
  } finally {
    settled = true;
    await pump;
    t.mock.timers.reset();
  }
}

beforeEach(() => {
  sendDelayMs = 0;
  paneCaptureCommands.length = 0;
  foregroundCommand = 'claude';
  foregroundRunnerPresent = true;
  exitAfterLiteralSend = false;
  exitBeforeMutation = false;
  foregroundProbeUnknown = false;
  mutationRetryOptions.length = 0;
  promptInputCommands.length = 0;
  acknowledgePromptInput = false;
  grokAcceptAfterInputProbes = undefined;
  grokPromptProbesAtInput = 0;
  grokBaselineFailure = false;
});

mock.module('./claude-observability.js', {
  namedExports: {
    // Pi delivery reads share the pane-move guard; these cases never move a session.
    sessionPaneMoveIsSafe: async () => true,
    claudeHookObservability: {
      promptAcceptanceMode: 'hook-digest',
      async getActivity() {
        callOrder.push('obs:getActivity');
        return activityReadingProvider ? activityReadingProvider() : activityReading;
      },
      async getContextPct() {
        return null;
      },
      async activeTool() {
        return null;
      },
      async lastTurnCompletedAt() {
        return null;
      },
      async promptAccepted() {
        callOrder.push('obs:promptAccepted');
        return promptAcceptedReading;
      },
      async getSessionDeliveryState() {
        callOrder.push('obs:getSessionDeliveryState');
        return sessionDeliveryReading;
      },
    },
  },
});

mock.module('./codex-observability.js', {
  namedExports: {
    codexSessionObservability: {
      promptAcceptanceMode: 'hook-digest',
      async getActivity() {
        callOrder.push('obs:getActivity');
        return activityReading;
      },
      async getContextPct() {
        return null;
      },
      async activeTool() {
        return null;
      },
      async lastTurnCompletedAt() {
        return null;
      },
      async promptAccepted() {
        callOrder.push('obs:promptAccepted');
        return promptAcceptedReading;
      },
      async promptAcceptedInSession() {
        callOrder.push('obs:promptAcceptedInSession');
        return null;
      },
      async getSessionDeliveryState() {
        callOrder.push('obs:getSessionDeliveryState');
        return sessionDeliveryReading;
      },
    },
  },
});

mock.module('./grok-observability.js', {
  namedExports: {
    grokLogObservability: {
      promptAcceptanceMode: 'native-text',
      async getActivity() {
        const index = Math.min(grokActivityReads, grokActivitySequence.length - 1);
        grokActivityReads += 1;
        return {
          value: grokActivitySequence[index] ?? 'idle',
          source: 'signal',
          confidence: 'high',
          observedAt: Date.now(),
        };
      },
      async getContextPct() {
        return null;
      },
      async activeTool() {
        return null;
      },
      async lastTurnCompletedAt() {
        return null;
      },
      async capturePromptAcceptanceBaseline() {
        callOrder.push('grok:baseline');
        if (grokBaselineFailure) throw new Error('Native clock unavailable');
        return grokPromptAcceptanceBaselineMs;
      },
      async promptAccepted(
        _vars: SlotVars,
        _target: string,
        _promptDigest: string,
        sinceMs: number,
      ) {
        grokPromptAcceptedCalls += 1;
        const accepted =
          (grokAcceptAfterInputProbes === undefined
            ? grokPromptAcceptedCalls >= grokPromptAcceptedAfterCall
            : promptInputCommands.length > 0 &&
              grokPromptAcceptedCalls - grokPromptProbesAtInput >= grokAcceptAfterInputProbes) &&
          grokPromptAcceptedAtMs >= sinceMs;
        return {
          value: accepted,
          source: 'signal',
          confidence: accepted ? 'high' : 'medium',
          observedAt: accepted ? grokPromptAcceptedAtMs : Date.now(),
          exactPromptMatch: accepted,
        };
      },
      async getSessionDeliveryState() {
        callOrder.push('grok:getSessionDeliveryState');
        return sessionDeliveryReading;
      },
    },
  },
});

mock.module('../core/exec.js', {
  namedExports: {
    EXEC_TIMEOUT_EXIT_CODE: 124,
    // Runner files come from the mocked shell below, as they would on a remote slot.
    slotFilesReadInProcess: () => false,
    isLocal: () => true,
    execLocal: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    // Reached transitively via methods/git.ts; kept consistent with execLocal above.
    execArgvOnSlot: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    execFileArgv: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    execOnSlot: async (_slotVars: SlotVars, cmd: string, options?: { noRetry?: boolean }) => {
      if (cmd.includes('send-keys') || cmd.includes('send-text') || cmd.includes('paste-buffer')) {
        if (sendDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, sendDelayMs));
        promptInputCommands.push(cmd);
        mutationRetryOptions.push(options?.noRetry);
        if (cmd.includes('execution-host guard') && !foregroundRunnerPresent)
          return { exitCode: 85, stdout: '', stderr: 'execution-host input guard refused' };
        callOrder.push('tmux:send');
        if (failedPromptSends > 0) {
          failedPromptSends -= 1;
          return { exitCode: failedPromptSendExitCode, stdout: '', stderr: 'target missing' };
        }
        if (acknowledgePromptInput) {
          grokPromptAcceptedAfterCall = grokPromptAcceptedCalls + 1;
          grokPromptAcceptedAtMs = Math.max(Date.now(), grokPromptAcceptanceBaselineMs + 1);
          promptAcceptedReading = {
            value: true,
            source: 'hook',
            confidence: 'high',
            observedAt: Date.now(),
            exactPromptMatch: true,
          };
        }
        // Literal typing or bracketed paste carries text; a bare send is a
        // key like Enter. The distinction is what separates fresh-send from
        // submit-existing in assertions.
        if (cmd.includes(' -l ') || cmd.includes('paste-buffer')) {
          if (grokAcceptAfterInputProbes !== undefined)
            grokPromptProbesAtInput = grokPromptAcceptedCalls;
          callOrder.push('tmux:send-literal');
          if (exitAfterLiteralSend) {
            foregroundCommand = 'zsh';
            foregroundRunnerPresent = false;
          }
          if (paneTextAfterLiteralSend !== null) paneText = paneTextAfterLiteralSend;
        } else if (paneTextAfterBareSend !== null) {
          paneText = paneTextAfterBareSend;
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (cmd.includes('#{pane_current_command}')) {
        callOrder.push('input:foreground');
        return {
          exitCode: 0,
          stdout: ['%1', '123', foregroundCommand].join(TMUX_FIELD_SEPARATOR),
          stderr: '',
        };
      }
      if (cmd.includes("'#{pane_id}'")) {
        return { exitCode: 0, stdout: '%1\n', stderr: '' };
      }
      if (cmd.includes('FARMSLOT_RUNNER_PATTERN=')) {
        callOrder.push('input:process');
        if (foregroundProbeUnknown)
          return { exitCode: 124, stdout: '', stderr: 'foreground process snapshot timed out' };
        const present = foregroundRunnerPresent;
        if (exitBeforeMutation) foregroundRunnerPresent = false;
        return {
          exitCode: present ? 0 : 1,
          stdout: present ? '456' : '',
          stderr: '',
        };
      }
      if (cmd.includes('capture-pane')) {
        callOrder.push('pane:capture');
        paneCaptureCommands.push(cmd);
        paneCaptureCount += 1;
        if (paneNow) {
          // Honour a `| tail -N` capture, so a tall pane's top can be cut off as on a slot.
          const tail = /\| tail -(\d+)/.exec(cmd);
          const pane = paneNow(cmd);
          return {
            exitCode: 0,
            stdout: tail ? pane.split('\n').slice(-Number(tail[1])).join('\n') : pane,
            stderr: '',
          };
        }
        const scriptedPane = paneTextByCapture?.[paneCaptureCount - 1];
        if (scriptedPane !== undefined) {
          return { exitCode: 0, stdout: scriptedPane, stderr: '' };
        }
        // Captures 1-2 show the scenario pane (decision + submit pre-check);
        // later captures model the composer clearing after a submit key —
        // unless a test pins paneClearsAfterSubmit=false to model a stuck buffer.
        if (paneCaptureCount > 2 && paneClearsAfterSubmit) {
          return { exitCode: 0, stdout: '❯\nctx:12%\n', stderr: '' };
        }
        return { exitCode: 0, stdout: paneText, stderr: '' };
      }
      if (cmd.includes('list-windows')) {
        return { exitCode: 0, stdout: windowInventory, stderr: '' };
      }
      if (cmd.includes("python3 - <<'PY'")) {
        callOrder.push('python:write');
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (cmd.includes('hooks.jsonl') || cmd.includes('stat -')) {
        return { exitCode: 0, stdout: '0', stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  },
});

// The readiness path must never ask a model about the pane.
let llmCalls = 0;
const llm = await import('../llm/index.js');
mock.module('../llm/index.js', {
  namedExports: {
    ...llm,
    callLLM: async () => {
      llmCalls += 1;
      throw new Error('no model may be asked about the pane');
    },
  },
});

mock.module('./prompt-delivery-evidence.js', {
  namedExports: {
    readRunnerPromptAcceptance: (await import('./prompt-delivery-evidence.js'))
      .readRunnerPromptAcceptance,
    readLaunchAckSignalSnapshot: async () => {
      launchAckSnapshotReads += 1;
      return { raw: null, status: null, mtimeNs: '0' };
    },
    probeRunnerHandoffAck: async (
      _slotVars: SlotVars,
      _target: string,
      _message: string,
      _sinceMs: number,
      opts: { requirePromptDigest?: boolean } = {},
    ) => {
      handoffProbeCalls += 1;
      handoffRequirePromptDigestValues.push(opts.requirePromptDigest);
      if (
        (acceptDigestHandoff || handoffProbeCalls >= acceptDigestHandoffAfterCall) &&
        opts.requirePromptDigest
      ) {
        return {
          accepted: true,
          reason: 'mocked exact prompt digest',
          source: 'hook-digest',
        };
      }
      return { accepted: false, reason: 'mocked handoff miss' };
    },
  },
});

const {
  PromptDeliveryUncertainError,
  execRunnerInput,
  resolvePrimaryWorkerTarget,
  runnerHasDurablePromptHandoff,
  runnerSupportsInitialPromptArg,
  sendRunnerInstructionSafely,
  sendRunnerInstructionWithOutcome,
  submitRunnerPrompt,
  getRunnerObservability,
  sendRunnerPostLaunchPrompt,
  withRunnerPromptMutationBoundary,
} = await import('./registry.js');

test('initial prompt capability rejects unknown runner ids', () => {
  assert.equal(runnerSupportsInitialPromptArg('claude'), true);
  assert.equal(runnerSupportsInitialPromptArg('unregistered-runner'), false);
});

test('post-launch paste preserves the full prompt, rechecks both input stages and requires exact acknowledgement', async () => {
  callOrder.length = 0;
  paneCaptureCount = 0;
  paneText = '❯\nctx:12%\n';
  paneTextByCapture = null;
  promptAcceptedReading = {
    value: false,
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
    exactPromptMatch: false,
  };
  acknowledgePromptInput = true;
  let mutations = 0;
  let entered!: () => void;
  let release!: () => void;
  const boundaryEntered = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const boundaryPersisted = new Promise<void>((resolve) => {
    release = resolve;
  });
  const delivery = withRunnerPromptMutationBoundary(
    async () => {
      mutations += 1;
      entered();
      await boundaryPersisted;
    },
    () =>
      sendRunnerPostLaunchPrompt(vars, target, 'codex', message, 'TASK.md', '[test]', {
        readyTimeoutMs: deliveryBudgetMs,
        stabilityPolls: 1,
        pollIntervalMs: 0,
        verifyWaitMs: 0,
        requirePromptDigest: true,
        softAcceptOnHandoffAck: false,
      }),
  );
  await boundaryEntered;
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(promptInputCommands.length, 0, 'no input before the durable boundary completes');
  } finally {
    release();
    await delivery;
  }
  assert.equal(mutations, 1);
  assert.equal(promptInputCommands.length, 2);
  assert.match(promptInputCommands[0]!, /paste-buffer -d -p/);
  assert.match(promptInputCommands[1]!, /send-keys -t '%1' Enter/);
  assert.ok(promptInputCommands.every((command) => command.includes('execution-host guard')));
  assert.deepEqual(mutationRetryOptions, [true, true]);
});

test('post-launch paste holds uncertain delivery if the runner exits before submit', async () => {
  callOrder.length = 0;
  paneCaptureCount = 0;
  paneText = '❯\nctx:12%\n';
  paneTextByCapture = null;
  promptAcceptedReading = {
    value: false,
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
    exactPromptMatch: false,
  };
  exitAfterLiteralSend = true;
  await assert.rejects(
    sendRunnerPostLaunchPrompt(vars, target, 'codex', message, 'TASK.md', '[test]', {
      readyTimeoutMs: deliveryBudgetMs,
      stabilityPolls: 1,
      pollIntervalMs: 0,
      verifyWaitMs: 0,
      requirePromptDigest: true,
      softAcceptOnHandoffAck: false,
    }),
    PromptDeliveryUncertainError,
  );
  assert.equal(promptInputCommands.length, 1, 'no submit is sent to the replacement shell');
  assert.match(promptInputCommands[0]!, /paste-buffer -d -p/);
});

for (const code of [85, 1]) {
  test(`post-launch paste ${code === 85 ? 'confirms untouched after guard refusal' : 'preserves uncertain input after a paste failure'}`, async (t) => {
    callOrder.length = 0;
    paneCaptureCount = 0;
    paneText = '❯\nctx:12%\n';
    paneTextByCapture = null;
    promptAcceptedReading = {
      value: false,
      source: 'hook',
      confidence: 'high',
      observedAt: Date.now(),
      exactPromptMatch: false,
    };
    failedPromptSends = 1;
    failedPromptSendExitCode = code;
    t.after(() => {
      failedPromptSends = 0;
      failedPromptSendExitCode = 85;
    });
    let started = 0;
    let untouched = 0;
    await assert.rejects(
      withRunnerPromptMutationBoundary(
        () => {
          started += 1;
        },
        () =>
          sendRunnerPostLaunchPrompt(vars, target, 'codex', message, 'TASK.md', '[test]', {
            readyTimeoutMs: deliveryBudgetMs,
            stabilityPolls: 1,
            pollIntervalMs: 0,
            verifyWaitMs: 0,
            requirePromptDigest: true,
            softAcceptOnHandoffAck: false,
          }),
        () => {
          untouched += 1;
        },
      ),
      (error) => {
        assert.ok(error instanceof Error);
        assert.equal(error instanceof PromptDeliveryUncertainError, code !== 85);
        return true;
      },
    );
    assert.equal(started, 1);
    assert.equal(untouched, code === 85 ? 1 : 0);
    assert.equal(promptInputCommands.length, 1, 'failed paste never submits');
  });
}

test('launch observation requires exact high-confidence acceptance and never touches the pane', async () => {
  const previousReading = promptAcceptedReading;
  try {
    for (const reading of [
      null,
      { value: false, confidence: 'high', exactPromptMatch: true },
      { value: true, confidence: 'low', exactPromptMatch: true },
      { value: true, confidence: 'high', exactPromptMatch: false },
      { value: true, confidence: 'high', exactPromptMatch: true },
    ] as const) {
      callOrder.length = 0;
      promptAcceptedReading = reading && { ...reading, source: 'hook', observedAt: Date.now() };
      const accepted = await sendRunnerInstructionSafely(
        vars,
        target,
        'claude',
        message,
        '[test]',
        1,
        { observeOnly: true, acceptanceSinceMs: Date.now() - 100 },
      );
      assert.equal(
        accepted,
        reading?.value === true && reading.confidence === 'high' && reading.exactPromptMatch,
      );
      const observedCalls = [...callOrder];
      assert.ok(observedCalls.length > 0, 'observe-only checked prompt acceptance');
      assert.ok(
        observedCalls.every((call) => call === 'obs:promptAccepted'),
        `observe-only touched another surface: ${observedCalls.join(', ')}`,
      );
    }
    callOrder.length = 0;
    await assert.rejects(
      sendRunnerInstructionSafely(vars, target, 'claude', message, '[test]', 1, {
        observeOnly: true,
      }),
      /requires a prompt acceptance boundary/,
    );
    assert.deepEqual(callOrder, []);
    let mutationStarts = 0;
    await withRunnerPromptMutationBoundary(
      () => {
        mutationStarts += 1;
      },
      () =>
        sendRunnerInstructionSafely(vars, target, 'claude', message, '[test]', 1, {
          observeOnly: true,
          acceptanceSinceMs: Date.now() - 100,
        }),
    );
    assert.equal(mutationStarts, 0);
  } finally {
    promptAcceptedReading = previousReading;
  }
});

test('sendRunnerInstructionSafely consults observability before pane on hook-authoritative idle', async () => {
  acknowledgePromptInput = true;
  callOrder.length = 0;
  paneCaptureCount = 0;
  activityReading = {
    value: 'idle',
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
  };
  promptAcceptedReading = {
    value: true,
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
    exactPromptMatch: false,
  };
  paneText = '›\nContext 88%\n';

  // Codex owns the pane-fallback decision path (Claude is hook-only per ADR-032 Phase 3): it
  // consults observability first, then the pane.
  const sent = await withRunnerPromptMutationBoundary(
    () => {
      callOrder.push('mutation:start');
    },
    () =>
      sendRunnerInstructionSafely(vars, target, 'codex', message, '[test]', 10_000, {
        forceBusyPoll: true,
      }),
  );

  assert.equal(sent, true);
  const obsPromptIdx = callOrder.indexOf('obs:promptAccepted');
  const obsActivityIdx = callOrder.indexOf('obs:getActivity');
  const firstPaneIdx = callOrder.indexOf('pane:capture');
  assert.ok(obsPromptIdx >= 0, `expected obs:promptAccepted in ${callOrder.join(',')}`);
  assert.ok(obsActivityIdx >= 0, `expected obs:getActivity in ${callOrder.join(',')}`);
  assert.ok(
    callOrder.includes('mutation:start'),
    `expected send boundary in ${callOrder.join(',')}`,
  );
  assert.ok(callOrder.indexOf('mutation:start') < callOrder.indexOf('tmux:send'));
  assert.ok(
    obsPromptIdx < firstPaneIdx,
    `obs promptAccepted should precede first pane capture; order=${callOrder.join(',')}`,
  );
});

test('resolvePrimaryWorkerTarget skips reviewer windows when falling back to session scan', async () => {
  const workerTarget = await resolvePrimaryWorkerTarget(vars);
  assert.equal(workerTarget, 'test-1:3');
});

test('primary worker discovery skips dev-server logs and fails when no worker window exists', async () => {
  try {
    windowInventory = windowRows([
      ['1', 'devserver-log'],
      ['2', 'rev-codex'],
      ['3', 'dev'],
    ]);
    assert.equal(await resolvePrimaryWorkerTarget(vars), 'test-1:3');
    windowInventory = windowRows([
      ['1', 'devserver-log'],
      ['2', 'rev-codex'],
    ]);
    await assert.rejects(() => resolvePrimaryWorkerTarget(vars), /no worker window/);
  } finally {
    windowInventory = windowRows([
      ['1', 'rev-codex'],
      ['2', 'review'],
      ['3', 'dev'],
    ]);
  }
});

test('structured post-launch sends require exact prompt evidence by default', async () => {
  let mutationStarts = 0;
  handoffRequirePromptDigestValues = [];
  paneCaptureCount = 0;
  paneText = '❯\nctx:12%\n';
  promptAcceptedReading = {
    value: true,
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
    exactPromptMatch: false,
  };
  await assert.rejects(
    withRunnerPromptMutationBoundary(
      () => {
        mutationStarts += 1;
      },
      () =>
        sendRunnerPostLaunchPrompt(vars, target, 'claude', message, 'TASK.md', '[test]', {
          readyTimeoutMs: deliveryBudgetMs,
          stabilityPolls: 1,
          pollIntervalMs: 0,
          verifyWaitMs: 0,
          maxAttempts: 1,
        }),
    ),
    /Exact prompt acknowledgement did not arrive/,
  );
  assert.equal(mutationStarts, 1);
  assert.ok(handoffRequirePromptDigestValues.every((value) => value === true));
  handoffRequirePromptDigestValues = [];
  paneCaptureCount = 0;
  acceptDigestHandoff = true;
  try {
    await sendRunnerPostLaunchPrompt(vars, target, 'claude', message, 'REVIEW.md', '[test]', {
      readyTimeoutMs: deliveryBudgetMs,
      stabilityPolls: 1,
      pollIntervalMs: 0,
      verifyWaitMs: 0,
      maxAttempts: 1,
    });
    assert.ok(handoffRequirePromptDigestValues.some((value) => value === true));
  } finally {
    acceptDigestHandoff = false;
  }
});

test('digest-required prompt delivery rejects cosmetic Claude pane acceptance', async (t) => {
  let mutationStarts = 0;
  t.after(() => {
    paneTextAfterLiteralSend = null;
    paneTextAfterBareSend = null;
    paneClearsAfterSubmit = true;
  });
  const reviewMessage = `${message}\nFollow REVIEW.md`;
  callOrder.length = 0;
  paneCaptureCount = 0;
  paneClearsAfterSubmit = false;
  paneText = '❯\nctx:12%\n';
  paneTextByCapture = null;
  paneTextAfterLiteralSend = `${reviewMessage}\n❯\nfs · Opus 5\n`;
  paneTextAfterBareSend = paneTextAfterLiteralSend;
  promptAcceptedReading = {
    value: false,
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
    exactPromptMatch: false,
  };

  // The first send alone outlasts a 100 ms delivery budget, as it did on a loaded CI runner.
  sendDelayMs = 150;
  await assert.rejects(
    withRunnerPromptMutationBoundary(
      () => {
        mutationStarts += 1;
        callOrder.push('mutation:start');
      },
      () =>
        sendRunnerPostLaunchPrompt(vars, target, 'claude', reviewMessage, 'REVIEW.md', '[test]', {
          readyTimeoutMs: deliveryBudgetMs,
          stabilityPolls: 1,
          pollIntervalMs: 0,
          verifyWaitMs: 0,
          maxAttempts: 2,
          requirePromptDigest: true,
        }),
    ),
    PromptDeliveryUncertainError,
  );

  assert.equal(callOrder.filter((entry) => entry === 'tmux:send-literal').length, 1);
  assert.deepEqual(mutationRetryOptions, [true, true]);
  assert.equal(mutationStarts, 2);
  assert.ok(callOrder.indexOf('mutation:start') < callOrder.indexOf('tmux:send-literal'));
  assert.equal(
    callOrder.filter((entry) => entry === 'tmux:send').length,
    2,
    'the retry should submit the existing composer, but pane cosmetics must not prove acceptance',
  );
});

test('digest-required prompt delivery rejects text left in the runner queue', async (t) => {
  t.after(() => {
    paneTextAfterLiteralSend = null;
    paneTextAfterBareSend = null;
    paneClearsAfterSubmit = true;
  });
  const reviewMessage = `${message}\nFollow REVIEW.md`;
  callOrder.length = 0;
  paneCaptureCount = 0;
  paneClearsAfterSubmit = false;
  paneText = '❯\nctx:12%\n';
  paneTextByCapture = null;
  paneTextAfterLiteralSend = `${reviewMessage}\ntab to queue message\n`;
  paneTextAfterBareSend = paneTextAfterLiteralSend;
  promptAcceptedReading = {
    value: false,
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
    exactPromptMatch: false,
  };

  await assert.rejects(
    sendRunnerPostLaunchPrompt(vars, target, 'claude', reviewMessage, 'REVIEW.md', '[test]', {
      readyTimeoutMs: deliveryBudgetMs,
      stabilityPolls: 1,
      pollIntervalMs: 0,
      verifyWaitMs: 0,
      maxAttempts: 1,
      requirePromptDigest: true,
    }),
    /Prompt delivery failed/,
  );
});

test('non-digest delivery never accepts a prompt left under the Codex queue hint', async (t) => {
  t.after(() => {
    paneTextAfterLiteralSend = null;
    paneTextAfterBareSend = null;
    paneClearsAfterSubmit = true;
    paneText = '❯\nctx:12%\n';
  });
  const taskMessage =
    'Read temp/tasks/feat/tat-3215-0601-200704/TASK.md and execute all steps. Mark each checkbox as you complete it.';
  callOrder.length = 0;
  paneCaptureCount = 0;
  paneClearsAfterSubmit = false;
  paneText = '› Ask Codex to do anything\n\n  ? for shortcuts\n';
  paneTextByCapture = null;
  // Captured Codex composer: the text stays unsent under the queue hint.
  paneTextAfterLiteralSend = `› ${taskMessage}\n\n\n  tab to queue message                                   100% context left\n`;
  paneTextAfterBareSend = paneTextAfterLiteralSend;
  promptAcceptedReading = {
    value: false,
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
    exactPromptMatch: false,
  };

  await assert.rejects(
    sendRunnerPostLaunchPrompt(vars, target, 'codex', taskMessage, 'TASK.md', '[test]', {
      readyTimeoutMs: deliveryBudgetMs,
      stabilityPolls: 1,
      pollIntervalMs: 0,
      verifyWaitMs: 0,
      maxAttempts: 1,
      requirePromptDigest: false,
    }),
    /Prompt delivery failed/,
  );
});

// Captured Codex 0.162.1: an earlier turn is still working and the prompt sits unsent.
const busyCodexComposer = (prompt: string) =>
  [
    '• Working (40s • esc to interrupt) · 1 background terminal running · /ps to view · /stop to close',
    '',
    `› ${prompt}`,
    '',
    '  GPT-6.1-Sol low · <path> · …',
    '  tab to queue message',
    '',
  ].join('\n');

for (const entry of [false, true]) {
  test(`non-digest delivery never accepts a busy Codex composer holding the prompt (${entry ? 'before the first send' : 'across retries'})`, async (t) => {
    t.after(() => {
      paneTextAfterLiteralSend = null;
      paneTextAfterBareSend = null;
      paneClearsAfterSubmit = true;
      paneText = '❯\nctx:12%\n';
    });
    const taskMessage = 'Read .agent/tasks/feat/tat-0000/REVIEW-FIX.md and fix every finding.';
    callOrder.length = 0;
    paneCaptureCount = 0;
    paneClearsAfterSubmit = false;
    paneText = entry
      ? busyCodexComposer(taskMessage)
      : '› Ask Codex to do anything\n\n  ? for shortcuts\n';
    paneTextByCapture = null;
    // Enter never submits here, so every attempt still sees the unsent prompt.
    paneTextAfterLiteralSend = busyCodexComposer(taskMessage);
    paneTextAfterBareSend = paneTextAfterLiteralSend;
    promptAcceptedReading = {
      value: false,
      source: 'hook',
      confidence: 'high',
      observedAt: Date.now(),
      exactPromptMatch: false,
    };

    await assert.rejects(
      sendRunnerPostLaunchPrompt(vars, target, 'codex', taskMessage, 'REVIEW-FIX.md', '[test]', {
        readyTimeoutMs: deliveryBudgetMs,
        stabilityPolls: 1,
        pollIntervalMs: 0,
        verifyWaitMs: 0,
        requirePromptDigest: false,
      }),
      /Prompt delivery failed/,
    );
    const typed = callOrder.filter((entry) => entry === 'tmux:send-literal').length;
    assert.equal(typed, entry ? 0 : 1, 'the unsent prompt is submitted, never typed again');
  });
}

test('digest-required prompt delivery does not accept pane-only task progress', async (t) => {
  const reviewMessage = `${message}\nFollow REVIEW.md`;
  callOrder.length = 0;
  paneCaptureCount = 0;
  paneClearsAfterSubmit = false;
  paneTextByCapture = null;
  paneText = `${reviewMessage}\n✻ Working…\n`;
  activityReading = {
    value: 'idle',
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
  };
  promptAcceptedReading = {
    value: false,
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
    exactPromptMatch: false,
  };
  t.after(() => {
    paneText = '❯\nctx:12%\n';
    paneClearsAfterSubmit = true;
  });

  await assert.rejects(
    sendRunnerPostLaunchPrompt(vars, target, 'claude', reviewMessage, 'REVIEW.md', '[test]', {
      // Waits out its budget on purpose: pane progress never proves delivery.
      readyTimeoutMs: 20,
      stabilityPolls: 1,
      pollIntervalMs: 0,
      verifyWaitMs: 0,
      maxAttempts: 1,
      requirePromptDigest: true,
    }),
    /did not reach a stable ready state|Prompt delivery failed/,
  );
  assert.equal(
    callOrder.filter((entry) => entry === 'tmux:send').length,
    0,
    'pane progress may hold transport, but it must neither prove delivery nor trigger a duplicate send',
  );
});

test('digest-required delivery waits for a delayed exact acknowledgement without spending send attempts', async (t) => {
  const reviewMessage = `${message}\nFollow REVIEW.md`;
  callOrder.length = 0;
  paneCaptureCount = 0;
  handoffProbeCalls = 0;
  acceptDigestHandoffAfterCall = 3;
  paneText = '❯\nctx:12%\n';
  paneTextByCapture = [
    '❯\nctx:12%\n',
    `${reviewMessage}\n✻ Working…\n`,
    `${reviewMessage}\n✻ Working…\n`,
  ];
  promptAcceptedReading = {
    value: false,
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
    exactPromptMatch: false,
  };
  t.after(() => {
    acceptDigestHandoffAfterCall = Number.POSITIVE_INFINITY;
    handoffProbeCalls = 0;
    paneTextByCapture = null;
    paneText = '❯\nctx:12%\n';
  });

  await sendRunnerPostLaunchPrompt(vars, target, 'claude', reviewMessage, 'REVIEW.md', '[test]', {
    readyTimeoutMs: deliveryBudgetMs,
    stabilityPolls: 1,
    pollIntervalMs: 1,
    verifyWaitMs: 0,
    maxAttempts: 1,
    requirePromptDigest: true,
  });

  assert.equal(
    callOrder.filter((entry) => entry === 'tmux:send').length,
    0,
    'visible task progress must hold transport while the exact digest arrives',
  );
  assert.ok(handoffProbeCalls >= 3, 'the delayed acknowledgement must be observed');
});

test('digest-required delivery accepts acknowledgement that arrives during retry ready wait', async (t) => {
  const reviewMessage = `${message}\nFollow REVIEW.md`;
  callOrder.length = 0;
  paneCaptureCount = 0;
  handoffProbeCalls = 0;
  paneClearsAfterSubmit = false;
  paneText = '❯\nctx:12%\n';
  paneTextByCapture = [
    '❯\nctx:12%\n',
    '❯\nctx:12%\n',
    '❯\nctx:12%\n',
    '✻ Working…\n',
    '✻ Working…\n',
  ];
  promptAcceptedReading = {
    value: false,
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
    exactPromptMatch: false,
  };
  // Miss the pre-send and immediate retry probes, then acknowledge while the
  // retry waits for an idle pane. The runner is busy because it accepted the task.
  acceptDigestHandoffAfterCall = 7;
  t.after(() => {
    acceptDigestHandoffAfterCall = Number.POSITIVE_INFINITY;
    handoffProbeCalls = 0;
    paneTextByCapture = null;
    paneText = '❯\nctx:12%\n';
    paneClearsAfterSubmit = true;
  });

  await sendRunnerPostLaunchPrompt(vars, target, 'claude', reviewMessage, 'REVIEW.md', '[test]', {
    readyTimeoutMs: deliveryBudgetMs,
    stabilityPolls: 1,
    pollIntervalMs: 1,
    verifyWaitMs: 0,
    maxAttempts: 2,
    requirePromptDigest: true,
  });

  assert.equal(
    callOrder.filter((entry) => entry === 'tmux:send-literal').length,
    1,
    'the delayed acknowledgement must prevent a duplicate prompt send',
  );
  assert.ok(handoffProbeCalls >= 7, 'the ready wait must observe the delayed acknowledgement');
});

test('sendRunnerPostLaunchPrompt honors an explicit null launch-ack baseline', async () => {
  launchAckSnapshotReads = 0;
  promptAcceptedReading = {
    value: true,
    source: 'hook',
    confidence: 'high',
    exactPromptMatch: true,
    observedAt: Date.now(),
  };

  await sendRunnerPostLaunchPrompt(vars, target, 'claude', message, 'TASK.md', '[test]', {
    launchAckSignalPath: '/tmp/SIGNAL.json',
    launchAckBaseline: null,
    readyTimeoutMs: deliveryBudgetMs,
    stabilityPolls: 1,
    pollIntervalMs: 0,
    verifyWaitMs: 0,
    maxAttempts: 1,
  });

  assert.equal(launchAckSnapshotReads, 0);
});

test('sendRunnerPostLaunchPrompt rechecks delayed Grok acceptance before retrying', async () => {
  grokAcceptAfterInputProbes = 2;
  callOrder.length = 0;
  paneCaptureCount = 0;
  paneClearsAfterSubmit = false;
  paneText = '';
  grokPromptAcceptedCalls = 0;
  grokPromptAcceptedAtMs = Number.POSITIVE_INFINITY;
  paneTextByCapture = null;
  // First pre-send probe and first post-send verification miss. The retry probe sees
  // the delayed native prompt-history record and must not type the task a second time.
  grokPromptAcceptedAfterCall = 4;

  await sendRunnerPostLaunchPrompt(vars, target, 'grok', message, 'TASK.md', '[test]', {
    readyTimeoutMs: deliveryBudgetMs,
    stabilityPolls: 1,
    pollIntervalMs: 0,
    verifyWaitMs: 0,
    maxAttempts: 2,
  });

  assert.equal(
    callOrder.filter((entry) => entry === 'tmux:send-literal').length,
    1,
    `delayed native acceptance must prevent duplicate typing; order=${callOrder.join(',')}`,
  );
  assert.ok(grokPromptAcceptedCalls >= 4, 'a post-input probe must observe native acceptance');
  paneClearsAfterSubmit = true;
  grokPromptAcceptedAfterCall = Number.POSITIVE_INFINITY;
  grokPromptAcceptedAtMs = Number.POSITIVE_INFINITY;
});

test('sendRunnerPostLaunchPrompt keeps post-send tolerance for Grok native acceptance', async (t) => {
  const now = Date.now();
  callOrder.length = 0;
  paneCaptureCount = 0;
  paneClearsAfterSubmit = true;
  paneText = '❯\nctx:12%\n';
  paneTextByCapture = null;
  grokPromptAcceptedCalls = 0;
  grokPromptAcceptedAfterCall = 1;
  grokPromptAcceptanceBaselineMs = now + 100;
  grokPromptAcceptedAtMs = now;
  t.after(() => {
    grokPromptAcceptedAfterCall = Number.POSITIVE_INFINITY;
    grokPromptAcceptedAtMs = Number.POSITIVE_INFINITY;
    grokPromptAcceptanceBaselineMs = Date.now();
  });

  await sendRunnerPostLaunchPrompt(vars, target, 'grok', message, 'TASK.md', '[test]', {
    readyTimeoutMs: deliveryBudgetMs,
    stabilityPolls: 1,
    pollIntervalMs: 0,
    verifyWaitMs: 0,
    maxAttempts: 1,
    requirePromptDigest: true,
  });

  assert.equal(
    callOrder.filter((entry) => entry === 'tmux:send-literal').length,
    1,
    `the exact turn inside the post-send tolerance must acknowledge the send; order=${callOrder.join(',')}`,
  );
});

test('sendRunnerPostLaunchPrompt keeps the provider clock when the slot clock is skewed', async (t) => {
  const slotClockNow = Date.now() + 3_600_000; // slot runs an hour ahead of the gateway
  callOrder.length = 0;
  paneCaptureCount = 0;
  paneClearsAfterSubmit = true;
  paneText = '❯\nctx:12%\n';
  paneTextByCapture = null;
  grokPromptAcceptedCalls = 0;
  grokPromptAcceptedAfterCall = 1;
  grokPromptAcceptanceBaselineMs = slotClockNow;
  // An identical earlier prompt, recorded a minute before this send on the SAME
  // provider clock. Lowering the cutoff with a gateway timestamp would let this
  // stale turn prove delivery of the new prompt.
  grokPromptAcceptedAtMs = slotClockNow - 60_000;
  t.after(() => {
    grokPromptAcceptedAfterCall = Number.POSITIVE_INFINITY;
    grokPromptAcceptedAtMs = Number.POSITIVE_INFINITY;
    grokPromptAcceptanceBaselineMs = Date.now();
  });

  await assert.rejects(
    sendRunnerPostLaunchPrompt(vars, target, 'grok', message, 'TASK.md', '[test]', {
      readyTimeoutMs: deliveryBudgetMs,
      stabilityPolls: 1,
      pollIntervalMs: 0,
      verifyWaitMs: 0,
      maxAttempts: 1,
      requirePromptDigest: true,
    }),
    PromptDeliveryUncertainError,
  );
});

test('sendRunnerPostLaunchPrompt does not treat native idle state as exact delivery', async () => {
  grokAcceptAfterInputProbes = 1;
  callOrder.length = 0;
  paneCaptureCount = 0;
  paneClearsAfterSubmit = false;
  paneText = '';
  paneTextByCapture = null;
  grokPromptAcceptedCalls = 0;
  grokPromptAcceptedAtMs = Number.POSITIVE_INFINITY;
  grokPromptAcceptedAfterCall = 3;

  await sendRunnerPostLaunchPrompt(vars, target, 'grok', message, 'TASK.md', '[test]', {
    readyTimeoutMs: deliveryBudgetMs,
    stabilityPolls: 1,
    pollIntervalMs: 0,
    verifyWaitMs: 0,
    maxAttempts: 1,
  });

  assert.equal(
    callOrder.filter((entry) => entry === 'tmux:send-literal').length,
    1,
    `native idle state must not substitute for exact prompt acceptance; order=${callOrder.join(',')}`,
  );
  paneTextByCapture = null;
  paneClearsAfterSubmit = true;
  grokPromptAcceptedAfterCall = Number.POSITIVE_INFINITY;
  grokPromptAcceptedAtMs = Number.POSITIVE_INFINITY;
});

test('sendRunnerInstructionSafely stops after exact native Grok acceptance', async () => {
  callOrder.length = 0;
  paneCaptureCount = 0;
  paneTextByCapture = null;
  grokPromptAcceptedCalls = 0;
  grokPromptAcceptedAfterCall = 1;
  grokPromptAcceptanceBaselineMs = 10_000;
  grokPromptAcceptedAtMs = 10_001;

  const delivered = await sendRunnerInstructionSafely(vars, target, 'grok', message, '[test]', 50);

  assert.equal(delivered, true);
  assert.ok(grokPromptAcceptedCalls >= 1);
  assert.equal(
    callOrder.filter((entry) => entry === 'tmux:send-literal').length,
    0,
    `an exact native match must not resend the instruction; order=${callOrder.join(',')}`,
  );
  grokPromptAcceptedAfterCall = Number.POSITIVE_INFINITY;
  grokPromptAcceptedAtMs = Number.POSITIVE_INFINITY;
  grokPromptAcceptanceBaselineMs = Date.now();
});

test('sendRunnerInstructionSafely does not suppress an intentional identical Grok resend', async () => {
  acknowledgePromptInput = true;
  callOrder.length = 0;
  paneCaptureCount = 0;
  paneTextByCapture = null;
  paneText = '';
  grokPromptAcceptedCalls = 0;
  grokPromptAcceptedAfterCall = 1;
  grokPromptAcceptanceBaselineMs = 10_000;
  grokPromptAcceptedAtMs = 9_000;

  const delivered = await sendRunnerInstructionSafely(vars, target, 'grok', message, '[test]', 50);

  assert.equal(delivered, true);
  assert.ok(
    callOrder.includes('tmux:send-literal'),
    `acceptance before this send call must not swallow an intentional resend; order=${callOrder.join(',')}`,
  );
  grokPromptAcceptedAfterCall = Number.POSITIVE_INFINITY;
  grokPromptAcceptedAtMs = Number.POSITIVE_INFINITY;
  grokPromptAcceptanceBaselineMs = Date.now();
});

test('sendRunnerInstructionSafely uses the remote Grok clock baseline', async () => {
  callOrder.length = 0;
  paneCaptureCount = 0;
  paneTextByCapture = null;
  grokPromptAcceptedCalls = 0;
  grokPromptAcceptedAfterCall = 1;
  grokPromptAcceptanceBaselineMs = 1_000;
  grokPromptAcceptedAtMs = 1_001;

  const delivered = await sendRunnerInstructionSafely(vars, target, 'grok', message, '[test]', 50);

  assert.equal(delivered, true);
  assert.ok(callOrder.includes('grok:baseline'));
  assert.equal(
    callOrder.filter((entry) => entry === 'tmux:send-literal').length,
    0,
    `remote acceptance after the remote baseline must prevent a duplicate send; order=${callOrder.join(',')}`,
  );
  grokPromptAcceptedAfterCall = Number.POSITIVE_INFINITY;
  grokPromptAcceptedAtMs = Number.POSITIVE_INFINITY;
  grokPromptAcceptanceBaselineMs = Date.now();
});

test('sendRunnerInstructionSafely bounds native Grok probes while the composer stays busy', async (t) => {
  callOrder.length = 0;
  paneCaptureCount = 0;
  paneTextByCapture = null;
  paneText = '';
  grokPromptAcceptedCalls = 0;
  grokPromptAcceptedAfterCall = Number.POSITIVE_INFINITY;
  grokPromptAcceptanceBaselineMs = 10_000;
  grokPromptAcceptedAtMs = Number.POSITIVE_INFINITY;
  grokActivityReads = 0;
  grokActivitySequence = ['tool-running'];

  const delivered = await withVirtualTime(t, () =>
    sendRunnerInstructionSafely(vars, target, 'grok', message, '[test]', 50),
  );

  assert.equal(delivered, false);
  assert.equal(grokPromptAcceptedCalls, 1, 'busy polling must not repeatedly scan Grok history');
  assert.equal(callOrder.includes('tmux:send-literal'), false);
  grokPromptAcceptanceBaselineMs = Date.now();
});

test('sendRunnerInstructionSafely honors native Grok acceptance after a busy wait', async (t) => {
  callOrder.length = 0;
  paneCaptureCount = 0;
  paneTextByCapture = null;
  paneText = '';
  grokPromptAcceptedCalls = 0;
  grokPromptAcceptedAfterCall = 2;
  grokPromptAcceptanceBaselineMs = 10_000;
  grokPromptAcceptedAtMs = 10_001;
  grokActivityReads = 0;
  grokActivitySequence = ['tool-running', 'idle'];

  const delivered = await withVirtualTime(t, () =>
    sendRunnerInstructionSafely(vars, target, 'grok', message, '[test]', 2_000),
  );

  assert.equal(delivered, true);
  assert.equal(grokPromptAcceptedCalls, 2);
  assert.equal(
    callOrder.includes('tmux:send-literal'),
    false,
    `the final native recheck must stop a duplicate send; order=${callOrder.join(',')}`,
  );
  paneTextByCapture = null;
  grokPromptAcceptedAfterCall = Number.POSITIVE_INFINITY;
  grokPromptAcceptedAtMs = Number.POSITIVE_INFINITY;
  grokPromptAcceptanceBaselineMs = Date.now();
});

test('buffered Cursor input remains unconfirmed without native prompt evidence', async (t) => {
  acknowledgePromptInput = true;
  callOrder.length = 0;
  paneCaptureCount = 0;
  paneTextByCapture = null;
  paneText = `❯ ${message}`;

  const delivered = await withVirtualTime(t, () =>
    sendRunnerInstructionSafely(vars, target, 'cursor', message, '[test]', 50, {
      forceBusyPoll: true,
    }),
  );

  assert.equal(delivered, false);
  assert.equal(
    callOrder.includes('tmux:send-literal'),
    false,
    `buffered Cursor text must be submitted, not duplicated; order=${callOrder.join(',')}`,
  );
  paneText = '❯\nctx:12%\n';
});

test('digest-required recovery still accepts native Grok prompt evidence', async () => {
  handoffRequirePromptDigestValues = [];
  grokPromptAcceptedCalls = 0;
  grokPromptAcceptedAfterCall = 1;
  grokPromptAcceptedAtMs = 5_001;

  const accepted = await runnerHasDurablePromptHandoff(vars, target, 'grok', message, Date.now(), {
    requirePromptDigest: true,
    promptAcceptanceBaselineMs: 5_000,
  });

  assert.equal(accepted.accepted, true);
  assert.equal(accepted.source, 'native-signal');
  assert.deepEqual(handoffRequirePromptDigestValues, [true]);
  grokPromptAcceptedAfterCall = Number.POSITIVE_INFINITY;
  grokPromptAcceptedAtMs = Number.POSITIVE_INFINITY;
});

test('digest-required recovery rejects hook activity without an exact digest', async () => {
  handoffRequirePromptDigestValues = [];
  promptAcceptedReading = {
    value: true,
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
  };

  const handoff = await runnerHasDurablePromptHandoff(vars, target, 'claude', message, Date.now(), {
    requirePromptDigest: true,
  });

  assert.equal(handoff.accepted, false);
  assert.match(handoff.reason, /digest-required handoff rejected/);
  assert.equal(callOrder.includes('obs:promptAccepted'), true);
  assert.deepEqual(handoffRequirePromptDigestValues, [true]);
});

test('sendRunnerInstructionSafely skips pane busy scrape when hook reports composing', async (t) => {
  callOrder.length = 0;
  paneCaptureCount = 0;
  activityReading = {
    value: 'composing',
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
  };
  promptAcceptedReading = {
    value: true,
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
  };

  const sent = await withVirtualTime(t, () =>
    sendRunnerInstructionSafely(vars, target, 'codex', message, '[test]', 50, {
      forceBusyPoll: true,
    }),
  );

  assert.equal(sent, false);
  assert.ok(callOrder.includes('obs:promptAccepted'));
  assert.ok(callOrder.includes('obs:getActivity'));
  assert.equal(
    callOrder.indexOf('python:write'),
    -1,
    `hook-busy path must not fresh-send; order=${callOrder.join(',')}`,
  );
});

test('codex retained delivery fails closed without an exact session state', async () => {
  callOrder.length = 0;
  paneCaptureCount = 0;
  sessionDeliveryReading = null;

  const sent = await sendRunnerInstructionSafely(vars, target, 'codex', message, '[test]', 20, {
    retainedSession: {
      sessionId: 'session-dev',
      sessionPath: '/sessions/session-dev.jsonl',
    },
  });

  assert.equal(sent, false);
  assert.ok(callOrder.includes('obs:getSessionDeliveryState'));
  assert.equal(callOrder.includes('tmux:send-literal'), false);
});

test('codex retained delivery proceeds for the exact idle session', async () => {
  acknowledgePromptInput = true;
  callOrder.length = 0;
  paneCaptureCount = 0;
  activityReading = {
    value: 'idle',
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
    sessionId: 'session-dev',
  };
  promptAcceptedReading = {
    value: false,
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
  };
  sessionDeliveryReading = {
    value: 'idle',
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
  };
  paneText = '›\nContext 12%\n';

  try {
    const sent = await sendRunnerInstructionSafely(
      vars,
      target,
      'codex',
      message,
      '[test]',
      5_000,
      {
        retainedSession: {
          sessionId: 'session-dev',
          sessionPath: '/sessions/session-dev.jsonl',
        },
      },
    );

    assert.equal(sent, true);
    assert.ok(callOrder.includes('obs:getSessionDeliveryState'));
    assert.ok(callOrder.includes('tmux:send-literal'));
  } finally {
    sessionDeliveryReading = null;
  }
});

test('grok retained delivery fails closed without an exact native session state', async () => {
  callOrder.length = 0;
  paneCaptureCount = 0;
  sessionDeliveryReading = null;

  const sent = await sendRunnerInstructionSafely(vars, target, 'grok', message, '[test]', 20, {
    retainedSession: {
      sessionId: 'session-dev',
      sessionPath: '/sessions/session-dev',
    },
  });

  assert.equal(sent, false);
  assert.ok(callOrder.includes('grok:getSessionDeliveryState'));
  assert.equal(callOrder.includes('tmux:send-literal'), false);
});

test('sendRunnerInstructionSafely prefers live pane over stale hook acceptance', async () => {
  acknowledgePromptInput = true;
  callOrder.length = 0;
  paneCaptureCount = 0;
  activityReading = {
    value: 'idle',
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
  };
  promptAcceptedReading = {
    value: true,
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
  };
  const needle = message.slice(0, 80);
  // Codex-format buffered composer (`›` marker + model line). Codex owns the pane-fallback path.
  paneText = `› ${needle}\ngpt-5-codex\n`;

  const sent = await sendRunnerInstructionSafely(vars, target, 'codex', message, '[test]');

  assert.equal(sent, true);
  assert.ok(callOrder.includes('obs:promptAccepted'));
  assert.ok(callOrder.includes('pane:capture'));
  assert.ok(callOrder.includes('tmux:send'));
  assert.equal(
    callOrder.indexOf('python:write'),
    -1,
    `stale hook acceptance must submit-existing, not fresh send; order=${callOrder.join(',')}`,
  );
});

test('sendRunnerInstructionSafely falls back to pane when hook activity is unknown', async () => {
  acknowledgePromptInput = true;
  callOrder.length = 0;
  paneCaptureCount = 0;
  activityReading = {
    value: 'unknown',
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
  };
  promptAcceptedReading = {
    value: true,
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
  };
  paneText = '›\nContext 88%\n';

  // Codex owns the pane-fallback path: an unknown hook activity falls back to the pane.
  const sent = await sendRunnerInstructionSafely(vars, target, 'codex', message, '[test]', 10_000, {
    forceBusyPoll: true,
  });

  assert.equal(sent, true);
  assert.ok(callOrder.includes('pane:capture'));
  assert.ok(callOrder.includes('obs:getActivity'));
});

test('sendRunnerInstructionSafely types the message when hook says not-accepted and the composer is empty', async () => {
  acknowledgePromptInput = true;
  callOrder.length = 0;
  paneCaptureCount = 0;
  activityReading = { value: 'idle', source: 'hook', confidence: 'high', observedAt: Date.now() };
  promptAcceptedReading = {
    value: false,
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
  };
  paneText = '❯\nctx:12%\n'; // empty composer — nothing buffered

  const sent = await sendRunnerInstructionSafely(vars, target, 'claude', message, '[test]');

  assert.equal(sent, true);
  assert.ok(callOrder.includes('pane:capture'), 'must check the pane before trusting pending');
  assert.ok(
    callOrder.includes('tmux:send-literal'),
    `an authoritative not-accepted reading with an EMPTY composer must TYPE the message — a bare Enter reports success while the instruction was never delivered; order=${callOrder.join(',')}`,
  );
});

test('a rejected tmux send leaves the prompt mutation boundary untouched', async (t) => {
  t.after(() => {
    failedPromptSends = 0;
    failedPromptSendExitCode = 85;
  });
  failedPromptSends = 1;
  paneCaptureCount = 0;
  activityReading = { value: 'idle', source: 'hook', confidence: 'high', observedAt: Date.now() };
  promptAcceptedReading = {
    value: false,
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
  };
  paneText = '❯\nctx:12%\n';
  let started = 0;
  let confirmedUntouched = 0;
  const sent = await withRunnerPromptMutationBoundary(
    () => {
      started += 1;
    },
    () => sendRunnerInstructionSafely(vars, target, 'claude', message, '[test]'),
    () => {
      confirmedUntouched += 1;
    },
  );
  assert.equal(sent, false);
  assert.equal(started, 1);
  assert.equal(confirmedUntouched, 1);
});

test('a rejected post-launch tmux send leaves the prompt mutation boundary untouched', async (t) => {
  t.after(() => {
    failedPromptSends = 0;
    failedPromptSendExitCode = 85;
  });
  failedPromptSends = 1;
  paneCaptureCount = 0;
  paneText = '❯\nctx:12%\n';
  promptAcceptedReading = {
    value: false,
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
  };
  let started = 0;
  let confirmedUntouched = 0;
  await assert.rejects(
    withRunnerPromptMutationBoundary(
      () => {
        started += 1;
      },
      () =>
        sendRunnerPostLaunchPrompt(vars, target, 'claude', message, 'TASK.md', '[test]', {
          readyTimeoutMs: deliveryBudgetMs,
          stabilityPolls: 1,
          pollIntervalMs: 0,
          verifyWaitMs: 0,
          maxAttempts: 1,
          requirePromptDigest: true,
        }),
      () => {
        confirmedUntouched += 1;
      },
    ),
    /Failed to send prompt/,
  );
  assert.equal(started, 1);
  assert.equal(confirmedUntouched, 1);
});

test('a failed submit leaves a typed prompt uncertain', async (t) => {
  t.after(() => {
    failedPromptSends = 0;
    failedPromptSendExitCode = 85;
  });
  failedPromptSends = 1;
  failedPromptSendExitCode = 1;
  paneCaptureCount = 0;
  paneText = '❯\nctx:12%\n';
  promptAcceptedReading = {
    value: false,
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
  };
  let started = 0;
  let confirmedUntouched = 0;
  await assert.rejects(
    withRunnerPromptMutationBoundary(
      () => {
        started += 1;
      },
      () =>
        sendRunnerPostLaunchPrompt(vars, target, 'claude', message, 'TASK.md', '[test]', {
          readyTimeoutMs: deliveryBudgetMs,
          stabilityPolls: 1,
          pollIntervalMs: 0,
          maxAttempts: 1,
          requirePromptDigest: true,
        }),
      () => {
        confirmedUntouched += 1;
      },
    ),
    /Failed to send prompt/,
  );
  assert.equal(started, 1);
  assert.equal(confirmedUntouched, 0);
});

test('sendRunnerInstructionSafely submits the buffered instruction when the pane shows it', async () => {
  acknowledgePromptInput = true;
  callOrder.length = 0;
  paneCaptureCount = 0;
  activityReading = { value: 'idle', source: 'hook', confidence: 'high', observedAt: Date.now() };
  promptAcceptedReading = {
    value: false,
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
  };
  paneText = `❯ ${message.slice(0, 80)}\nctx:12%\n`;

  const sent = await sendRunnerInstructionSafely(vars, target, 'claude', message, '[test]');

  assert.equal(sent, true);
  assert.ok(callOrder.includes('tmux:send'));
  assert.equal(
    callOrder.indexOf('tmux:send-literal'),
    -1,
    `a genuinely buffered instruction submits with Enter only — retyping would double the text; order=${callOrder.join(',')}`,
  );
});

test('loop path (forceBusyPoll) types the message when nothing is buffered', async () => {
  acknowledgePromptInput = true;
  callOrder.length = 0;
  paneCaptureCount = 0;
  activityReading = { value: 'idle', source: 'hook', confidence: 'high', observedAt: Date.now() };
  promptAcceptedReading = {
    value: false,
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
  };
  paneText = '❯\nctx:12%\n';

  const sent = await sendRunnerInstructionSafely(vars, target, 'claude', message, '[test]', 5000, {
    forceBusyPoll: true,
  });

  assert.equal(sent, true);
  assert.ok(
    callOrder.includes('tmux:send-literal'),
    `busy-aware loop with an empty composer must TYPE the message; order=${callOrder.join(',')}`,
  );
});

test('loop path (forceBusyPoll) submits a genuinely buffered instruction without retyping', async () => {
  acknowledgePromptInput = true;
  callOrder.length = 0;
  paneCaptureCount = 0;
  activityReading = { value: 'idle', source: 'hook', confidence: 'high', observedAt: Date.now() };
  promptAcceptedReading = {
    value: false,
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
  };
  paneText = `❯ ${message.slice(0, 80)}\nctx:12%\n`;

  const sent = await sendRunnerInstructionSafely(vars, target, 'claude', message, '[test]', 5000, {
    forceBusyPoll: true,
  });

  assert.equal(sent, true);
  assert.ok(callOrder.includes('tmux:send'));
  assert.equal(
    callOrder.indexOf('tmux:send-literal'),
    -1,
    `buffered instruction on the loop path submits with Enter only; order=${callOrder.join(',')}`,
  );
});

test('a transcript echo with an empty live composer gets the message typed fresh', async () => {
  acknowledgePromptInput = true;
  callOrder.length = 0;
  paneCaptureCount = 0;
  paneClearsAfterSubmit = true;
  activityReading = { value: 'idle', source: 'hook', confidence: 'high', observedAt: Date.now() };
  promptAcceptedReading = {
    value: false,
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
  };
  // The instruction sits in transcript history (outside the 12-line pending
  // tail) above an empty prompt: contains=true, pending=false, buffered=false.
  const filler = Array.from({ length: 14 }, (_, i) => `transcript line ${i}`).join('\n');
  paneText = `❯ ${message.slice(0, 80)}\n${filler}\n❯\n`;

  const sent = await sendRunnerInstructionSafely(vars, target, 'claude', message, '[test]');

  assert.equal(sent, true);
  assert.ok(
    callOrder.includes('tmux:send-literal'),
    `transcript echo must not satisfy delivery — type the message; order=${callOrder.join(',')}`,
  );
});

test('historical Grok progress does not suppress an identical new fix-pass prompt', async () => {
  acknowledgePromptInput = true;
  callOrder.length = 0;
  paneCaptureCount = 0;
  paneClearsAfterSubmit = true;
  paneTextByCapture = null;
  grokPromptAcceptedCalls = 0;
  grokPromptAcceptedAfterCall = Number.POSITIVE_INFINITY;
  grokPromptAcceptedAtMs = Number.POSITIVE_INFINITY;
  grokActivityReads = 0;
  grokActivitySequence = ['idle'];
  paneText = [
    `#1 ${message}`,
    'Read REVIEW-FIX.md',
    'Implemented the previous review findings.',
    '',
    '╭────────────────╮',
    '│ ❯              │',
    '╰────────────────╯',
  ].join('\n');

  const sent = await sendRunnerInstructionSafely(vars, target, 'grok', message, '[test]');

  assert.equal(sent, true);
  assert.ok(
    callOrder.includes('tmux:send-literal'),
    `an old identical turn must not satisfy this delivery generation; order=${callOrder.join(',')}`,
  );
  grokPromptAcceptedAfterCall = Number.POSITIVE_INFINITY;
  grokPromptAcceptedAtMs = Number.POSITIVE_INFINITY;
});

test('a persistently buffered composer fails loudly instead of concatenating a retype', async (t) => {
  callOrder.length = 0;
  paneCaptureCount = 0;
  paneClearsAfterSubmit = false; // submit keys never clear the buffer
  activityReading = { value: 'idle', source: 'hook', confidence: 'high', observedAt: Date.now() };
  // Non-authoritative observability routes through the fallback path into
  // sendRunnerInstructionWhenPaneClear — the branch whose stuck-guard this
  // test pins (the hook-authoritative fast path returns directly and would
  // pass even on the pre-fix concatenating behavior).
  promptAcceptedReading = null;
  paneText = `❯ ${message.slice(0, 80)}\nctx:12%\n`;

  const sent = await withVirtualTime(t, () =>
    sendRunnerInstructionSafely(vars, target, 'claude', message, '[test]'),
  );

  paneClearsAfterSubmit = true;
  assert.equal(sent, false, 'a stuck buffer is a delivery failure, not a success');
  assert.equal(
    callOrder.indexOf('tmux:send-literal'),
    -1,
    `never retype over a stuck buffer — the text would concatenate; order=${callOrder.join(',')}`,
  );
});

// --- ADR-032 Phase 3 claude hook-only send path ---

test('claude (hook-only) hook-idle with an EMPTY composer proves-empty then types the message', async () => {
  acknowledgePromptInput = true;
  callOrder.length = 0;
  paneCaptureCount = 0;
  activityReading = { value: 'idle', source: 'hook', confidence: 'high', observedAt: Date.now() };
  // Not a high-confidence digest match → not "already delivered". The pending selector treats an
  // authoritative not-accepted reading as possibly-buffered, so the loop MUST prove the composer
  // is empty (submit-existing → not-buffered) before typing fresh — never a blind concat.
  promptAcceptedReading = {
    value: false,
    source: 'hook',
    confidence: 'medium',
    observedAt: Date.now(),
  };
  paneText = '❯\nctx:12%\n'; // empty composer — nothing buffered
  const sent = await sendRunnerInstructionSafely(
    vars,
    target,
    'claude',
    message,
    '[test]',
    10_000,
    {
      forceBusyPoll: true,
    },
  );
  assert.equal(sent, true);
  // The idle/pending DECISION was resolved from hooks only.
  assert.ok(
    callOrder.includes('obs:getActivity') && callOrder.includes('obs:promptAccepted'),
    `expected hook reads to drive the decision; order=${callOrder.join(',')}`,
  );
  // Composer proven empty → the message is TYPED fresh (a bare Enter would report a false
  // delivery success for an instruction that was never sent).
  assert.ok(
    callOrder.includes('tmux:send-literal'),
    `an empty composer must get the message typed; order=${callOrder.join(',')}`,
  );
});

test('hook-only idle preserves ANSI before ignoring a dim prompt suggestion', async () => {
  acknowledgePromptInput = true;
  callOrder.length = 0;
  paneCaptureCount = 0;
  paneClearsAfterSubmit = false;
  paneTextAfterLiteralSend = '❯\nctx:12%\n';
  activityReading = { value: 'idle', source: 'hook', confidence: 'high', observedAt: Date.now() };
  promptAcceptedReading = {
    value: false,
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
  };
  const rule = '─'.repeat(40);
  paneText = `${rule}\n❯ \x1b[2mOpen the task PR.\x1b[0m\n${rule}\n  farm status`;
  try {
    const sent = await sendRunnerInstructionSafely(vars, target, 'claude', message, '[test]', 20);
    assert.equal(sent, true);
    assert.ok(paneCaptureCommands.some((cmd) => cmd.includes('capture-pane -p -e')));
    assert.ok(callOrder.includes('tmux:send-literal'));
    assert.ok(callOrder.includes('obs:promptAccepted'));
  } finally {
    paneClearsAfterSubmit = true;
    paneTextAfterLiteralSend = null;
  }
});

test('claude (hook-only) hook-idle with a BUFFERED composer submits it without retyping (no concat)', async () => {
  acknowledgePromptInput = true;
  callOrder.length = 0;
  paneCaptureCount = 0;
  paneClearsAfterSubmit = true;
  activityReading = { value: 'idle', source: 'hook', confidence: 'high', observedAt: Date.now() };
  promptAcceptedReading = {
    value: false,
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
  };
  paneText = `❯ ${message.slice(0, 80)}\nctx:12%\n`; // the instruction is buffered in the composer
  const sent = await sendRunnerInstructionSafely(vars, target, 'claude', message, '[test]', 5000, {
    forceBusyPoll: true,
  });
  assert.equal(sent, true);
  assert.ok(callOrder.includes('tmux:send'), `expected a submit key; order=${callOrder.join(',')}`);
  assert.equal(
    callOrder.indexOf('tmux:send-literal'),
    -1,
    `a genuinely buffered instruction submits with Enter only — retyping would double the text; order=${callOrder.join(',')}`,
  );
});

test('claude (hook-only) hook-idle fails loudly on a stuck buffer instead of retyping', async (t) => {
  callOrder.length = 0;
  paneCaptureCount = 0;
  paneClearsAfterSubmit = false; // submit keys never clear the buffer → stuck
  activityReading = { value: 'idle', source: 'hook', confidence: 'high', observedAt: Date.now() };
  promptAcceptedReading = {
    value: false,
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
  };
  paneText = `❯ ${message.slice(0, 80)}\nctx:12%\n`;
  try {
    const sent = await withVirtualTime(t, () =>
      sendRunnerInstructionSafely(vars, target, 'claude', message, '[test]', 5000, {
        forceBusyPoll: true,
      }),
    );
    assert.equal(sent, false, 'a stuck buffer is a delivery failure, not a success');
    assert.equal(
      callOrder.indexOf('tmux:send-literal'),
      -1,
      `never retype over a stuck buffer — the text would concatenate; order=${callOrder.join(',')}`,
    );
  } finally {
    paneClearsAfterSubmit = true;
  }
});

test('claude (hook-only) degraded (hook unknown) holds the send instead of pane fallback', async (t) => {
  callOrder.length = 0;
  paneCaptureCount = 0;
  activityReading = {
    value: 'unknown',
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
  };
  promptAcceptedReading = null;
  paneText = '❯\nctx:12%\n';
  // Small timeout so the degraded hold resolves fast.
  const sent = await withVirtualTime(t, () =>
    sendRunnerInstructionSafely(vars, target, 'claude', message, '[test]', 20, {
      forceBusyPoll: true,
    }),
  );
  assert.equal(sent, false);
  assert.equal(
    callOrder.indexOf('tmux:send'),
    -1,
    `degraded hold must not send into a blind composer; order=${callOrder.join(',')}`,
  );
  assert.ok(callOrder.includes('obs:getActivity'));
});

test('claude (hook-only) exact retained session idle permits delivery after transient activity expires', async () => {
  acknowledgePromptInput = true;
  callOrder.length = 0;
  paneCaptureCount = 0;
  activityReading = null;
  promptAcceptedReading = {
    value: false,
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
  };
  sessionDeliveryReading = {
    value: 'idle',
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now() - 180_000,
  };
  paneText = '❯\nctx:12%\n';
  try {
    const sent = await sendRunnerInstructionSafely(
      vars,
      target,
      'claude',
      message,
      '[test]',
      5_000,
      {
        retainedSession: {
          sessionId: 'session-dev',
          sessionPath: '/sessions/session-dev.jsonl',
        },
      },
    );
    assert.equal(sent, true);
    assert.ok(callOrder.includes('obs:getSessionDeliveryState'));
    assert.ok(callOrder.includes('tmux:send-literal'));
  } finally {
    sessionDeliveryReading = null;
  }
});

test('claude (hook-only) uses fresh matching activity when retained session state is unavailable', async () => {
  acknowledgePromptInput = true;
  callOrder.length = 0;
  paneCaptureCount = 0;
  activityReading = {
    value: 'idle',
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
    sessionId: 'session-dev',
  };
  promptAcceptedReading = {
    value: false,
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
  };
  sessionDeliveryReading = null;
  paneText = '❯\nctx:12%\n';
  const sent = await sendRunnerInstructionSafely(vars, target, 'claude', message, '[test]', 5_000, {
    retainedSession: {
      sessionId: 'session-dev',
      sessionPath: '/sessions/session-dev.jsonl',
    },
  });
  assert.equal(sent, true);
  assert.equal(callOrder.includes('obs:getSessionDeliveryState'), false);
  assert.ok(callOrder.includes('tmux:send-literal'));
});

test('claude (hook-only) rejects fresh activity from a different retained session', async (t) => {
  callOrder.length = 0;
  paneCaptureCount = 0;
  activityReading = {
    value: 'idle',
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
    sessionId: 'different-session',
  };
  promptAcceptedReading = {
    value: false,
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
  };
  sessionDeliveryReading = null;
  paneText = '❯\nctx:12%\n';
  const sent = await withVirtualTime(t, () =>
    sendRunnerInstructionSafely(vars, target, 'claude', message, '[test]', 20, {
      retainedSession: {
        sessionId: 'session-dev',
        sessionPath: '/sessions/session-dev.jsonl',
      },
    }),
  );
  assert.equal(sent, false);
  assert.equal(callOrder.includes('obs:getSessionDeliveryState'), true);
  assert.equal(callOrder.includes('tmux:send-literal'), false);
});

test('claude (hook-only) does not let sessionless statusline activity bypass retained binding', async (t) => {
  callOrder.length = 0;
  paneCaptureCount = 0;
  activityReading = {
    value: 'idle',
    source: 'statusline',
    confidence: 'high',
    observedAt: Date.now(),
  };
  promptAcceptedReading = {
    value: false,
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
  };
  sessionDeliveryReading = null;
  paneText = '❯\nctx:12%\n';
  const sent = await withVirtualTime(t, () =>
    sendRunnerInstructionSafely(vars, target, 'claude', message, '[test]', 20, {
      retainedSession: {
        sessionId: 'session-dev',
        sessionPath: '/sessions/session-dev.jsonl',
      },
    }),
  );
  assert.equal(sent, false);
  assert.equal(callOrder.includes('obs:getSessionDeliveryState'), true);
  assert.equal(callOrder.includes('tmux:send-literal'), false);
});

test('claude (hook-only) does not use retained idle without an exact session binding', async (t) => {
  callOrder.length = 0;
  paneCaptureCount = 0;
  activityReading = null;
  promptAcceptedReading = {
    value: false,
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
  };
  sessionDeliveryReading = {
    value: 'idle',
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now() - 180_000,
  };
  paneText = '❯\nctx:12%\n';
  try {
    const sent = await withVirtualTime(t, () =>
      sendRunnerInstructionSafely(vars, target, 'claude', message, '[test]', 20),
    );
    assert.equal(sent, false);
    assert.equal(callOrder.includes('obs:getSessionDeliveryState'), false);
    assert.equal(callOrder.includes('tmux:send-literal'), false);
  } finally {
    sessionDeliveryReading = null;
  }
});

test('claude (hook-only) holds instead of concatenating onto FOREIGN composer draft', async (t) => {
  // Finding #1: the pending selector only knows whether OUR message is buffered. An operator draft
  // (foreign text the hook signal cannot see) sitting in the composer returns not-buffered, and the
  // pre-fix loop would type the message straight into the occupied composer → concatenation. The
  // composer-empty guard must hold instead.
  callOrder.length = 0;
  paneCaptureCount = 0;
  paneClearsAfterSubmit = false; // foreign draft persists across captures
  activityReading = { value: 'idle', source: 'hook', confidence: 'high', observedAt: Date.now() };
  promptAcceptedReading = {
    value: false,
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
  };
  // Draft text that is NOT our instruction and NOT an idle/busy marker.
  paneText = '❯ wait, let me double check the deploy first\nctx:12%\n';
  try {
    const sent = await withVirtualTime(t, () =>
      sendRunnerInstructionSafely(vars, target, 'claude', message, '[test]', 20, {
        forceBusyPoll: true,
      }),
    );
    assert.equal(sent, false, 'foreign composer draft must hold the send, not concatenate');
    assert.equal(
      callOrder.indexOf('tmux:send-literal'),
      -1,
      `never type into a composer holding foreign draft text; order=${callOrder.join(',')}`,
    );
  } finally {
    paneClearsAfterSubmit = true;
  }
});

test('claude (hook-only) degraded hold with a run context persists an ADR-031 audit record', async (t) => {
  // Finding #4: a degraded hold must reach the intelligence-action audit (persisted to disk), not
  // just a console warning, whenever the caller supplies a runId.
  const previous = process.env.FARMSLOT_INTELLIGENCE_AUDIT_DIR;
  const auditDir = mkdtempSync(path.join(tmpdir(), 'farmslot-obs-degraded-audit-'));
  process.env.FARMSLOT_INTELLIGENCE_AUDIT_DIR = auditDir;
  t.after(async () => {
    if (previous === undefined) delete process.env.FARMSLOT_INTELLIGENCE_AUDIT_DIR;
    else process.env.FARMSLOT_INTELLIGENCE_AUDIT_DIR = previous;
    await rm(auditDir, { recursive: true, force: true });
  });

  callOrder.length = 0;
  paneCaptureCount = 0;
  activityReading = {
    value: 'unknown',
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
  };
  promptAcceptedReading = null;
  paneText = '❯\nctx:12%\n';
  const sent = await withVirtualTime(t, () =>
    sendRunnerInstructionSafely(vars, target, 'claude', message, '[test]', 20, {
      forceBusyPoll: true,
      recovery: { runId: 'run-audit-xyz' },
    }),
  );
  assert.equal(sent, false);
  // Compute the audit path directly (do NOT import audit-writer at module scope — that would
  // transitively load the real gateway modules before mock.module() applies and poison the mocks).
  const day = new Date().toISOString().slice(0, 10);
  const auditPath = path.join(auditDir, `${day}.ndjson`);
  const raw = await readFile(auditPath, 'utf8');
  const record = raw
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .find((entry) => entry.runId === 'run-audit-xyz');
  assert.ok(record, `expected a persisted degraded-hold audit record in ${auditPath}`);
  assert.equal(record.verdict?.patternId, 'observability-degraded-hold');
  assert.equal(record.tier, 'deterministic');
});

test('claude (hook-only) holds when the composer state is UNKNOWN (no prompt marker), never fresh-sends', async (t) => {
  // Finding #1: a pane with no prompt marker cannot be POSITIVELY confirmed empty. The pre-fix
  // `runnerPaneComposerHasDraft` returned false (= no draft = safe) for a missing marker, so the
  // loop would fresh-type into an unseen buffer. The three-state read must hold instead.
  callOrder.length = 0;
  paneCaptureCount = 0;
  paneClearsAfterSubmit = false; // marker-less pane persists across captures
  activityReading = { value: 'idle', source: 'hook', confidence: 'high', observedAt: Date.now() };
  promptAcceptedReading = {
    value: false,
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
  };
  paneText = 'scrollback with no prompt line\nstill no marker here\n';
  try {
    const sent = await withVirtualTime(t, () =>
      sendRunnerInstructionSafely(vars, target, 'claude', message, '[test]', 20, {
        forceBusyPoll: true,
      }),
    );
    assert.equal(sent, false, 'an unknown composer state must hold, not fresh-send');
    assert.equal(
      callOrder.indexOf('tmux:send-literal'),
      -1,
      `never type into a composer whose state is unknown; order=${callOrder.join(',')}`,
    );
  } finally {
    paneClearsAfterSubmit = true;
  }
});

test('claude (hook-only) foreign-draft hold records a composer-draft audit cause, not a hook lapse', async (t) => {
  // Finding #5: a healthy-hook foreign-draft hold must record its own audit cause
  // (`composer-draft-hold`), distinct from a hook lapse (`observability-degraded-hold`).
  const previous = process.env.FARMSLOT_INTELLIGENCE_AUDIT_DIR;
  const auditDir = mkdtempSync(path.join(tmpdir(), 'farmslot-composer-draft-audit-'));
  process.env.FARMSLOT_INTELLIGENCE_AUDIT_DIR = auditDir;
  t.after(async () => {
    if (previous === undefined) delete process.env.FARMSLOT_INTELLIGENCE_AUDIT_DIR;
    else process.env.FARMSLOT_INTELLIGENCE_AUDIT_DIR = previous;
    await rm(auditDir, { recursive: true, force: true });
  });

  callOrder.length = 0;
  paneCaptureCount = 0;
  paneClearsAfterSubmit = false; // foreign draft persists across captures
  activityReading = { value: 'idle', source: 'hook', confidence: 'high', observedAt: Date.now() };
  promptAcceptedReading = {
    value: false,
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
  };
  paneText = '❯ wait, let me double check the deploy first\nctx:12%\n';
  try {
    const sent = await withVirtualTime(t, () =>
      sendRunnerInstructionSafely(vars, target, 'claude', message, '[test]', 20, {
        forceBusyPoll: true,
        recovery: { runId: 'run-composer-draft' },
      }),
    );
    assert.equal(sent, false);
    const day = new Date().toISOString().slice(0, 10);
    const auditPath = path.join(auditDir, `${day}.ndjson`);
    const raw = await readFile(auditPath, 'utf8');
    const record = raw
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .find((entry) => entry.runId === 'run-composer-draft');
    assert.ok(record, `expected a persisted composer-draft-hold audit record in ${auditPath}`);
    assert.equal(
      record.verdict?.patternId,
      'composer-draft-hold',
      'a healthy-hook composer hold must not be recorded as a hook lapse',
    );
  } finally {
    paneClearsAfterSubmit = true;
  }
});

test('claude (hook-only) with high-confidence digest match reports already-delivered without resending', async () => {
  callOrder.length = 0;
  paneCaptureCount = 0;
  activityReading = { value: 'idle', source: 'hook', confidence: 'high', observedAt: Date.now() };
  promptAcceptedReading = {
    value: true,
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
  };
  const sent = await sendRunnerInstructionSafely(
    vars,
    target,
    'claude',
    message,
    '[test]',
    10_000,
    {
      forceBusyPoll: true,
    },
  );
  assert.equal(sent, true);
  assert.equal(
    callOrder.indexOf('tmux:send'),
    -1,
    `already-delivered must not resend; order=${callOrder.join(',')}`,
  );
});

// TAT-4092 (run 35bc96ea, Codex 0.162): the first prompt was accepted and Codex
// was working, but the pane had scrolled the prompt's head away and only named
// files it read, so each retry typed the whole prompt into Codex's queue.
const tat4092Message =
  'Read temp/tasks/feat/tat-4092-1009-135016/TASK.md first: it holds the ticket, acceptance criteria, and the mark instructions, and points at the execution checklist to follow step by step. Use Node 22 for every node/npm/npx command (bash temp/farmslot/n22 <cmd>). After each checklist step, run temp/tasks/feat/tat-4092-1009-135016/mark N before continuing.';
const tat4092IdlePane = [
  '',
  '› ',
  '',
  '  GPT-6.1-Sol high · ~/dev/metamask/va-mmcx-terminal-3',
  '  ? for shortcuts',
  '',
].join('\n');
// The snapshot pane with its queued duplicate removed: the state the first retry saw.
const tat4092WorkingPane = [
  '  (bash temp/farmslot/n22 <cmd>). After each checklist step, run temp/tasks/',
  '  feat/tat-4092-1009-135016/mark N before continuing.',
  '',
  '',
  '• I’ll read the task first, follow its checklist in order, and mark each',
  '  completed step. I’ll use the Node 22 wrapper for all Node, npm, and npx',
  '  commands, and apply the unslop skill to written updates.',
  '',
  '• Explored',
  '  └ Read TASK.md, SKILL.md (unslop skill)',
  '    + Show details',
  '',
  '• Working (6s • esc to interrupt)',
  '',
  '',
  '› ',
  '',
  '',
  '  GPT-6.1-Sol high · ~/dev/metamask/va-mmcx-terminal-3 · ⠼',
  '  tab to queue message',
  '',
].join('\n');

for (const acknowledged of [false, true]) {
  test(`a Codex retry never resends once the runner works on the first prompt (ack ${acknowledged ? 'late' : 'missing'})`, async (t) => {
    callOrder.length = 0;
    paneCaptureCount = 0;
    handoffProbeCalls = 0;
    paneClearsAfterSubmit = false;
    paneTextByCapture = null;
    paneText = tat4092IdlePane;
    paneTextAfterLiteralSend = tat4092WorkingPane;
    acceptDigestHandoffAfterCall = acknowledged ? 6 : Number.POSITIVE_INFINITY;
    promptAcceptedReading = {
      value: false,
      source: 'hook',
      confidence: 'high',
      observedAt: Date.now(),
      exactPromptMatch: false,
    };
    t.after(() => {
      acceptDigestHandoffAfterCall = Number.POSITIVE_INFINITY;
      handoffProbeCalls = 0;
      paneTextAfterLiteralSend = null;
      paneClearsAfterSubmit = true;
      paneText = '❯\nctx:12%\n';
    });

    const delivery = sendRunnerPostLaunchPrompt(
      vars,
      target,
      'codex',
      tat4092Message,
      'temp/tasks/feat/tat-4092-1009-135016/TASK.md',
      '[test]',
      {
        // The ack-missing case waits out this budget on purpose: a working runner holds every retry.
        readyTimeoutMs: 300,
        stabilityPolls: 1,
        pollIntervalMs: 1,
        verifyWaitMs: 0,
        maxAttempts: 3,
        requirePromptDigest: true,
      },
    );
    if (acknowledged) await delivery;
    else await assert.rejects(delivery, /Prompt delivery failed|acknowledgement did not arrive/);
    assert.equal(
      callOrder.filter((entry) => entry === 'tmux:send-literal').length,
      1,
      'the prompt is typed once; a working runner holds every retry',
    );
  });
}

test('post-launch delivery refuses stale ready text in a bare shell before typing', async () => {
  callOrder.length = 0;
  paneCaptureCount = 0;
  paneText = '❯\nctx:12%\n';
  paneTextByCapture = null;
  acceptDigestHandoff = false;
  acceptDigestHandoffAfterCall = Number.POSITIVE_INFINITY;
  handoffProbeCalls = 0;
  promptAcceptedReading = {
    value: false,
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
  };
  foregroundCommand = 'zsh';
  foregroundRunnerPresent = false;
  let mutations = 0;
  await assert.rejects(
    withRunnerPromptMutationBoundary(
      () => {
        mutations += 1;
      },
      () =>
        sendRunnerPostLaunchPrompt(vars, target, 'claude', message, 'TASK.md', '[test]', {
          readyTimeoutMs: deliveryBudgetMs,
          stabilityPolls: 1,
          pollIntervalMs: 0,
          verifyWaitMs: 0,
          maxAttempts: 3,
          requirePromptDigest: true,
          softAcceptOnHandoffAck: false,
        }),
    ),
    /is a shell.*no input was sent/,
  );
  assert.equal(callOrder.filter((entry) => entry === 'tmux:send').length, 0);
  assert.equal(mutations, 0);
});

test('post-launch retries recheck the foreground when the runner exits after the first send', async () => {
  callOrder.length = 0;
  paneCaptureCount = 0;
  paneText = '❯\nctx:12%\n';
  paneTextByCapture = null;
  paneTextAfterLiteralSend = '❯\nctx:12%\n';
  acceptDigestHandoff = false;
  acceptDigestHandoffAfterCall = Number.POSITIVE_INFINITY;
  handoffProbeCalls = 0;
  promptAcceptedReading = {
    value: false,
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
  };
  exitAfterLiteralSend = true;
  // The first send alone outlasts a 100 ms delivery budget, as it did in CI on #1749.
  sendDelayMs = 150;
  await assert.rejects(
    sendRunnerPostLaunchPrompt(vars, target, 'claude', message, 'TASK.md', '[test]', {
      readyTimeoutMs: deliveryBudgetMs,
      stabilityPolls: 1,
      pollIntervalMs: 0,
      verifyWaitMs: 0,
      maxAttempts: 3,
      requirePromptDigest: true,
      softAcceptOnHandoffAck: false,
    }),
    /is a shell.*no input was sent/,
  );
  assert.equal(callOrder.filter((entry) => entry === 'tmux:send-literal').length, 1);
  assert.ok(callOrder.filter((entry) => entry === 'input:foreground').length >= 2);
  assert.deepEqual(mutationRetryOptions, [true]);
  paneTextAfterLiteralSend = null;
});

test('a live foreground runner under a bash launch wrapper authorizes input', async () => {
  callOrder.length = 0;
  foregroundCommand = 'bash';
  const result = await execRunnerInput(
    vars,
    target,
    'claude',
    (paneId) => `tmux send-keys -t '${paneId}' Enter`,
  );
  assert.equal(result.exitCode, 0);
  assert.equal(callOrder.filter((entry) => entry === 'tmux:send').length, 1);
});

test('an execution-host guard refuses a runner that exits while its first mutation waits', async () => {
  callOrder.length = 0;
  exitBeforeMutation = true;
  const result = await execRunnerInput(
    vars,
    target,
    'claude',
    (paneId) => `tmux send-keys -t '${paneId}' Enter`,
  );
  assert.equal(result.exitCode, 85);
  assert.equal(callOrder.filter((entry) => entry === 'tmux:send').length, 0);
});

test('unknown foreground state reports the process failure without sending input', async () => {
  callOrder.length = 0;
  foregroundProbeUnknown = true;
  await assert.rejects(
    execRunnerInput(vars, target, 'claude', (paneId) => `tmux send-keys -t '${paneId}' Enter`),
    /process check failed:.*timed out/,
  );
  assert.equal(callOrder.filter((entry) => entry === 'tmux:send').length, 0);
});

test('farm steer cannot report sent from a successful write without exact prompt acceptance', async (t) => {
  const priorReading = promptAcceptedReading;
  const priorActivity = activityReading;
  const priorPane = paneText;
  const observer = getRunnerObservability('codex');
  assert.ok(observer);
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  t.mock.method(observer, 'promptAccepted', async () => {
    callOrder.push('obs:promptAccepted');
    // Preflight time is irrelevant here. Expire receipt observation only after typing.
    if (callOrder.includes('tmux:send-literal')) clock += deliveryBudgetMs;
    return promptAcceptedReading;
  });
  try {
    foregroundCommand = 'codex';
    acknowledgePromptInput = false;
    callOrder.length = 0;
    paneCaptureCount = 0;
    paneTextByCapture = null;
    paneTextAfterLiteralSend = null;
    paneTextAfterBareSend = null;
    activityReading = { value: 'idle', source: 'hook', confidence: 'high', observedAt: Date.now() };
    promptAcceptedReading = {
      value: false,
      source: 'hook',
      confidence: 'high',
      observedAt: Date.now(),
      exactPromptMatch: false,
    };
    const result = await sendRunnerInstructionWithOutcome(
      vars,
      target,
      'codex',
      'Continue the retained review.\n'.repeat(80),
      '[test]',
      1,
    );
    assert.equal(result, 'typed-unconfirmed');
    assert.equal(callOrder.filter((entry) => entry === 'tmux:send-literal').length, 1);
  } finally {
    promptAcceptedReading = priorReading;
    activityReading = priorActivity;
    paneText = priorPane;
  }
});

test('semantic prompt submission needs an exact post-input receipt and never reads pane text', async (t) => {
  const prior = promptAcceptedReading;
  t.after(() => {
    promptAcceptedReading = prior;
  });
  callOrder.length = 0;
  foregroundCommand = 'codex';
  acknowledgePromptInput = true;
  promptAcceptedReading = {
    value: false,
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
  };
  const outcome = await submitRunnerPrompt(
    vars,
    target,
    'codex',
    'Long quoted operator message.\n'.repeat(80),
    { timeoutMs: 20 },
  );
  assert.equal(outcome, 'sent');
  assert.equal(callOrder.filter((entry) => entry === 'tmux:send-literal').length, 1);
  assert.equal(callOrder.includes('pane:capture'), false);
  assert.ok(mutationRetryOptions.every((value) => value === true));
});

test('semantic submission holds untouched when the native clock boundary is unavailable', async () => {
  callOrder.length = 0;
  grokBaselineFailure = true;
  const outcome = await submitRunnerPrompt(vars, target, 'grok', message, { timeoutMs: 1 });
  assert.equal(outcome, 'held-untouched');
  assert.equal(promptInputCommands.length, 0);
});

test('semantic bare Enter is not confirmation of an unknown existing draft', async () => {
  callOrder.length = 0;
  foregroundCommand = 'codex';
  const outcome = await submitRunnerPrompt(vars, target, 'codex', '', { timeoutMs: 1 });
  assert.equal(outcome, 'typed-unconfirmed');
  assert.equal(callOrder.includes('tmux:send-literal'), false);
  assert.equal(promptInputCommands.length, 1);
});

test('a runner exiting after paste leaves an unconfirmed outcome without a second copy', async () => {
  callOrder.length = 0;
  foregroundCommand = 'codex';
  exitAfterLiteralSend = true;
  const outcome = await submitRunnerPrompt(vars, target, 'codex', message, { timeoutMs: 1 });
  assert.equal(outcome, 'typed-unconfirmed');
  assert.equal(callOrder.filter((entry) => entry === 'tmux:send-literal').length, 1);
});

test('exact submission observation rejects pane-only and stale receipts', async (t) => {
  const prior = promptAcceptedReading;
  t.after(() => {
    promptAcceptedReading = prior;
  });
  for (const source of ['pane', 'signal'] as const) {
    const since = Date.now();
    promptAcceptedReading = {
      value: true,
      confidence: 'high',
      exactPromptMatch: true,
      source,
      observedAt: source === 'pane' ? since : since - 1000,
    };
    assert.equal(
      await sendRunnerInstructionSafely(vars, target, 'codex', message, 'test', 1, {
        observeOnly: true,
        acceptanceSinceMs: since,
      }),
      false,
    );
  }
});

test('semantic deliveries keep the pane serialized until receipt observation settles', async (t) => {
  callOrder.length = 0;
  foregroundCommand = 'codex';
  const observer = getRunnerObservability('codex');
  assert.ok(observer);
  let release!: () => void;
  let observing!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    observing = resolve;
  });
  t.mock.method(
    observer,
    'promptAccepted',
    async (
      _vars: SlotVars,
      _target: string,
      _digest: string,
      _since: number,
      _retired?: boolean,
      text?: string,
    ) => {
      if (text === 'first') {
        observing();
        await held;
        return {
          value: true,
          source: 'hook' as const,
          confidence: 'high' as const,
          exactPromptMatch: true,
          observedAt: Date.now(),
        };
      }
      return {
        value: false,
        source: 'hook' as const,
        confidence: 'high' as const,
        observedAt: Date.now(),
      };
    },
  );
  const first = submitRunnerPrompt(vars, target, 'codex', 'first', { timeoutMs: 20 });
  await started;
  const second = submitRunnerPrompt(vars, '%1', 'codex', 'second', { timeoutMs: 1 });
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(callOrder.filter((entry) => entry === 'tmux:send-literal').length, 1);
    release();
    assert.equal(await first, 'sent');
    assert.equal(await second, 'typed-unconfirmed');
  } finally {
    release();
    await Promise.allSettled([first, second]);
  }
});

test('observe-only submission uses the exact retained native session instead of an unbound pane', async (t) => {
  const prior = promptAcceptedReading;
  t.after(() => {
    promptAcceptedReading = prior;
  });
  promptAcceptedReading = {
    value: false,
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
  };
  const observer = getRunnerObservability('codex');
  assert.ok(observer?.promptAcceptedInSession);
  const original = observer.promptAcceptedInSession;
  const inSession = t.mock.fn(async () => ({
    value: true,
    source: 'signal' as const,
    confidence: 'high' as const,
    exactPromptMatch: true,
    observedAt: Date.now(),
  }));
  observer.promptAcceptedInSession = inSession;
  t.after(() => {
    observer.promptAcceptedInSession = original;
  });
  const retainedSession = { sessionId: 'owned-session', sessionPath: '/owned/session.jsonl' };
  const confirmed = await sendRunnerInstructionSafely(vars, target, 'codex', message, 'test', 1, {
    observeOnly: true,
    acceptanceSinceMs: Date.now(),
    retainedSession,
  });
  assert.equal(confirmed, true);
  assert.equal(inSession.mock.callCount(), 1);
});

test('Pi retry receipt is pinned to both the saved conversation and the failed turn', async (t) => {
  const observer = getRunnerObservability('pi');
  assert.ok(observer);
  const receiptTimes: number[] = [];
  const retainedSession = { sessionId: 'owned-pi', sessionPath: '/owned/pi.jsonl' };
  const failedAt = Date.now();
  const original = {
    promptAccepted: observer.promptAccepted,
    promptAcceptedInSession: observer.promptAcceptedInSession,
  };
  observer.promptAccepted = async (_vars, _target, _digest, since) => {
    receiptTimes.push(since);
    return { value: true, source: 'hook', confidence: 'high', observedAt: since };
  };
  observer.promptAcceptedInSession = async (_vars, _target, id, sessionPath, _message, since) => {
    assert.equal(id, retainedSession.sessionId);
    assert.equal(sessionPath, retainedSession.sessionPath);
    assert.equal(since, failedAt + 1);
    return { value: true, source: 'signal', confidence: 'high', observedAt: since };
  };
  t.after(() => Object.assign(observer, original));
  const accepted = await sendRunnerInstructionSafely(vars, target, 'pi', message, 'test', 50, {
    acceptanceSinceMs: failedAt + 1,
    retainedSession,
  });
  assert.equal(accepted, true);
  assert.deepEqual(receiptTimes, [failedAt + 1]);
});

test('Pi refuses to touch the pane when the retained conversation changes before input', async (t) => {
  const observer = getRunnerObservability('pi');
  assert.ok(observer);
  const original = {
    getSessionDeliveryState: observer.getSessionDeliveryState,
    capturePromptAcceptanceBaseline: observer.capturePromptAcceptanceBaseline,
  };
  let switched = false;
  observer.getSessionDeliveryState = async () =>
    switched ? null : { value: 'idle', source: 'hook', confidence: 'high', observedAt: Date.now() };
  observer.capturePromptAcceptanceBaseline = async () => {
    switched = true;
    return Date.now();
  };
  t.after(() => Object.assign(observer, original));

  callOrder.length = 0;
  assert.equal(
    await submitRunnerPrompt(vars, target, 'pi', message, {
      retainedSession: { sessionId: 'old-pi', sessionPath: '/owned/old.jsonl' },
    }),
    'held-untouched',
  );
  assert.equal(callOrder.includes('tmux:send-literal'), false);
});

/** A runner whose pane shows it busy for `busyCaptures` reads, then idle at its prompt. */
function startingRunner(t: TestContext, busyCaptures: number) {
  callOrder.length = 0;
  llmCalls = 0;
  paneCaptureCount = 0;
  paneClearsAfterSubmit = true;
  paneTextByCapture = Array.from({ length: busyCaptures }, () => '✻ Working…\n');
  activityReading = null;
  promptAcceptedReading = null;
  acknowledgePromptInput = true;
  t.after(() => {
    paneTextByCapture = null;
    paneNow = null;
    activityReading = {
      value: 'idle',
      source: 'hook',
      confidence: 'high',
      observedAt: Date.now(),
    };
  });
}

const slowStartOptions = {
  readyTimeoutMs: 10_000,
  stabilityPolls: 2,
  pollIntervalMs: 1_000,
  verifyWaitMs: 0,
  maxAttempts: 1,
};

const launch = (t: TestContext, runner = 'claude') =>
  withVirtualTime(t, () =>
    sendRunnerPostLaunchPrompt(
      vars,
      target,
      runner,
      message,
      'TASK.md',
      '[test]',
      slowStartOptions,
    ),
  );

const composer = (text: string) => `────────────────\n❯ ${text}\n────────────────\n`;

/**
 * A pane that never settles (a ticker line above it): `beforeDeadline` until the readiness
 * deadline's own capture, then `shown`, then `afterSend` once anything is sent.
 */
function unsettledPane(
  t: TestContext,
  shown: string,
  afterSend: string,
  beforeDeadline: string = shown,
) {
  startingRunner(t, 0);
  paneTextByCapture = null;
  let ticks = 0;
  let loopStartedAt: number | null = null;
  let switched = false;
  paneNow = (command) => {
    ticks += 1;
    if (promptInputCommands.length) return afterSend;
    // The wait loop's first capture comes one poll after it starts; the deadline's capture is the
    // only one that keeps escapes (`-e`).
    if (loopStartedAt === null && /capture-pane -p -t /.test(command))
      loopStartedAt = Date.now() - slowStartOptions.pollIntervalMs;
    const deadline =
      loopStartedAt === null ? Infinity : loopStartedAt + slowStartOptions.readyTimeoutMs;
    if (!switched && command.includes(' -e ') && Date.now() >= deadline) switched = true;
    // The ticker sits above the runner's own layout, so composer footers stay intact.
    return `elapsed ${ticks}s\n${switched ? shown : beforeDeadline}`;
  };
}

// 961d55d3: a runner that settled a few seconds after the readiness deadline failed the dispatch.
test('a runner that settles after the readiness deadline gets one more window, with no model asked', async (t) => {
  startingRunner(t, 13);
  await launch(t);
  assert.ok(callOrder.includes('tmux:send'), 'the prompt was delivered after the extra wait');
  assert.equal(llmCalls, 0);
});

test('a runner still busy after the extra window fails with its pane and snapshot, naming both waits', async (t) => {
  startingRunner(t, 1_000);
  await assert.rejects(
    withVirtualTime(t, () =>
      sendRunnerPostLaunchPrompt(vars, target, 'claude', message, 'TASK.md', '[test]', {
        ...slowStartOptions,
        blockerSnapshotPath: '/tmp/repo/.artifacts/dispatch-launch.txt',
      }),
    ),
    /within 10s \(and 10s more after the deadline\) in tmux target .*Snapshot: \/tmp\/repo\/\.artifacts\/dispatch-launch\.txt\..*Last pane content:\n✻ Working…/s,
  );
  assert.ok(callOrder.includes('python:write'), 'the ready-timeout snapshot was written');
  assert.equal(callOrder.includes('tmux:send'), false);
  assert.equal(llmCalls, 0);
});

test('the instruction in the live composer at the deadline is submitted once by delivery, not retyped', async (t) => {
  promptInputCommands.length = 0;
  unsettledPane(t, composer(message), '⏺ Reading TASK.md\n✻ Working…\n');
  await launch(t);
  assert.equal(callOrder.filter((entry) => entry === 'tmux:send').length, 1);
  assert.match(promptInputCommands[0]!, /send-keys -t '%1' Enter/);
  assert.equal(callOrder.includes('tmux:send-literal'), false, 'the instruction is not retyped');
  assert.equal(llmCalls, 0);
});

test('an authoritative idle hook at the deadline hands a never-settling pane to delivery', async (t) => {
  unsettledPane(t, composer(''), '⏺ Reading TASK.md\n✻ Working…\n');
  activityReading = { value: 'idle', source: 'hook', confidence: 'high', observedAt: Date.now() };
  await launch(t);
  assert.ok(callOrder.includes('tmux:send-literal'), 'the prompt was delivered');
  assert.equal(llmCalls, 0);
});
for (const [why, pane, runner] of [
  [
    "claude's dim prompt suggestion",
    '────────────────\n❯ \x1b[2mTry "fix lint errors"\x1b[22m\n────────────────\n',
    'claude',
  ],
  ["codex's placeholder", '› Ask Codex to do anything\n\n  gpt-5.5 · ~/repo\n', 'codex'],
] as const)
  test(`an idle hook hands over a composer showing only ${why}`, async (t) => {
    promptInputCommands.length = 0;
    unsettledPane(t, pane, '⏺ Reading TASK.md\n✻ Working…\n');
    activityReading = { value: 'idle', source: 'hook', confidence: 'high', observedAt: Date.now() };
    await launch(t, runner);
    assert.ok(callOrder.includes('tmux:send-literal'), 'the prompt was delivered');
  });

const idle: RunnerActivity = 'idle';
const trustPrompt =
  ' Accessing workspace:\n\n /tmp/repo\n\n Quick safety check: Is this a project you created or one you trust?\n\n ❯ No, exit\n   Yes, I trust this folder\n\n Enter to confirm · Esc to cancel\n';
for (const [why, pane, reading, runner] of [
  [
    'a permission dialog naming the task file',
    'Do you want to make this edit to TASK.md?\n❯ 1. Yes\n  2. No\n\nEsc to cancel\n',
    null,
    'claude',
  ],
  [
    'an operator draft in the composer',
    `⏺ Read TASK.md\n${composer('wait, use the other branch')}`,
    null,
    'claude',
  ],
  ['an awaiting-input hook reading', composer(message), 'awaiting-input', 'claude'],
  [
    'an operator draft while the hook reads idle',
    `⏺ Read TASK.md\n${composer('wait, use the other branch')}`,
    idle,
    'claude',
  ],
  [
    'a codex draft under the instruction in scrollback while the hook reads idle',
    `› ${message}\n\n  Sure.\n\n› hold on\n\n  gpt-5.5 · ~/repo\n`,
    idle,
    'codex',
  ],
  [
    'a question above an empty composer while the hook reads idle',
    `Would you like to continue? [y/N]\n${composer('')}`,
    idle,
    'claude',
  ],
  [
    'a claude draft whose first row is blank while the hook reads idle',
    '────────────────\n❯ \n  do not touch main\n────────────────\n',
    idle,
    'claude',
  ],
  [
    'a claude draft with a bare prompt on a later row while the hook reads idle',
    '────────────────\n❯ see this\n❯\n────────────────\n',
    idle,
    'claude',
  ],
  [
    'claude bash mode below an older bare prompt while the hook reads idle',
    '❯\n\n────────────────\n! rm -rf x\n────────────────\n',
    idle,
    'claude',
  ],
  [
    'a codex draft whose first row is blank while the hook reads idle',
    '› \n  hold on\n\n  gpt-5.5 · ~/repo\n',
    idle,
    'codex',
  ],
  [
    'an empty codex composer below the already-submitted instruction while the hook reads idle',
    `› ${message}\n\n› \n\n  gpt-5.5 · ~/repo\n`,
    idle,
    'codex',
  ],
] as const)
  test(`nothing is submitted at the deadline over ${why}`, async (t) => {
    promptInputCommands.length = 0;
    unsettledPane(t, `✻ Working…\n${pane}`, pane);
    if (reading)
      activityReading = {
        value: reading,
        source: 'hook',
        confidence: 'high',
        observedAt: Date.now(),
      };
    await assert.rejects(launch(t, runner), /and 10s more after the deadline/);
    assert.equal(callOrder.includes('tmux:send'), false);
  });

test('a trust prompt at the top of a tall pane blocks the idle-hook handover', async (t) => {
  promptInputCommands.length = 0;
  const tall = `${trustPrompt}${'\n'.repeat(100)}${composer('')}`;
  unsettledPane(t, tall, '❯\nctx:12%\n', '✻ Working…\n');
  activityReading = { value: 'idle', source: 'hook', confidence: 'high', observedAt: Date.now() };
  await launch(t);
  assert.match(promptInputCommands[0]!, /'Down' 'Enter'/, 'the trust prompt got its key first');
});

test('a runner that turns idle during the extra window is handed over at the second deadline', async (t) => {
  promptInputCommands.length = 0;
  unsettledPane(t, composer(''), '⏺ Reading TASK.md\n✻ Working…\n');
  // Busy through the first (extended) deadline into the extra window, then idle; the pane never
  // settles.
  const idleFrom = Date.now() + slowStartOptions.readyTimeoutMs * 2;
  activityReadingProvider = () => ({
    value: Date.now() < idleFrom ? 'tool-running' : 'idle',
    source: 'hook',
    confidence: 'high',
    observedAt: Date.now(),
  });
  t.after(() => {
    activityReadingProvider = null;
  });
  await launch(t);
  assert.ok(callOrder.includes('tmux:send-literal'), 'delivered after the second deadline');
});

test('a trust prompt at the deadline gets the detector key, never a bare submit', async (t) => {
  promptInputCommands.length = 0;
  unsettledPane(
    t,
    ' Accessing workspace:\n\n /tmp/repo\n\n Quick safety check: Is this a project you created or one you trust?\n\n ❯ No, exit\n   Yes, I trust this folder\n\n Enter to confirm · Esc to cancel\n',
    '❯\nctx:12%\n',
    '✻ Working…\n',
  );
  await launch(t);
  // The fixture counts the trust key's echo as the prompt's acknowledgement; only the keys matter.
  assert.match(promptInputCommands[0]!, /'Down' 'Enter'/, 'the detector key');
  assert.equal(
    promptInputCommands.some((command) => /send-keys -t '%1' Enter$/.test(command.trim())),
    false,
    'no bare submit key over the trust prompt',
  );
});

test('a refused submit at the deadline handover fails the delivery instead of waiting', async (t) => {
  promptInputCommands.length = 0;
  unsettledPane(t, composer(message), composer(message));
  failedPromptSends = 1;
  t.after(() => {
    failedPromptSends = 0;
  });
  await assert.rejects(launch(t), /Failed to send prompt to test-1:dev: target missing/);
  assert.equal(callOrder.filter((entry) => entry === 'tmux:send').length, 1);
});
