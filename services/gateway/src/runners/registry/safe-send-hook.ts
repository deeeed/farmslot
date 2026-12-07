import type { loadSlotVars } from '../../core/config.js';
import { captureRunnerTmuxPaneTail } from '../../host-services/runner-slot-ops.js';
import { runnerPromptDigest } from '../observability-prompt-digest.js';
import {
  selectIdleFromObservabilityAndPane,
  selectPendingFromObservabilityAndPane,
} from '../observability-send-decision.js';
import type {
  ObservabilityReading,
  RunnerActivity,
  RunnerObservability,
} from '../observability-types.js';
import { readRunnerPromptAcceptance } from '../prompt-delivery-evidence.js';

import { getRunnerObservability } from './definitions.js';
import { submitRunnerInstruction } from './input-transport.js';
import {
  emitObservabilityDegradedRecovery,
  recordObservabilityDegradedDecision,
} from './observability-degraded-telemetry.js';
import { readRunnerActivityFromObservability } from './observability-probes.js';
import { runnerPaneComposerDraftState } from './pane-analysis.js';
import type { RunnerSendRecoveryContext } from './types.js';

type RetainedSessionBinding = { sessionId: string; sessionPath: string };
type HookOnlyIterationResult = 'sent' | 'failed' | 'hook-degraded' | 'composer-hold' | 'busy';

async function probeHookPromptAccepted(
  observability: RunnerObservability,
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runner: string,
  message: string,
  promptAcceptedSinceMs: number,
  retainedSession?: RetainedSessionBinding,
): Promise<
  { accepted: true } | { accepted: false; reading: ObservabilityReading<boolean> | null }
> {
  let promptReading: ObservabilityReading<boolean> | null = null;
  try {
    promptReading = await observability.promptAccepted(
      vars,
      target,
      runnerPromptDigest(message),
      promptAcceptedSinceMs,
      // Pane-retired path: absent hooks must resolve non-authoritative (degrade/hold).
      true,
      message,
    );
  } catch (error) {
    console.warn(
      `[runner-observability] promptAccepted read failed for ${vars.slotId}: ${(error as Error).message}`,
    );
  }
  if (promptReading?.value === true && promptReading.confidence === 'high') {
    if (!retainedSession || runner !== 'pi') return { accepted: true };
    const accepted = await readRunnerPromptAcceptance(
      observability,
      vars,
      target,
      message,
      promptAcceptedSinceMs,
      retainedSession,
    );
    if (
      accepted?.value === true &&
      accepted.confidence === 'high' &&
      (observability.promptAcceptedInSession || accepted.sessionId === retainedSession.sessionId)
    ) {
      return { accepted: true };
    }
    // A hook in a different session is not evidence about this instruction.
    promptReading = null;
  }
  return { accepted: false, reading: promptReading };
}

async function readHookActivityWithRetainedFallback(
  observability: RunnerObservability,
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runner: string,
  retainedSession?: RetainedSessionBinding,
): Promise<ObservabilityReading<RunnerActivity> | null> {
  const activity = await readRunnerActivityFromObservability(vars, target, runner);
  if (
    !retainedSession ||
    (activity && activity.value !== 'unknown' && activity.sessionId === retainedSession.sessionId)
  ) {
    return activity;
  }
  const sessionState = await observability.getSessionDeliveryState(
    vars,
    target,
    retainedSession.sessionId,
    retainedSession.sessionPath,
  );
  if (sessionState?.confidence !== 'high' || sessionState.value === 'unknown') return null;
  return {
    value: sessionState.value === 'idle' ? 'idle' : 'tool-running',
    source: sessionState.source,
    confidence: sessionState.confidence,
    observedAt: sessionState.observedAt,
    sessionId: retainedSession.sessionId,
  };
}

async function runHookOnlyPollIteration(
  observability: RunnerObservability,
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runner: string,
  message: string,
  logPrefix: string,
  promptAcceptedSinceMs: number,
  retainedSession?: RetainedSessionBinding,
): Promise<HookOnlyIterationResult> {
  const promptProbe = await probeHookPromptAccepted(
    observability,
    vars,
    target,
    runner,
    message,
    promptAcceptedSinceMs,
    retainedSession,
  );
  if (promptProbe.accepted) return 'sent';

  const activity = await readHookActivityWithRetainedFallback(
    observability,
    vars,
    target,
    runner,
    retainedSession,
  );
  const idleDecision = selectIdleFromObservabilityAndPane(activity, false, true);
  if (idleDecision.degraded) {
    await recordObservabilityDegradedDecision(
      vars,
      target,
      runner,
      { signal: 'activity', reading: activity },
      logPrefix,
    );
    return 'hook-degraded';
  }
  if (!idleDecision.idle) return 'busy';

  const pendingDecision = selectPendingFromObservabilityAndPane(promptProbe.reading, false, true);
  if (pendingDecision.degraded) {
    await recordObservabilityDegradedDecision(
      vars,
      target,
      runner,
      { signal: 'pending', reading: promptProbe.reading },
      logPrefix,
    );
    return 'hook-degraded';
  }
  if (pendingDecision.pending) {
    const submitted = await submitRunnerInstruction(
      vars,
      target,
      runner,
      message,
      logPrefix,
      'submit-existing',
      runner === 'pi' ? retainedSession : undefined,
    );
    if (submitted === 'ok') return 'sent';
    if (submitted === 'stuck') return 'failed';
  }

  // Pre-send safety confirmation: confirm live composer is empty before typing fresh.
  const preSendPane = await captureRunnerTmuxPaneTail(vars, target, 40, true);
  const composerState = runnerPaneComposerDraftState(preSendPane, runner);
  if (composerState !== 'empty') {
    console.warn(
      `[${logPrefix}] hook-only send held: live composer state '${composerState}' in ${target}; not typing to avoid concatenation`,
    );
    return 'composer-hold';
  }

  const sent = await submitRunnerInstruction(
    vars,
    target,
    runner,
    message,
    logPrefix,
    'send',
    retainedSession,
  );
  return sent === 'ok' ? 'sent' : 'failed';
}

/**
 * ADR-032 Phase 3 hook-only send loop. Reached only when `isRunnerPaneRetired` is true.
 * Resolves send/hold decisions from hooks only and emits ADR-031 degraded recovery on timeout.
 */
export async function sendRunnerInstructionHookOnly(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runner: string,
  message: string,
  logPrefix: string,
  effectiveTimeoutMs: number,
  loopStartMs: number,
  promptAcceptedSinceMs: number,
  recovery?: RunnerSendRecoveryContext,
  retainedSession?: RetainedSessionBinding,
): Promise<boolean> {
  const observability = getRunnerObservability(runner);
  if (!observability) return false;
  const deadline = loopStartMs + effectiveTimeoutMs;
  // Track WHY the window held, kept distinct so the terminal audit record names the real cause: a
  // hook lapse (degraded hook signal) versus a composer hold (foreign/unverifiable draft the hook
  // signal cannot see). A composer hold with a healthy hook must NOT be recorded as a hook lapse.
  let sawHookDegraded = false;
  let sawComposerHold = false;
  while (Date.now() < deadline) {
    const step = await runHookOnlyPollIteration(
      observability,
      vars,
      target,
      runner,
      message,
      logPrefix,
      promptAcceptedSinceMs,
      retainedSession,
    );
    if (step === 'sent') return true;
    if (step === 'failed') return false;
    if (step === 'hook-degraded') sawHookDegraded = true;
    else if (step === 'composer-hold') sawComposerHold = true;
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  if (sawHookDegraded) {
    await emitObservabilityDegradedRecovery(
      vars,
      target,
      runner,
      logPrefix,
      recovery,
      'hook-lapse',
    );
  } else if (sawComposerHold) {
    await emitObservabilityDegradedRecovery(
      vars,
      target,
      runner,
      logPrefix,
      recovery,
      'composer-draft',
    );
  } else {
    console.warn(
      `[${logPrefix}] runner ${runner} stayed busy; skipped sending duplicate/queued prompt to ${target}`,
    );
  }
  return false;
}
