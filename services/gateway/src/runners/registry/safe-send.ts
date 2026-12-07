import { normalizeRunner } from '@farmslot/protocol';

import type { loadSlotVars } from '../../core/config.js';
import { captureRunnerTmuxPaneTail } from '../../host-services/runner-slot-ops.js';
import { ensureWorkerContinuationReady } from '../continuation-ready.js';
import { computePromptAcceptedSinceMs } from '../observability-send-decision.js';
import type { ObservabilityReading, RunnerSessionDeliveryState } from '../observability-types.js';
import { runnerPaneContainsInstruction } from '../runner-pane-input.js';

import { isRunnerPaneRetired, resolveSafeSendTimeoutMs } from './capabilities.js';
import {
  captureRunnerPromptAcceptanceBaseline,
  getRunnerDefinition,
  getRunnerObservability,
} from './definitions.js';
import { composerTouchStore, submitRunnerInstruction } from './input-transport.js';
import { recordRunnerObservabilityAgreement } from './observability-degraded-telemetry.js';
import {
  observeRunnerPromptAcceptance,
  resolveBusyComposerObsFirst,
  resolvePendingInstructionObsFirst,
} from './observability-probes.js';
import {
  paneShowsBusyComposer,
  runnerPaneHasPendingInstruction,
  runnerPaneHasProgressAfterInstruction,
} from './pane-analysis.js';
import { sendRunnerInstructionHookOnly } from './safe-send-hook.js';
import type {
  RunnerDefinition,
  RunnerInstructionOutcome,
  RunnerSendRecoveryContext,
} from './types.js';

type RetainedSessionBinding = { sessionId: string; sessionPath: string };

async function trySubmitPendingInstruction(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runner: string,
  message: string,
  pane: string,
  logPrefix: string,
): Promise<boolean | null> {
  if (!runnerPaneHasPendingInstruction(pane, message, runner)) return null;
  const submitted = await submitRunnerInstruction(
    vars,
    target,
    runner,
    message,
    logPrefix,
    'submit-existing',
  );
  if (submitted === 'ok') return true;
  if (submitted === 'stuck') return false;
  return null;
}

async function sendRunnerInstructionWhenPaneClear(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runner: string,
  message: string,
  pane: string,
  promptAcceptedSinceMs: number | null,
  logPrefix: string,
): Promise<boolean> {
  const delivery = await resolvePendingInstructionObsFirst(
    vars,
    target,
    runner,
    message,
    promptAcceptedSinceMs,
  );
  if (delivery.kind === 'delivered') {
    console.log(`[${logPrefix}] runner-native evidence shows instruction already delivered`);
    return true;
  }
  const pendingResult = await trySubmitPendingInstruction(
    vars,
    target,
    runner,
    message,
    pane,
    logPrefix,
  );
  // A stuck buffer must NOT be retyped over — the text would concatenate.
  if (pendingResult !== null) return pendingResult;

  if (
    !runnerPaneHasPendingInstruction(pane, message, runner) &&
    runnerPaneContainsInstruction(pane, message) &&
    !runnerPaneHasProgressAfterInstruction(pane, message)
  ) {
    console.log(`[${logPrefix}] instruction already present in ${target}; sending submit key`);
    const submitted = await submitRunnerInstruction(
      vars,
      target,
      runner,
      message,
      logPrefix,
      'submit-existing',
    );
    if (submitted === 'ok') return true;
    if (submitted === 'stuck') return false;
  }
  // Transcript text is not delivery evidence for this send generation. Fix passes
  // intentionally reuse the same task path with new file contents; only exact
  // runner-native evidence above may deduplicate. Otherwise retype.
  await recordRunnerObservabilityAgreement(vars, target, runner, pane, logPrefix);
  return (await submitRunnerInstruction(vars, target, runner, message, logPrefix, 'send')) === 'ok';
}

async function resolveRetainedSessionForSend(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runner: string,
  def: RunnerDefinition,
  logPrefix: string,
  initialRetainedSession?: RetainedSessionBinding,
): Promise<{ ok: true; retainedSession?: RetainedSessionBinding } | { ok: false }> {
  let retainedSession = initialRetainedSession;
  if (!retainedSession || !def.supportsExactSessionDelivery) {
    return { ok: true, retainedSession };
  }
  const observability = getRunnerObservability(runner);
  if (observability?.normalizeRetainedSessionBinding) {
    try {
      retainedSession =
        (await observability.normalizeRetainedSessionBinding(vars, retainedSession)) ?? undefined;
    } catch (error) {
      console.warn(
        `[${logPrefix}] retained ${runner} session normalization failed for ${target}: ${(error as Error).message}`,
      );
      retainedSession = undefined;
    }
    if (!retainedSession) {
      console.warn(
        `[${logPrefix}] retained ${runner} session binding is incompatible with native session identity; holding send`,
      );
      return { ok: false };
    }
  }
  if (!isRunnerPaneRetired(runner)) {
    let retainedState: ObservabilityReading<RunnerSessionDeliveryState> | null = null;
    try {
      retainedState =
        (await observability?.getSessionDeliveryState(
          vars,
          target,
          retainedSession.sessionId,
          retainedSession.sessionPath,
        )) ?? null;
    } catch (error) {
      console.warn(
        `[${logPrefix}] retained ${runner} session identity read failed for ${target}: ${(error as Error).message}`,
      );
    }
    if (retainedState?.confidence !== 'high' || retainedState.value === 'unknown') {
      console.warn(
        `[${logPrefix}] retained ${runner} session identity is unavailable for ${target}; holding send`,
      );
      return { ok: false };
    }
  }
  return { ok: true, retainedSession };
}

async function sendWithoutBusyPoll(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runner: string,
  message: string,
  promptAcceptedSinceMs: number | null,
  logPrefix: string,
): Promise<boolean> {
  const pendingObs = await resolvePendingInstructionObsFirst(
    vars,
    target,
    runner,
    message,
    promptAcceptedSinceMs,
  );
  if (pendingObs.kind === 'delivered') return true;
  const pane = await captureRunnerTmuxPaneTail(vars, target);
  if (pendingObs.kind === 'hook') {
    const pendingResult = await trySubmitPendingInstruction(
      vars,
      target,
      runner,
      message,
      pane,
      logPrefix,
    );
    if (pendingResult !== null) return pendingResult;
  }
  return sendRunnerInstructionWhenPaneClear(
    vars,
    target,
    runner,
    message,
    pane,
    promptAcceptedSinceMs,
    logPrefix,
  );
}

async function sendWithBusyPoll(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runner: string,
  message: string,
  promptAcceptedSinceMs: number | null,
  logPrefix: string,
  deadline: number,
): Promise<boolean> {
  const deferNativePromptProbe =
    getRunnerObservability(runner)?.promptAcceptanceMode === 'native-text';
  let nativePromptProbeCompleted = false;
  while (Date.now() < deadline) {
    const pendingObs =
      deferNativePromptProbe && nativePromptProbeCompleted
        ? ({ kind: 'native-deferred' } as const)
        : await resolvePendingInstructionObsFirst(
            vars,
            target,
            runner,
            message,
            promptAcceptedSinceMs,
          );
    if (deferNativePromptProbe) nativePromptProbeCompleted = true;
    if (pendingObs.kind === 'delivered') return true;
    let pane: string | null = null;
    const ensurePane = async (): Promise<string> => {
      if (pane == null) pane = await captureRunnerTmuxPaneTail(vars, target);
      return pane;
    };

    if (pendingObs.kind === 'hook' || pendingObs.kind === 'fallback') {
      const pendingResult = await trySubmitPendingInstruction(
        vars,
        target,
        runner,
        message,
        await ensurePane(),
        logPrefix,
      );
      if (pendingResult !== null) return pendingResult;
    }

    const busyObs = await resolveBusyComposerObsFirst(vars, target, runner);
    if (busyObs.kind === 'hook') {
      if (!busyObs.busy) {
        return sendRunnerInstructionWhenPaneClear(
          vars,
          target,
          runner,
          message,
          await ensurePane(),
          promptAcceptedSinceMs,
          logPrefix,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 1500));
      continue;
    }

    const captured = await ensurePane();
    if (!paneShowsBusyComposer(captured)) {
      return sendRunnerInstructionWhenPaneClear(
        vars,
        target,
        runner,
        message,
        captured,
        promptAcceptedSinceMs,
        logPrefix,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  const timeoutPane = await captureRunnerTmuxPaneTail(vars, target);
  await recordRunnerObservabilityAgreement(vars, target, runner, timeoutPane, logPrefix);
  console.warn(
    `[${logPrefix}] runner ${runner} stayed busy; skipped sending duplicate/queued prompt to ${target}`,
  );
  return false;
}

/**
 * `sendRunnerInstructionSafely` with the outcome the boolean return cannot express.
 * Prefer this wherever a caller bounds its own retries.
 */
export async function sendRunnerInstructionWithOutcome(
  ...args: Parameters<typeof sendRunnerInstructionSafely>
): Promise<RunnerInstructionOutcome> {
  const touchRecord = { touched: false };
  return composerTouchStore.run(touchRecord, async () => {
    try {
      const sent = await sendRunnerInstructionSafely(...args);
      if (sent) return 'sent';
      return touchRecord.touched ? 'typed-unconfirmed' : 'held-untouched';
    } catch (error) {
      // The text may already be in the composer when a later step throws — pane
      // verification, an SSH round-trip. Reporting the outcome rather than rethrowing
      // is deliberate: a caller that bounds its retries must charge for a send that
      // mutated the pane, or an endlessly failing verify stacks copies. A throw with
      // nothing typed stays a throw.
      if (!touchRecord.touched) throw error;
      console.warn(
        `[runner-send] instruction reached the composer but the send threw: ${(error as Error).message}`,
      );
      return 'typed-unconfirmed';
    }
  });
}

export async function sendRunnerInstructionSafely(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runnerId: string,
  message: string,
  logPrefix: string,
  timeoutMs?: number,
  opts: {
    /** Launch already supplied input; wait for its exact native acknowledgement without typing. */
    observeOnly?: boolean;
    acceptanceSinceMs?: number;
    forceBusyPoll?: boolean;
    recovery?: RunnerSendRecoveryContext;
    retainedSession?: RetainedSessionBinding;
  } = {},
): Promise<boolean> {
  if (!opts.observeOnly) await ensureWorkerContinuationReady(vars.slotId);
  const runner = normalizeRunner(runnerId);
  const def = getRunnerDefinition(runner);
  const effectiveTimeoutMs = timeoutMs ?? resolveSafeSendTimeoutMs(runner);
  if (opts.observeOnly) {
    return observeRunnerPromptAcceptance(
      vars,
      target,
      runner,
      message,
      effectiveTimeoutMs,
      opts.acceptanceSinceMs,
      opts.retainedSession,
    );
  }
  const loopStartMs = Date.now();
  const hookPromptAcceptedSinceMs =
    opts.acceptanceSinceMs ?? computePromptAcceptedSinceMs(loopStartMs, effectiveTimeoutMs);
  const promptAcceptedSinceMs = await captureRunnerPromptAcceptanceBaseline(
    vars,
    target,
    runner,
    hookPromptAcceptedSinceMs,
  );
  const sessionCheck = await resolveRetainedSessionForSend(
    vars,
    target,
    runner,
    def,
    logPrefix,
    opts.retainedSession,
  );
  if (!sessionCheck.ok) return false;
  if (isRunnerPaneRetired(runner)) {
    return sendRunnerInstructionHookOnly(
      vars,
      target,
      runner,
      message,
      logPrefix,
      effectiveTimeoutMs,
      loopStartMs,
      hookPromptAcceptedSinceMs,
      opts.recovery,
      sessionCheck.retainedSession,
    );
  }
  if (!def.requiresBusyComposerPoll && !opts.forceBusyPoll) {
    return sendWithoutBusyPoll(vars, target, runner, message, promptAcceptedSinceMs, logPrefix);
  }
  return sendWithBusyPoll(
    vars,
    target,
    runner,
    message,
    promptAcceptedSinceMs,
    logPrefix,
    loopStartMs + effectiveTimeoutMs,
  );
}
