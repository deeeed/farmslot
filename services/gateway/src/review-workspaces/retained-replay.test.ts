import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, beforeEach, mock, test, type TestContext } from 'node:test';

import {
  FLOW_STEPS,
  PipelineSteps,
  type Run,
  type RunReviewResult,
  type WorkerSignal,
  workspaceReviewRoundAdmissionId,
} from '@farmslot/protocol';

const root = mkdtempSync(path.join(tmpdir(), 'review-retained-replay-'));
process.env.FARMSLOT_HOME = root;
process.env.FARMSLOT_RUNS_DIR = path.join(root, 'runs');
process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = 'review-owner';
after(() => rmSync(root, { recursive: true, force: true }));
await import('../runtime/mock-pty.test-support.js');

const { GatewayMethodError } = await import('../core/method-error.js');
const { createRun, getRun, updateRun, updateRunStep, persistRunNow, deleteRun } =
  await import('../runs/store.js');
const { upsertAgentContext } = await import('../agents/contexts.js');
const { admitReviewRound, settleReviewRoundNoVerdict } =
  await import('../review/review-round-budget.js');

const taskDir = path.join(root, 'owned-task');
let reviewerExists = false;
let inspectLaunchReceipt:
  | {
      resumeCommandId?: string;
      resumeSessionId?: string;
      startedAt?: string;
      signalAttemptId?: string;
    }
  | undefined;
let signal: WorkerSignal | null = null;
let completionFailure: Error | undefined;
let materializeCalls = 0;
const tmuxOps: Array<{ action: string; prompt?: string; commandId?: string }> = [];
const coldLaunches: Array<{
  runId: string;
  prompt: string;
  relaunchCommandId?: string;
}> = [];
const terminalSends: Array<{ text?: string }> = [];

const validResult: RunReviewResult = {
  recommendation: 'APPROVE',
  reviewMd: 'Frozen head reviewed.',
  lineComments: [],
};

mock.module('./task.js', {
  namedExports: {
    reviewWorkspaceProgressLocation: async () => ({
      io: { host: 'localhost', machine: 'local', sshTarget: '' },
      taskDir,
      checklistPath: path.join(taskDir, 'CHECKLIST.md'),
    }),
    materializeReviewWorkspaceTask: async () => {
      materializeCalls++;
      return {
        prompt: 'Read /owned/task/TASK.md and complete the review.',
        taskFile: '/owned/view/TASK.md',
      };
    },
    readReviewWorkspaceSignal: async () => signal,
    readReviewWorkspaceCompletion: async () => {
      if (completionFailure) throw completionFailure;
      if (signal?.status === 'complete') return { signal, result: validResult };
      if (signal?.status === 'blocked') return { signal, result: null };
      return null;
    },
    collectReviewWorkspaceSubtaskMetrics: async () => null,
    readReviewWorkspaceProgress: async () => null,
    refreshReviewWorkspaceView: async () => 0,
  },
});

const startup = await import('../runners/review-startup.js');
mock.module('../runners/review-startup.js', {
  namedExports: {
    ...startup,
    observeReviewPromptAcceptance: async () => null,
    observeReviewRunnerState: async () => ({ failure: null, startupPending: false }),
  },
});

const terminal = await import('../runners/review-tmux.js');
mock.module('../runners/review-tmux.js', {
  namedExports: {
    ...terminal,
    reviewTmuxOperation: async (
      _run: Run,
      action: string,
      prompt?: string,
      resumeCommandId?: string,
    ) => {
      tmuxOps.push({ action, prompt, commandId: resumeCommandId });
      if (action === 'inspect') {
        return {
          exists: reviewerExists,
          ...(inspectLaunchReceipt ? { launch: inspectLaunchReceipt } : {}),
        };
      }
      if (action === 'resume') {
        reviewerExists = true;
        return { startedAt: new Date().toISOString(), signalAttemptId: 'original-attempt' };
      }
      if (action === 'stop') {
        reviewerExists = false;
        return { stopped: true };
      }
      throw new Error(`Unexpected reviewTmuxOperation action: ${action}`);
    },
    launchReviewTmux: async (
      runId: string,
      prompt: string,
      assertCurrent: () => Promise<unknown>,
      _compaction?: unknown,
      relaunchCommandId?: string,
    ) => {
      await assertCurrent();
      coldLaunches.push({ runId, prompt, relaunchCommandId });
      reviewerExists = true;
      await upsertAgentContext(runId, 'review', {
        id: 'review',
        status: 'launching',
        completedAt: undefined,
        promptDeliveryStartedAt: new Date().toISOString(),
        signalAttemptId: 'original-attempt',
      });
      return { session: `review-${getRun(runId)!.reviewWorkspace!.workspaceId}` };
    },
  },
});

const config = await import('../core/config.js');
mock.module('../core/config.js', {
  namedExports: {
    ...config,
    loadProjectVars: async () => ({
      projectJson: { monitoring: {} },
    }),
  },
});

const support = await import('./support.js');
mock.module('./support.js', {
  namedExports: { ...support, ensureReviewWorkspaceSupport: async () => {} },
});

mock.module('./progress.js', {
  namedExports: { createReviewWorkspaceProgressPublisher: () => ({ publish: async () => null }) },
});

const admission = await import('./admission.js');
mock.module('./admission.js', {
  namedExports: {
    ...admission,
    inspectReviewWorkspaceTarget: async () => ({
      pool: { machine: 'review-node', reviewWorkspaces: { maxConcurrent: 2 } },
      project: { repoUrl: 'https://github.com/example/repo' },
      executionNodeId: 'review-node',
      pressure: { outcome: 'admitted' },
      active: 0,
      limit: 2,
    }),
    assertReviewWorkspaceAdmitted: () => {},
  },
});

const workspaceTerminal = await import('../runtime/workspace-terminal.js');
mock.module('../runtime/workspace-terminal.js', {
  namedExports: {
    ...workspaceTerminal,
    workspaceTerminalOperation: async (_run: Run, action: string, input: { text?: string }) => {
      assert.equal(action, 'send');
      terminalSends.push({ text: input.text });
      return [];
    },
  },
});

const { executeReviewWorkspaceStep } = await import('./pipeline.js');
const { incompleteSavedReviewMessage } = await import('./retained-replay.js');
const { runReplayStep } = await import('../methods/run/replay-step.js');

beforeEach(() => {
  rmSync(taskDir, { recursive: true, force: true });
  mkdirSync(path.join(taskDir, 'artifacts'), { recursive: true });
  reviewerExists = false;
  inspectLaunchReceipt = undefined;
  signal = null;
  completionFailure = undefined;
  materializeCalls = 0;
  tmuxOps.length = 0;
  coldLaunches.length = 0;
  terminalSends.length = 0;
});

async function createStoppedReviewRun(
  t: TestContext,
  options: {
    ticketOrPr: string;
    runnerSessionId: string | null;
    error?: string;
    cleanedAt?: string;
  },
): Promise<{ run: Run; initialRoundId: string }> {
  const run = createRun(
    {
      flowType: 'review-pr',
      project: 'example',
      ticketOrPr: options.ticketOrPr,
      runner: 'codex',
      model: 'gpt-5.4',
      transport: 'tmux',
      reviewWorkspaceTarget: { machine: 'review-node' },
    },
    { nativeOwnerPrincipalId: 'review-owner' },
  );
  t.after(async () => {
    const current = getRun(run.id);
    if (!current) return;
    await persistRunNow(
      updateRun(run.id, {
        status: 'cancelled',
        reviewWorkspace: { ...current.reviewWorkspace!, cleanedAt: new Date().toISOString() },
      }),
      'fixture cleanup',
    );
    deleteRun(run.id);
  });
  const now = new Date().toISOString();
  const names = FLOW_STEPS['review-pr'];
  const monitorIdx = names.indexOf(PipelineSteps.MONITOR);
  updateRun(run.id, {
    status: 'failed',
    error: options.error ?? 'Model request timed out on turn 1',
    taskFile: '/owned/view/TASK.md',
    engineState: { generation: 0, workspaceReviewDispatchGeneration: 0 },
    reviewRoundAdmissions: [],
    reviewWorkspaceSubject: {
      repository: 'example/repo',
      repositoryUrl: 'https://github.com/example/repo',
      headSha: 'a'.repeat(40),
      baseSha: 'b'.repeat(40),
      branch: 'feature',
      title: 'Example PR',
      body: '',
      capturedAt: now,
    },
    reviewWorkspace: {
      workspaceId: `ws-${run.id.slice(0, 8)}`,
      machine: 'review-node',
      executionNodeId: 'review-node',
      checkoutPath: '/owned/source',
      taskPath: '/owned/task',
      artifactPath: '/owned/task/artifacts',
      retainedAt: now,
      executionStoppedAt: now,
      ...(options.cleanedAt ? { cleanedAt: options.cleanedAt } : {}),
    },
    steps: names.map((name, index) => ({
      name,
      status: index < monitorIdx ? 'done' : index === monitorIdx ? 'failed' : 'skipped',
    })),
    agentContexts: [
      {
        id: 'review',
        role: 'review',
        label: 'Review',
        slotId: null,
        runId: run.id,
        status: 'failed',
        runner: 'codex',
        model: 'gpt-5.4',
        runnerSessionId: options.runnerSessionId,
        target: {
          session: `review-ws-${run.id.slice(0, 8)}`,
          target: `review-ws-${run.id.slice(0, 8)}`,
        },
        attemptStartedAt: now,
        promptDeliveryStartedAt: now,
        signalAttemptId: 'original-attempt',
      },
    ],
  });
  const initialRoundId = workspaceReviewRoundAdmissionId(getRun(run.id)!, 0);
  await admitReviewRound(run.id, initialRoundId);
  await settleReviewRoundNoVerdict(run.id, initialRoundId, 'turn-1 model failure');
  await persistRunNow(getRun(run.id)!, 'fixture stopped review');
  return { run: getRun(run.id)!, initialRoundId };
}

test('turn-1 failure with runnerSessionId null and no saved review recovers cleanly via dispatch replay', async (t) => {
  const { run, initialRoundId } = await createStoppedReviewRun(t, {
    ticketOrPr: 'example/repo#101',
    runnerSessionId: null,
  });

  // Step 1: monitor replay reports accurate guidance for launching a fresh reviewer session.
  await runReplayStep({ runId: run.id, stepName: PipelineSteps.MONITOR }, () => {}, {
    startEngine: async () => {},
  });
  const afterMonitorReplay = getRun(run.id)!;
  await assert.rejects(
    executeReviewWorkspaceStep(
      run.id,
      PipelineSteps.MONITOR,
      afterMonitorReplay.engineState!.generation!,
      () => {},
    ),
    /No complete saved review is available\. Repair the retained artifacts and replay monitor, or replay dispatch to start a fresh reviewer session if no draft review artifacts remain\./,
  );
  updateRun(run.id, { status: 'blocked', error: 'No complete saved review is available.' });

  // Step 2: following the guidance and replaying dispatch launches a fresh cold reviewer session.
  await runReplayStep({ runId: run.id, stepName: PipelineSteps.DISPATCH }, () => {}, {
    startEngine: async () => {},
  });
  const replayed = getRun(run.id)!;
  const gen = replayed.engineState!.generation!;
  const dispatchResult = await executeReviewWorkspaceStep(
    run.id,
    PipelineSteps.DISPATCH,
    gen,
    () => {},
  );

  assert.equal(coldLaunches.length, 1, 'must start a fresh cold reviewer session');
  assert.equal(coldLaunches[0].runId, run.id);
  assert.match(coldLaunches[0].prompt, /TASK\.md/);
  assert.ok(coldLaunches[0].relaunchCommandId, 'cold relaunch must carry the replay command id');
  assert.equal(materializeCalls, 1);
  assert.deepEqual(
    tmuxOps.map((op) => op.action),
    ['inspect'],
    'must not call resume without a recorded session id',
  );
  assert.equal(terminalSends.length, 0);
  assert.equal(dispatchResult.outputs?.retainedReviewResume, undefined);
  assert.equal(dispatchResult.outputs?.transport, 'tmux');
  const updated = getRun(run.id)!;
  const nextRoundId = workspaceReviewRoundAdmissionId(updated, gen);
  assert.equal(updated.reviewWorkspace?.executionStoppedAt, undefined);
  assert.equal(
    updated.steps.find((s) => s.name === PipelineSteps.MONITOR)?.outputs?.reviewOutputRepair,
    undefined,
    'fresh cold launch must not consume the monitor repair budget',
  );
  assert.equal(updated.engineState?.workspaceReviewDispatchGeneration, gen);
  assert.deepEqual(updated.reviewRoundAdmissions, [initialRoundId, nextRoundId]);
  assert.equal(updated.reviewRoundSettlements?.[initialRoundId]?.reason, 'turn-1 model failure');
  assert.equal(updated.reviewRoundSettlements?.[nextRoundId]?.kind, 'pending');
  assert.equal(updated.agentContexts?.[0].status, 'launching');
});

test('recorded runnerSessionId preserves resume continuity on dispatch replay without starting a fresh session', async (t) => {
  const { run } = await createStoppedReviewRun(t, {
    ticketOrPr: 'example/repo#102',
    runnerSessionId: 'recorded-session-42',
  });

  // Monitor replay guidance still points to continuing the original reviewer.
  await runReplayStep({ runId: run.id, stepName: PipelineSteps.MONITOR }, () => {}, {
    startEngine: async () => {},
  });
  const afterMonitorReplay = getRun(run.id)!;
  await assert.rejects(
    executeReviewWorkspaceStep(
      run.id,
      PipelineSteps.MONITOR,
      afterMonitorReplay.engineState!.generation!,
      () => {},
    ),
    /replay dispatch to continue the original reviewer\./,
  );
  updateRun(run.id, { status: 'blocked', error: 'No complete saved review is available.' });

  const roundsBefore = structuredClone(getRun(run.id)!.reviewRoundAdmissions);
  await runReplayStep({ runId: run.id, stepName: PipelineSteps.DISPATCH }, () => {}, {
    startEngine: async () => {},
  });
  const replayed = getRun(run.id)!;
  const gen = replayed.engineState!.generation!;
  const dispatchResult = await executeReviewWorkspaceStep(
    run.id,
    PipelineSteps.DISPATCH,
    gen,
    () => {},
  );

  assert.equal(coldLaunches.length, 0, 'must not start a cold session when runnerSessionId exists');
  assert.equal(materializeCalls, 0, 'resume must not rematerialize the task');
  assert.deepEqual(
    tmuxOps.map((op) => op.action),
    ['inspect', 'resume'],
  );
  assert.ok(tmuxOps[1].commandId);
  assert.equal(dispatchResult.outputs?.resumed, true);
  assert.deepEqual(getRun(run.id)!.reviewRoundAdmissions, roundsBefore);
  assert.equal(getRun(run.id)!.agentContexts?.[0].runnerSessionId, 'recorded-session-42');
  assert.equal(getRun(run.id)!.agentContexts?.[0].status, 'working');
});

test('runnerSessionId null with saved, partial, or invalid review artifacts refuses cold relaunch in favor of monitor replay', async (t) => {
  for (const mode of ['complete', 'invalid', 'draft-review-md', 'draft-result-json'] as const) {
    rmSync(taskDir, { recursive: true, force: true });
    mkdirSync(path.join(taskDir, 'artifacts'), { recursive: true });
    const ticketOrPr =
      mode === 'complete'
        ? 'example/repo#103'
        : mode === 'invalid'
          ? 'example/repo#104'
          : mode === 'draft-review-md'
            ? 'example/repo#108'
            : 'example/repo#110';
    const { run } = await createStoppedReviewRun(t, {
      ticketOrPr,
      runnerSessionId: null,
    });
    if (mode === 'complete') {
      signal = {
        status: 'complete',
        outcome: 'success',
        attemptId: 'original-attempt',
        timestamp: new Date().toISOString(),
      };
      completionFailure = undefined;
    } else if (mode === 'invalid') {
      signal = null;
      completionFailure = new GatewayMethodError(
        'REVIEW_OUTPUT_INVALID',
        'Static review report digest changed',
      );
    } else if (mode === 'draft-review-md') {
      writeFileSync(
        path.join(taskDir, 'artifacts/review.md'),
        'Draft findings before mark complete.\n',
      );
      signal = {
        status: 'running',
        attemptId: 'original-attempt',
        timestamp: new Date().toISOString(),
      };
      completionFailure = undefined;
    } else {
      writeFileSync(path.join(taskDir, 'artifacts/review-result.json'), '{"issues":[]}\n');
      signal = null;
      completionFailure = undefined;
    }

    await runReplayStep({ runId: run.id, stepName: PipelineSteps.DISPATCH }, () => {}, {
      startEngine: async () => {},
    });
    const replayed = getRun(run.id)!;
    await assert.rejects(
      executeReviewWorkspaceStep(
        run.id,
        PipelineSteps.DISPATCH,
        replayed.engineState!.generation!,
        () => {},
      ),
      /The original reviewer session identity is unavailable; use monitor replay to validate repaired output/,
    );
    assert.equal(coldLaunches.length, 0, `must not discard ${mode} saved artifacts`);
    assert.equal(
      getRun(run.id)?.steps.find((s) => s.name === PipelineSteps.MONITOR)?.outputs
        ?.reviewOutputRepair,
      undefined,
    );
  }
});

test('gateway restart during an in-flight cold relaunch reconciles by command id without sending a repair prompt', async (t) => {
  const { run } = await createStoppedReviewRun(t, {
    ticketOrPr: 'example/repo#109',
    runnerSessionId: null,
  });

  await runReplayStep({ runId: run.id, stepName: PipelineSteps.DISPATCH }, () => {}, {
    startEngine: async () => {},
  });
  const replayed = getRun(run.id)!;
  const gen = replayed.engineState!.generation!;
  const commandId = (
    replayed.steps.find((s) => s.name === PipelineSteps.DISPATCH)?.outputs
      ?.retainedReviewResume as {
      commandId: string;
    }
  ).commandId;

  // Simulate gateway restart after tmux started the replacement reviewer with this command id
  // (before DISPATCH returned and cleared retainedReviewResume).
  reviewerExists = true;
  inspectLaunchReceipt = {
    resumeCommandId: commandId,
    startedAt: new Date().toISOString(),
    signalAttemptId: 'original-attempt',
  };

  const dispatchResult = await executeReviewWorkspaceStep(
    run.id,
    PipelineSteps.DISPATCH,
    gen,
    () => {},
  );

  assert.equal(terminalSends.length, 0, 'must not send a repair prompt to the replacement pane');
  assert.equal(coldLaunches.length, 1, 'must reconcile through idempotent launchReviewTmux');
  assert.equal(coldLaunches[0].relaunchCommandId, commandId);
  assert.equal(dispatchResult.outputs?.retainedReviewResume, undefined);
  assert.equal(
    getRun(run.id)?.steps.find((s) => s.name === PipelineSteps.MONITOR)?.outputs
      ?.reviewOutputRepair,
    undefined,
    'must not consume monitor repair budget when reconciling a cold relaunch',
  );
});

test('gateway restart after a cold relaunch completed and exited reconciles delivery so monitor validates the result', async (t) => {
  const { run } = await createStoppedReviewRun(t, {
    ticketOrPr: 'example/repo#111',
    runnerSessionId: null,
  });

  await runReplayStep({ runId: run.id, stepName: PipelineSteps.DISPATCH }, () => {}, {
    startEngine: async () => {},
  });
  const replayed = getRun(run.id)!;
  const gen = replayed.engineState!.generation!;
  const commandId = (
    replayed.steps.find((s) => s.name === PipelineSteps.DISPATCH)?.outputs
      ?.retainedReviewResume as {
      commandId: string;
    }
  ).commandId;
  const launchedAt = new Date().toISOString();

  // Replacement reviewer already finished and exited before DISPATCH committed.
  reviewerExists = false;
  inspectLaunchReceipt = {
    resumeCommandId: commandId,
    startedAt: launchedAt,
    signalAttemptId: 'original-attempt',
  };
  signal = {
    status: 'complete',
    outcome: 'success',
    attemptId: 'original-attempt',
    timestamp: new Date(Date.parse(launchedAt) + 1000).toISOString(),
  };

  const dispatchResult = await executeReviewWorkspaceStep(
    run.id,
    PipelineSteps.DISPATCH,
    gen,
    () => {},
  );
  assert.equal(coldLaunches.length, 0, 'must reconcile exited cold relaunch without relaunching');
  assert.equal(dispatchResult.outputs?.retainedReviewResume, undefined);
  assert.equal(dispatchResult.outputs?.transport, 'tmux');
  assert.equal(getRun(run.id)?.engineState?.workspaceReviewDispatchGeneration, gen);
  assert.equal(getRun(run.id)?.agentContexts?.[0].promptDeliveryStartedAt, launchedAt);

  // Monitor now validates the completed result cleanly.
  updateRun(run.id, { status: 'monitoring' });
  await executeReviewWorkspaceStep(run.id, PipelineSteps.MONITOR, gen, () => {});
  assert.deepEqual(getRun(run.id)?.reviewResult, validResult);
});

test('artifact-free blocked signal without session id still allows cold relaunch on dispatch replay', async (t) => {
  const { run } = await createStoppedReviewRun(t, {
    ticketOrPr: 'example/repo#112',
    runnerSessionId: null,
  });
  signal = {
    status: 'blocked',
    outcome: 'failure',
    attemptId: 'original-attempt',
    timestamp: new Date().toISOString(),
  };

  await runReplayStep({ runId: run.id, stepName: PipelineSteps.DISPATCH }, () => {}, {
    startEngine: async () => {},
  });
  const replayed = getRun(run.id)!;
  const gen = replayed.engineState!.generation!;
  await executeReviewWorkspaceStep(run.id, PipelineSteps.DISPATCH, gen, () => {});
  assert.equal(coldLaunches.length, 1);
  assert.equal(terminalSends.length, 0);
});

test('valid repaired saved review completes cleanly via monitor replay without launching a reviewer', async (t) => {
  const { run } = await createStoppedReviewRun(t, {
    ticketOrPr: 'example/repo#105',
    runnerSessionId: null,
  });
  signal = {
    status: 'complete',
    outcome: 'success',
    attemptId: 'original-attempt',
    timestamp: new Date().toISOString(),
  };

  await runReplayStep({ runId: run.id, stepName: PipelineSteps.MONITOR }, () => {}, {
    startEngine: async () => {},
  });
  const replayed = getRun(run.id)!;
  const result = await executeReviewWorkspaceStep(
    run.id,
    PipelineSteps.MONITOR,
    replayed.engineState!.generation!,
    () => {},
  );

  assert.equal(result.outputs?.recovered, true);
  assert.deepEqual(getRun(run.id)?.reviewResult, validResult);
  assert.equal(coldLaunches.length, 0);
  assert.equal(tmuxOps.length, 0);
  assert.equal(terminalSends.length, 0);
});

test('incompleteSavedReviewMessage matches workspace and session availability', async (t) => {
  const { run: cleaned } = await createStoppedReviewRun(t, {
    ticketOrPr: 'example/repo#106',
    runnerSessionId: 'recorded-session',
    cleanedAt: new Date().toISOString(),
  });
  assert.match(incompleteSavedReviewMessage(cleaned), /request a new review\.$/);

  const { run: withoutContext } = await createStoppedReviewRun(t, {
    ticketOrPr: 'example/repo#107',
    runnerSessionId: null,
  });
  updateRunStep(withoutContext.id, PipelineSteps.MONITOR, { status: 'failed' });
  updateRun(withoutContext.id, { agentContexts: [] });
  assert.match(incompleteSavedReviewMessage(getRun(withoutContext.id)!), /request a new review\.$/);
});
