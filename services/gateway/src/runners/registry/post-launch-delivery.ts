import { type ExecResult, normalizeRunner } from '@farmslot/protocol';

import type { loadSlotVars } from '../../core/config.js';
import { tmuxSendTextCommand } from '../../core/tmux.js';
import {
  captureFullRunnerTmuxPane,
  captureRunnerTmuxPaneTail,
  readRunnerSignalFile,
} from '../../host-services/runner-slot-ops.js';
import { ensureWorkerContinuationReady } from '../continuation-ready.js';
import { writeRunnerPromptSentinel } from '../observability-sentinel.js';
import { readLaunchAckSignalSnapshot } from '../prompt-delivery-evidence.js';
import { runnerPaneHasQueuedInstruction } from '../runner-pane-input.js';

import { runnerPromptSubmitKey } from './capabilities.js';
import {
  captureRunnerPromptAcceptanceBaseline,
  getRunnerDefinition,
  getRunnerObservability,
} from './definitions.js';
import {
  execRunnerInput,
  pasteRunnerPromptInput,
  PROMPT_TYPE_FAILURE_EXIT_CODE,
  promptMutationStore,
  runnerKeysCommand,
} from './input-transport.js';
import { runnerSignalShowsCompletion } from './launch-inspection.js';
import {
  PROMPT_ACCEPTANCE_CLOCK_TOLERANCE_MS,
  runnerHasDurablePromptHandoff,
  runnerShowsPromptDeliveryAccepted,
  waitForRunnerPromptSendReady,
} from './observability-probes.js';
import {
  runnerPaneHasBufferedInstruction,
  runnerPaneHoldsUnsentCodexPrompt,
  runnerPaneShouldSubmitExistingInstruction,
  runnerPaneShowsCurrentInteractiveProgress,
  runnerPaneShowsPreSendDuplicateInstruction,
  runnerPaneShowsTaskAlreadyRunning,
} from './pane-analysis.js';
import {
  type PostLaunchContext,
  type PostLaunchPromptOptions,
  writeOptionalFailureSnapshot,
} from './post-launch-blockers.js';
import { waitForPostLaunchReadiness } from './post-launch-readiness.js';
import { PromptDeliveryUncertainError } from './types.js';

function paneClaimsPostLaunchTaskActive(
  pane: string,
  message: string,
  marker: string,
  runner: string,
  sentAttempts: number,
): boolean {
  return (
    runnerPaneShowsPreSendDuplicateInstruction(pane, message, runner) ||
    runnerPaneShowsTaskAlreadyRunning(pane, message, marker, runner) ||
    (sentAttempts > 0 &&
      runnerPaneShowsCurrentInteractiveProgress(pane, runner) &&
      !runnerPaneHoldsUnsentCodexPrompt(pane, message, runner))
  );
}

function durableHandoffOptions(ctx: PostLaunchContext) {
  return {
    launchAckSignalPath: ctx.opts.launchAckSignalPath,
    launchAckBaseline: ctx.launchAckBaseline,
    requirePromptDigest: ctx.requirePromptDigest,
    acceptExistingLaunchAck: ctx.opts.acceptExistingLaunchAck,
    promptAcceptanceBaselineMs: ctx.promptAcceptanceBaselineMs,
  };
}

async function resolvePreSendState(
  ctx: PostLaunchContext,
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  message: string,
  marker: string,
  logPrefix: string,
  attempt: number,
  sentAttempts: number,
  deliveryDeadline: number,
): Promise<'accepted' | 'wait-retry' | { kind: 'send'; shouldSubmitOnly: boolean }> {
  const immediatePane = await captureFullRunnerTmuxPane(vars, target);
  const immediateHandoff = await runnerHasDurablePromptHandoff(
    vars,
    target,
    ctx.runner,
    message,
    ctx.handoffAckSinceMs,
    durableHandoffOptions(ctx),
  );
  if (immediateHandoff.accepted) {
    console.log(
      `[${logPrefix}] prompt handoff accepted via ${immediateHandoff.source}: ${immediateHandoff.reason} before attempt ${attempt}/${ctx.maxAttempts}`,
    );
    return 'accepted';
  }
  if (paneClaimsPostLaunchTaskActive(immediatePane, message, marker, ctx.runner, sentAttempts)) {
    if (ctx.requirePromptDigest) {
      await new Promise((resolve) =>
        setTimeout(
          resolve,
          Math.max(0, Math.min(ctx.pollIntervalMs, deliveryDeadline - Date.now())),
        ),
      );
      return 'wait-retry';
    }
    console.log(
      `[${logPrefix}] task already visible with runner progress in ${target}; skipping duplicate send (attempt ${attempt}/${ctx.maxAttempts})`,
    );
    return 'accepted';
  }

  // A prior send can leave the exact instruction in the live composer when the
  // runner drops Enter. Submit that buffer before waiting for an empty prompt:
  // a buffered composer cannot satisfy the ready-state wait.
  let shouldSubmitOnly = runnerPaneShouldSubmitExistingInstruction(
    immediatePane,
    message,
    marker,
    ctx.runner,
    { allowMarkerOnly: attempt > 1 },
  );
  if (shouldSubmitOnly) return { kind: 'send', shouldSubmitOnly: true };

  const preSendPane = await waitForRunnerPromptSendReady(vars, target, ctx.runner, logPrefix, {
    deadlineMs: Date.now() + Math.min(60_000, ctx.readyTimeoutMs),
    pollIntervalMs: ctx.pollIntervalMs,
    structuredTaskAccepted: ctx.structuredTaskAccepted,
  });
  const preSendHandoff = await runnerHasDurablePromptHandoff(
    vars,
    target,
    ctx.runner,
    message,
    ctx.handoffAckSinceMs,
    durableHandoffOptions(ctx),
  );
  if (preSendHandoff.accepted) {
    console.log(
      `[${logPrefix}] prompt handoff accepted via ${preSendHandoff.source}: ${preSendHandoff.reason} before attempt ${attempt}/${ctx.maxAttempts}`,
    );
    return 'accepted';
  }
  if (paneClaimsPostLaunchTaskActive(preSendPane, message, marker, ctx.runner, sentAttempts)) {
    if (ctx.requirePromptDigest) {
      await new Promise((resolve) =>
        setTimeout(
          resolve,
          Math.max(0, Math.min(ctx.pollIntervalMs, deliveryDeadline - Date.now())),
        ),
      );
      return 'wait-retry';
    }
    console.log(
      `[${logPrefix}] task already visible with runner progress in ${target}; skipping duplicate send (attempt ${attempt}/${ctx.maxAttempts})`,
    );
    return 'accepted';
  }
  shouldSubmitOnly = runnerPaneShouldSubmitExistingInstruction(
    preSendPane,
    message,
    marker,
    ctx.runner,
    { allowMarkerOnly: attempt > 1 },
  );
  return { kind: 'send', shouldSubmitOnly };
}

async function dispatchPostLaunchAttempt(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runner: string,
  message: string,
  logPrefix: string,
  shouldSubmitOnly: boolean,
): Promise<number> {
  let sendCommand: (paneId: string) => string;
  if (shouldSubmitOnly) {
    console.log(
      `[${logPrefix}] recovering buffered instruction in ${target} with submit-only delivery`,
    );
    sendCommand = (paneId) => runnerKeysCommand(paneId, runnerPromptSubmitKey(runner));
  } else {
    try {
      await writeRunnerPromptSentinel(vars, message);
    } catch (error) {
      console.warn(`[${logPrefix}] failed to write prompt sentinel: ${(error as Error).message}`);
    }
    sendCommand = (paneId) =>
      tmuxSendTextCommand(paneId, message, {
        enter: true,
        submitKey: runnerPromptSubmitKey(runner),
        ...(promptMutationStore.getStore()
          ? { typeFailureExitCode: PROMPT_TYPE_FAILURE_EXIT_CODE }
          : {}),
      });
  }
  const sentAtMs = Date.now();
  let promptResult: ExecResult;
  if (
    !shouldSubmitOnly &&
    getRunnerDefinition(runner).postLaunchPromptTransport === 'bracketed-paste'
  ) {
    console.log(`[${logPrefix}] using bracketed paste for post-launch prompt in ${target}`);
    promptResult = await pasteRunnerPromptInput(vars, target, runner, message);
  } else {
    promptResult = await execRunnerInput(vars, target, runner, async (paneId) => {
      await promptMutationStore.getStore()?.started();
      return sendCommand(paneId);
    });
  }
  if (promptResult.exitCode !== 0) {
    if (shouldSubmitOnly || promptResult.exitCode === PROMPT_TYPE_FAILURE_EXIT_CODE) {
      await promptMutationStore.getStore()?.confirmedUntouched?.();
    }
    throw new Error(
      `Failed to send prompt to ${target}: ${promptResult.stderr || promptResult.stdout || `exit ${promptResult.exitCode}`}`,
    );
  }
  return sentAtMs;
}

async function checkPostLaunchFailureFallbacks(
  ctx: PostLaunchContext,
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  message: string,
  logPrefix: string,
  failurePane: string,
): Promise<boolean> {
  if (!ctx.requirePromptDigest && runnerPaneHasQueuedInstruction(failurePane, message)) {
    console.log(
      `[${logPrefix}] prompt delivery verifier found queued instruction in ${target}; accepting delayed submit`,
    );
    return true;
  }
  if (!ctx.requirePromptDigest && ctx.opts.signalPath) {
    const signalResult = await readRunnerSignalFile(vars, ctx.opts.signalPath);
    if (signalResult.exitCode === 0 && runnerSignalShowsCompletion(signalResult.stdout)) {
      console.log(
        `[${logPrefix}] prompt delivery verifier missed completed task; accepting ${ctx.opts.signalPath}`,
      );
      return true;
    }
  }
  if (ctx.softAcceptOnHandoffAck) {
    const finalHandoff = await runnerHasDurablePromptHandoff(
      vars,
      target,
      ctx.runner,
      message,
      ctx.handoffAckSinceMs,
      durableHandoffOptions(ctx),
    );
    if (finalHandoff.accepted) {
      console.warn(
        `[${logPrefix}] prompt delivery pane verifier failed but handoff evidence accepted via ${finalHandoff.source}: ${finalHandoff.reason}`,
      );
      return true;
    }
  }
  return false;
}

async function buildPostLaunchContext(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runnerId: string,
  message: string,
  logPrefix: string,
  opts: PostLaunchPromptOptions,
): Promise<PostLaunchContext> {
  const runner = normalizeRunner(runnerId);
  const handoffAckSinceMs = opts.handoffAckSinceMs ?? Date.now();
  const promptAcceptanceBaselineMs =
    opts.promptAcceptanceBaselineMs !== undefined
      ? opts.promptAcceptanceBaselineMs
      : await captureRunnerPromptAcceptanceBaseline(vars, target, runner, handoffAckSinceMs);
  const requirePromptDigest =
    opts.requirePromptDigest === true ||
    getRunnerObservability(runner)?.promptAcceptanceMode !== undefined;
  const launchAckBaseline =
    opts.launchAckBaseline !== undefined
      ? opts.launchAckBaseline
      : opts.launchAckSignalPath
        ? await readLaunchAckSignalSnapshot(vars, opts.launchAckSignalPath)
        : null;
  const structuredTaskAccepted = requirePromptDigest
    ? async (): Promise<boolean> => {
        const handoff = await runnerHasDurablePromptHandoff(
          vars,
          target,
          runner,
          message,
          handoffAckSinceMs,
          {
            launchAckSignalPath: opts.launchAckSignalPath,
            launchAckBaseline,
            requirePromptDigest: true,
            acceptExistingLaunchAck: opts.acceptExistingLaunchAck,
            promptAcceptanceBaselineMs,
          },
        );
        if (handoff.accepted) {
          console.log(
            `[${logPrefix}] prompt handoff accepted via ${handoff.source}: ${handoff.reason}`,
          );
        }
        return handoff.accepted;
      }
    : undefined;

  return {
    runner,
    readyTimeoutMs: opts.readyTimeoutMs ?? 30_000,
    stabilityPolls: opts.stabilityPolls ?? 3,
    pollIntervalMs: opts.pollIntervalMs ?? 1500,
    verifyWaitMs: opts.verifyWaitMs ?? 2000,
    maxAttempts: opts.maxAttempts ?? 3,
    softAcceptOnHandoffAck: opts.softAcceptOnHandoffAck !== false,
    handoffAckSinceMs,
    promptAcceptanceBaselineMs,
    requirePromptDigest,
    launchAckBaseline,
    structuredTaskAccepted,
    opts,
  };
}

export async function sendRunnerPostLaunchPrompt(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runnerId: string,
  message: string,
  marker: string,
  logPrefix: string,
  opts: PostLaunchPromptOptions = {},
): Promise<void> {
  await ensureWorkerContinuationReady(vars.slotId);
  const ctx = await buildPostLaunchContext(vars, target, runnerId, message, logPrefix, opts);
  const readiness = await waitForPostLaunchReadiness(ctx, vars, target, message, marker, logPrefix);
  if (readiness.outcome === 'already-accepted') return;

  let lastPane = readiness.lastPane;
  let attempt = 1;
  let sentAttempts = 0;
  const deliveryDeadline = Date.now() + ctx.readyTimeoutMs;

  while (attempt <= ctx.maxAttempts && Date.now() < deliveryDeadline) {
    const preSend = await resolvePreSendState(
      ctx,
      vars,
      target,
      message,
      marker,
      logPrefix,
      attempt,
      sentAttempts,
      deliveryDeadline,
    );
    if (preSend === 'accepted') return;
    if (preSend === 'wait-retry') continue;

    const sentAtMs = await dispatchPostLaunchAttempt(
      vars,
      target,
      ctx.runner,
      message,
      logPrefix,
      preSend.shouldSubmitOnly,
    );
    sentAttempts += 1;
    await new Promise((r) => setTimeout(r, ctx.verifyWaitMs));
    const postPane = await captureFullRunnerTmuxPane(vars, target);
    const promptAcceptedSinceMs = sentAtMs - PROMPT_ACCEPTANCE_CLOCK_TOLERANCE_MS;
    if (
      await runnerShowsPromptDeliveryAccepted(
        vars,
        target,
        ctx.runner,
        message,
        promptAcceptedSinceMs,
        postPane,
        lastPane,
        marker,
        durableHandoffOptions(ctx),
      )
    ) {
      console.log(
        `[${logPrefix}] prompt delivered to ${target} (attempt ${attempt}/${ctx.maxAttempts})`,
      );
      return;
    }
    if (!ctx.requirePromptDigest && runnerPaneHasQueuedInstruction(postPane, message)) {
      console.log(
        `[${logPrefix}] prompt queued in ${target} (attempt ${attempt}/${ctx.maxAttempts})`,
      );
      return;
    }
    if (runnerPaneHasBufferedInstruction(postPane, message, ctx.runner)) {
      console.log(
        `[${logPrefix}] prompt appears buffered after attempt ${attempt}/${ctx.maxAttempts}; retrying with submit key`,
      );
    } else {
      console.log(
        `[${logPrefix}] prompt not echoed after attempt ${attempt}/${ctx.maxAttempts}, retrying`,
      );
    }
    lastPane = postPane;
    attempt += 1;
  }

  const failurePane = await captureRunnerTmuxPaneTail(vars, target, 80);
  if (await checkPostLaunchFailureFallbacks(ctx, vars, target, message, logPrefix, failurePane)) {
    return;
  }
  const snapshotNote = await writeOptionalFailureSnapshot(
    vars,
    opts.blockerSnapshotPath,
    ctx.runner,
    target,
    'prompt-delivery-failed',
    `Prompt sent ${sentAttempts} time(s) but exact delivery acknowledgement did not arrive.`,
    failurePane,
  );
  const verificationDetail = ctx.requirePromptDigest
    ? 'Exact prompt acknowledgement did not arrive. Pane output cannot replace the required runner acknowledgement.'
    : `The pane did not change, echo "${marker}", or show runner progress, meaning the runner input handler was not live.`;
  const failureMessage =
    `Prompt delivery failed after ${sentAttempts} send attempt(s) in tmux target ${target}. ` +
    `${verificationDetail}${snapshotNote}\n` +
    `Last pane content:\n${failurePane}`;
  if (sentAttempts > 0) throw new PromptDeliveryUncertainError(failureMessage);
  throw new Error(failureMessage);
}
