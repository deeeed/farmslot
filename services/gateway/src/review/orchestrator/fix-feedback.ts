import { type AgentContext, primaryRoleForFlow, type ReviewIssue } from '@farmslot/protocol';

import {
  markAgentContextStatus,
  selectAgentContext,
  upsertAgentContext,
} from '../../agents/contexts.js';
import { blindTrialWorkerBoundary } from '../../evals/blind-git.js';
import { prepareRetainedRunCapabilities } from '../../run-engine/declared-capabilities.js';
import {
  explicitPiHarnessProfileForRun,
  modelQuestionsForRun,
} from '../../runners/launch-command.js';
import {
  getRunnerDefinition,
  normalizeRunner,
  readRunnerLaunchBlocker,
} from '../../runners/registry.js';
import { deliverPromptToLiveRunner } from '../../runners/session-reactivation.js';
import { resolveWorkerDispatchPrompt } from '../../runners/worker-prompt.js';
import { clearRunActiveTaskFile, getRun } from '../../runs/store.js';
import {
  restoreWorkerChecklistTargetFromSlot,
  REVIEW_FIX_CHECKLIST_TARGET,
} from '../../tasks/checklist-target.js';
import { unwatchContext } from '../../tasks/watcher.js';
import {
  assertNativeReviewOperationCurrent,
  nativeReviewOperationIsCurrent,
  withNativeReviewMutation,
} from '../native-review-operation.js';
import { readOptionalSlotFile } from '../snapshots.js';
import { rediscoverAcceptingWorkerPane, runnerTurnIsActive } from '../worker-lifecycle.js';

import {
  buildUnsentFixDeliveryError,
  type PreparedFixArtifacts,
  prepareReviewFixArtifacts,
  sendNativeFixFeedback,
  setupTmuxFixContext,
  type TmuxFixDeliveryState,
} from './fix-feedback-setup.js';
import {
  recordReviewFixDelivered,
  recordReviewFixDeliveryBoundary,
  recordReviewFixRunnerSession,
  rememberReviewFixTurn,
  retryDeferredFixDelivery,
  workerAcknowledgesFixTask,
} from './fix-session.js';
import {
  type FixDeliveryAcceptance,
  REVIEW_DELIVERY_PROBE_TIMEOUT_MS,
  REVIEW_DELIVERY_RETRY_WINDOW_MS,
  ReviewFixDeliveryError,
  reviewFixPrompt,
  type SlotVars,
} from './types.js';

function createTmuxFixPromptDeliverer(opts: {
  vars: SlotVars;
  runId: string;
  runner: string;
  taskDir: string;
  fixTaskFile: string;
  baseCmd: string;
  fixAttemptStartedAt: string;
  fixContext: AgentContext;
  artifacts: PreparedFixArtifacts;
  state: TmuxFixDeliveryState;
}): (target: string, forceBusyPoll?: boolean) => Promise<boolean> {
  const {
    vars,
    runId,
    runner,
    taskDir,
    fixTaskFile,
    baseCmd,
    fixAttemptStartedAt,
    fixContext,
    artifacts,
    state,
  } = opts;
  const loggedRetainedHoldReasons = new Set<string>();
  return async (target: string, forceBusyPoll = false): Promise<boolean> => {
    if (state.terminalRetainedHoldReason || state.runnerOutOfQuota) return false;
    const latestRun = getRun(runId);
    const latestPrimaryContext = latestRun
      ? selectAgentContext(latestRun, { role: 'primary' })
      : null;
    const deliveryStartedAt = fixAttemptStartedAt;
    const deliveryGeneration = latestRun?.engineState?.generation ?? 0;
    const retained = await deliverPromptToLiveRunner({
      vars,
      runId,
      target,
      runnerId: runner,
      sessionId: latestPrimaryContext?.runnerSessionId,
      sessionPath: latestPrimaryContext?.runnerSessionPath,
      model: latestRun?.metrics.model,
      effort: latestRun?.effort,
      prompt: reviewFixPrompt(baseCmd, taskDir, fixTaskFile, deliveryStartedAt),
      promptMarker: REVIEW_FIX_CHECKLIST_TARGET.checklist,
      safetyTier: latestRun?.safetyTier,
      modelQuestions: modelQuestionsForRun(latestRun),
      harnessProfileId: explicitPiHarnessProfileForRun(latestRun, runner),
      blindTrialBoundary: blindTrialWorkerBoundary(latestRun),
      runtimeDir: artifacts.runtimeDir,
      taskDir,
      taskFile: fixTaskFile,
      replacementReadySignalPath: artifacts.replacementOwner?.signalFile,
      replacementReadySignalAttemptId: artifacts.replacementOwner?.signalAttemptId,
      replacementReadySignal: artifacts.replacementReadySignal,
      launchAckSignalPath: artifacts.fixSignalPath,
      launchAckBaseline: artifacts.fixLaunchAckBaseline,
      priorPromptSendAttempted: state.promptSendAttempted,
      onPromptMutationStart: async () => {
        if (!state.deliveryBoundaryRecorded) {
          await recordReviewFixDeliveryBoundary(
            runId,
            fixContext,
            deliveryStartedAt,
            deliveryGeneration,
          );
          state.deliveryBoundaryRecorded = true;
        }
        state.promptSendAttempted = true;
      },
      onPromptMutationConfirmedUntouched: async () => {
        await recordReviewFixDeliveryBoundary(runId, fixContext, undefined, deliveryGeneration);
        state.deliveryBoundaryRecorded = false;
        state.promptSendAttempted = false;
      },
      recovery: { runId },
      sendLogPrefix: 'review',
      forceBusyPoll,
    });
    state.promptSendAttempted =
      state.promptSendAttempted || retained.delivered || retained.sendAttempted === true;
    if (retained.delivered) {
      state.structuredDeliveryAccepted = retained.acknowledgement === 'structured';
      state.runnerReplaced = retained.runnerReplaced === true;
      state.acceptedTurnToken = retained.turnToken;
      state.acceptedDeliveryStartedAt = deliveryStartedAt;
      state.acceptedGeneration = deliveryGeneration;
      return true;
    }
    if (retained.disposition === 'hold') {
      state.lastRetainedHoldReason = retained.reason;
      if (retained.retryable === false) state.terminalRetainedHoldReason = retained.reason;
      const { blocker } = await readRunnerLaunchBlocker(vars, target, runner);
      state.runnerOutOfQuota = blocker?.kind === 'usage-limit' ? blocker.summary : null;
      if (!loggedRetainedHoldReasons.has(retained.reason)) {
        loggedRetainedHoldReasons.add(retained.reason);
        console.warn(`[review] retained worker handoff held: ${retained.reason}`);
      }
    }
    return false;
  };
}

async function deliverTmuxFixWithRetries(opts: {
  vars: SlotVars;
  runId: string;
  session: string;
  runner: string;
  workerTarget: string;
  fixTaskRel: string;
  deliverFixPrompt: (target: string, forceBusyPoll?: boolean) => Promise<boolean>;
  state: TmuxFixDeliveryState;
}): Promise<{ sent: boolean; workerTarget: string; deliverySeenWindows: string[] }> {
  const { vars, runId, session, runner, fixTaskRel, deliverFixPrompt, state } = opts;
  let workerTarget = opts.workerTarget;
  let sent = await deliverFixPrompt(workerTarget);
  let deliverySeenWindows: string[] = [];
  if (!sent && !state.terminalRetainedHoldReason && !state.runnerOutOfQuota) {
    // A busy worker is the NORMAL state of a healthy worker — it is usually
    // busy doing this very run's work when the review lands. Two immediate
    // probes failed the same run three times in one day (02866fe6) while the
    // worker was mid-merge and picked the task up instantly once idle. So:
    // keep retrying on an interval until the worker accepts or the window
    // closes, bailing early if the run is cancelled underneath us. Each
    // retry re-resolves the worker pane until a send has been attempted.
    const timing = getRunnerDefinition(runner, getRun(runId)?.scripted).feedbackTiming;
    const retry = await retryDeferredFixDelivery({
      runId,
      retryIntervalMs: timing?.retryMs,
      retryWindowMs: timing?.retryWindowMs,
      target: workerTarget,
      send: (retryTarget) => deliverFixPrompt(retryTarget, true),
      rediscover: (storedTarget) =>
        rediscoverAcceptingWorkerPane(vars, session, runner, storedTarget),
      persistTarget: async (adopted, window) => {
        const corrected = { session, window, pane: null, target: adopted };
        await upsertAgentContext(runId, 'review-fix', { target: corrected });
        // Route later role-targeted sends to the same pane — but never
        // fabricate a primary context that dispatch did not create.
        const workerRole = primaryRoleForFlow(getRun(runId)?.flowType);
        if (getRun(runId)?.agentContexts?.some((ctx) => ctx.role === workerRole)) {
          await upsertAgentContext(runId, workerRole, { target: corrected });
        }
      },
      getRun,
      // A long turn must not let a superseded review deliver its old fix after the turn ends.
      shouldAbort: () =>
        state.terminalRetainedHoldReason != null ||
        state.runnerOutOfQuota != null ||
        !nativeReviewOperationIsCurrent(),
      isTargetBound: () => state.promptSendAttempted,
      deferredReason: () => state.lastRetainedHoldReason,
      turnInProgress: (retryTarget) => runnerTurnIsActive(vars, retryTarget, runner),
    });
    assertNativeReviewOperationCurrent();
    sent = retry.sent;
    workerTarget = retry.target;
    deliverySeenWindows = retry.seenWindows;
    console.log(
      `[review] run ${runId.slice(0, 8)} — fix task ${sent ? `sent after ${retry.attempts} attempt(s)` : `NOT delivered after ${retry.attempts} attempt(s) over ${Math.round(REVIEW_DELIVERY_RETRY_WINDOW_MS / 60_000)}min`}: ${fixTaskRel}`,
    );
  } else if (sent) {
    // Always-on: delivery state is the first question when a fix loop stalls.
    console.log(`[review] run ${runId.slice(0, 8)} — fix task sent: ${fixTaskRel}`);
  }
  return { sent, workerTarget, deliverySeenWindows };
}

async function finalizeTmuxFixDelivery(opts: {
  vars: SlotVars;
  runId: string;
  runner: string;
  workerTarget: string;
  fixTaskFile: string;
  fixSignalPath: string;
  fixSignalBaseline: string;
  state: TmuxFixDeliveryState;
}): Promise<FixDeliveryAcceptance> {
  const {
    vars,
    runId,
    runner,
    workerTarget,
    fixTaskFile,
    fixSignalPath,
    fixSignalBaseline,
    state,
  } = opts;
  await recordReviewFixRunnerSession(vars, runId, runner, workerTarget, {
    runnerReplaced: state.runnerReplaced,
  });
  if (state.structuredDeliveryAccepted) {
    if (
      state.acceptedTurnToken &&
      state.acceptedDeliveryStartedAt &&
      state.acceptedGeneration !== undefined
    ) {
      await rememberReviewFixTurn(
        runId,
        runner,
        state.acceptedTurnToken,
        state.acceptedDeliveryStartedAt,
        state.acceptedGeneration,
      );
    }
    return {
      signalBaseline: fixSignalBaseline,
      ...(state.acceptedTurnToken ? { turnToken: state.acceptedTurnToken } : {}),
    };
  }
  // sent=true only proves keystrokes were injected and Enter pressed. Without a
  // prompt receipt, only the worker's own fix signal proves it took the task: a
  // busy pane keeps changing while the prompt can still sit unsent in its composer.
  const acknowledged = await workerAcknowledgesFixTask(async () => {
    const raw = await readOptionalSlotFile(vars, fixSignalPath);
    return raw != null && raw !== fixSignalBaseline;
  });
  if (!acknowledged) {
    console.warn(
      `[review] run ${runId.slice(0, 8)} — fix task sent but the worker wrote no fix signal within ${REVIEW_DELIVERY_PROBE_TIMEOUT_MS / 1000}s; treating as delivery failure`,
    );
    await markAgentContextStatus(runId, 'review-fix', 'failed');
    await unwatchContext(vars.slotId, 'review-fix');
    throw new ReviewFixDeliveryError(
      `review fix task was sent but the worker never acknowledged it: no prompt receipt and no fix signal (${fixTaskFile})`,
    );
  }
  return { signalBaseline: fixSignalBaseline };
}

async function sendOwnedFeedbackToWorker(
  vars: SlotVars,
  issues: ReviewIssue[],
  taskDir: string,
  runId: string,
  fixBaseSha: string | null,
  findingsArtifactScope?: string | null,
): Promise<FixDeliveryAcceptance> {
  assertNativeReviewOperationCurrent();
  const run = getRun(runId);
  const project = run?.project;
  if (!project) throw new Error(`Cannot send review feedback without a project for run ${runId}`);
  await prepareRetainedRunCapabilities(runId);
  assertNativeReviewOperationCurrent();

  const artifacts = await prepareReviewFixArtifacts(
    vars,
    run,
    project,
    taskDir,
    issues,
    fixBaseSha,
  );
  if (run.transport === 'native') {
    return sendNativeFixFeedback({
      runId,
      project,
      taskDir,
      fixTaskRel: artifacts.fixTaskRel,
      fixBaseSha,
      findingsArtifactScope,
      fixSignalBaseline: artifacts.fixSignalBaseline,
    });
  }

  try {
    const setup = await setupTmuxFixContext({
      vars,
      runId,
      run,
      taskDir,
      fixTaskRel: artifacts.fixTaskRel,
      fixBaseSha,
      findingsArtifactScope,
    });
    const baseCmd = await resolveWorkerDispatchPrompt(project, {
      taskFile: artifacts.fixTaskRel,
      taskDir,
    });
    const runner = normalizeRunner(run.metrics.runner);
    const state: TmuxFixDeliveryState = {
      lastRetainedHoldReason: null,
      terminalRetainedHoldReason: null,
      runnerOutOfQuota: null,
      structuredDeliveryAccepted: false,
      runnerReplaced: false,
      acceptedTurnToken: undefined,
      acceptedDeliveryStartedAt: undefined,
      acceptedGeneration: undefined,
      promptSendAttempted: false,
      deliveryBoundaryRecorded: false,
    };
    const deliverFixPrompt = createTmuxFixPromptDeliverer({
      vars,
      runId,
      runner,
      taskDir,
      fixTaskFile: artifacts.fixTaskRel,
      baseCmd,
      fixAttemptStartedAt: setup.fixAttemptStartedAt,
      fixContext: setup.fixContext,
      artifacts,
      state,
    });
    const { sent, workerTarget, deliverySeenWindows } = await deliverTmuxFixWithRetries({
      vars,
      runId,
      session: setup.session,
      runner,
      workerTarget: setup.workerTarget,
      fixTaskRel: artifacts.fixTaskRel,
      deliverFixPrompt,
      state,
    });
    if (!sent) {
      // Waiting on a fix the worker never received would burn the whole
      // FEEDBACK_TIMEOUT; fail loudly instead. Clear the fix context created
      // above (it was optimistically marked working and watched); the catch
      // below restores the worker checklist target and active task file.
      await markAgentContextStatus(runId, 'review-fix', 'failed');
      await unwatchContext(vars.slotId, 'review-fix');
      throw buildUnsentFixDeliveryError(
        setup.session,
        artifacts.fixTaskRel,
        state,
        deliverySeenWindows,
      );
    }
    return await finalizeTmuxFixDelivery({
      vars,
      runId,
      runner,
      workerTarget,
      fixTaskFile: artifacts.fixTaskRel,
      fixSignalPath: artifacts.fixSignalPath,
      fixSignalBaseline: artifacts.fixSignalBaseline,
      state,
    });
  } catch (err) {
    await restoreWorkerChecklistTargetFromSlot(vars, taskDir, {
      flowType: run.flowType,
      mode: run.mode ?? undefined,
    });
    clearRunActiveTaskFile(runId, artifacts.fixTaskRel);
    throw err;
  }
}

export async function sendFeedbackToWorker(
  vars: SlotVars,
  issues: ReviewIssue[],
  taskDir: string,
  runId: string,
  fixBaseSha: string | null,
  findingsArtifactScope?: string | null,
): Promise<FixDeliveryAcceptance> {
  return withNativeReviewMutation(async () => {
    const accepted = await sendOwnedFeedbackToWorker(
      vars,
      issues,
      taskDir,
      runId,
      fixBaseSha,
      findingsArtifactScope,
    );
    await recordReviewFixDelivered(runId);
    return accepted;
  });
}
