import type { loadSlotVars } from '../../core/config.js';
import { resolveTmuxPaneId } from '../../core/tmux.js';
import { runnerActivityIsBusy } from '../observability-files.js';
import { runnerPromptDigest } from '../observability-prompt-digest.js';
import {
  isObservabilityReadingAuthoritative,
  selectIdleFromObservabilityAndPane,
} from '../observability-send-decision.js';
import type {
  ObservabilityReading,
  RunnerActivity,
  RunnerBackgroundWorkState,
  RunnerObservability,
  SlotVars,
} from '../observability-types.js';
import {
  type LaunchAckSignalSnapshot,
  probeRunnerHandoffAck,
  readRunnerPromptAcceptance,
  type RunnerHandoffAckProbe,
} from '../prompt-delivery-evidence.js';

import { getRunnerObservability } from './definitions.js';
import {
  detectRunnerLaunchBlocker,
  readRunnerLaunchBlocker,
  runnerPaneHasDeferredLaunchBlocker,
} from './launch-blockers.js';
import { runnerPaneLooksIdle, runnerPaneShowsPromptAccepted } from './pane-analysis.js';

export type HookPendingDecision =
  | { kind: 'delivered' }
  | { kind: 'hook' }
  | { kind: 'native-deferred' }
  | { kind: 'fallback' };

export type HookBusyDecision = { kind: 'hook'; busy: boolean } | { kind: 'fallback' };

/**
 * Slack applied to a delivery-acceptance cutoff so evidence a runner recorded a
 * moment before we sampled the clock still counts for that send. Applied within
 * one timebase at a time: the gateway clock for `sentAtMs`, the provider clock
 * for a native `promptAcceptanceBaselineMs`. Never mix the two — the provider
 * baseline can come from the slot's clock, and lowering it with a gateway
 * timestamp lets cross-node skew admit an older identical prompt as proof.
 */
export const PROMPT_ACCEPTANCE_CLOCK_TOLERANCE_MS = 500;

export async function readRunnerActivityFromObservability(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runner: string,
): Promise<ObservabilityReading<RunnerActivity> | null> {
  const observability = getRunnerObservability(runner);
  if (!observability) return null;
  try {
    return await observability.getActivity(vars, target);
  } catch (error) {
    console.warn(
      `[runner-observability] activity read failed for ${vars.slotId}: ${(error as Error).message}`,
    );
    return null;
  }
}

export async function readRunnerBackgroundWorkState(
  vars: SlotVars,
  target: string,
  runner: string,
): Promise<ObservabilityReading<RunnerBackgroundWorkState> | null> {
  const reader = getRunnerObservability(runner)?.getBackgroundWorkState;
  if (!reader) return null;
  try {
    return await reader(vars, target);
  } catch (error) {
    console.warn(
      `[runner-observability] background work read failed for ${vars.slotId}: ${(error as Error).message}`,
    );
    return { value: 'unknown', source: 'unknown', confidence: 'low', observedAt: Date.now() };
  }
}

export async function resolvePendingInstructionObsFirst(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runner: string,
  message: string,
  sinceMs: number | null,
): Promise<HookPendingDecision> {
  const observability = getRunnerObservability(runner);
  if (!observability || sinceMs == null) return { kind: 'fallback' };
  try {
    const reading = await observability.promptAccepted(
      vars,
      target,
      runnerPromptDigest(message),
      sinceMs,
      undefined,
      message,
    );
    if (!isObservabilityReadingAuthoritative(reading)) return { kind: 'fallback' };
    // Native runner session evidence is bound to this exact prompt and can stop a retry.
    if (reading.value === true) {
      return reading.source === 'signal' ? { kind: 'delivered' } : { kind: 'fallback' };
    }
    return { kind: 'hook' };
  } catch (error) {
    console.warn(
      `[runner-observability] promptAccepted read failed for ${vars.slotId}: ${(error as Error).message}`,
    );
    return { kind: 'fallback' };
  }
}

export async function runnerLooksIdleObsFirst(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runner: string,
  pane: string,
): Promise<boolean> {
  const paneIdle = runnerPaneLooksIdle(pane.split('\n'), runner);
  const reading = await readRunnerActivityFromObservability(vars, target, runner);
  return selectIdleFromObservabilityAndPane(reading, paneIdle).idle;
}

export async function waitForRunnerPromptSendReady(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runner: string,
  logPrefix: string,
  opts: {
    deadlineMs: number;
    pollIntervalMs: number;
    structuredTaskAccepted?: () => Promise<boolean>;
  },
): Promise<string> {
  const startedAt = Date.now();
  let pane = '';
  while (Date.now() < opts.deadlineMs) {
    const read = await readRunnerLaunchBlocker(vars, target, runner);
    pane = read.pane;
    const blocker = read.blocker;
    if (runnerPaneHasDeferredLaunchBlocker(pane, runner, blocker)) {
      console.log(
        `[${logPrefix}] waiting for ${blocker?.kind ?? 'launch-blocker'} before prompt send to ${target}`,
      );
      await new Promise((resolve) => setTimeout(resolve, opts.pollIntervalMs));
      continue;
    }
    if (await opts.structuredTaskAccepted?.()) return pane;
    if (await runnerLooksIdleObsFirst(vars, target, runner, pane)) {
      return pane;
    }
    await new Promise((resolve) => setTimeout(resolve, opts.pollIntervalMs));
  }
  const blocker = detectRunnerLaunchBlocker(pane, runner);
  if (runnerPaneHasDeferredLaunchBlocker(pane, runner, blocker)) {
    throw new Error(
      `Runner launch (${runner}) still blocked by ${blocker?.kind ?? 'launch-blocker'} after ${Math.round((Date.now() - startedAt) / 1000)}s in tmux target ${target}. Prompt delivery aborted.\nLast pane content:\n${pane}`,
    );
  }
  if (!(await runnerLooksIdleObsFirst(vars, target, runner, pane))) {
    throw new Error(
      `Runner launch (${runner}) did not reach a stable ready state within the prompt-send wait window in tmux target ${target}. Prompt delivery aborted.\nLast pane content:\n${pane}`,
    );
  }
  return pane;
}

async function probeRetainedSessionPromptAcceptance(
  observability: RunnerObservability,
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  retainedSession: { sessionId: string; sessionPath: string },
  message: string,
  promptAcceptedSinceMs: number,
): Promise<RunnerHandoffAckProbe | null> {
  if (!observability.promptAcceptedInSession) return null;
  try {
    const nativeReading = await observability.promptAcceptedInSession(
      vars,
      target,
      retainedSession.sessionId,
      retainedSession.sessionPath,
      message,
      promptAcceptedSinceMs,
    );
    if (
      isObservabilityReadingAuthoritative(nativeReading) &&
      nativeReading.value === true &&
      nativeReading.exactPromptMatch === true &&
      nativeReading.source === 'signal'
    ) {
      return {
        accepted: true,
        reason: 'exact prompt accepted by runner-native session history',
        source: 'native-signal',
        ...(nativeReading.turnToken ? { turnToken: nativeReading.turnToken } : {}),
      };
    }
  } catch (error) {
    console.warn(
      `[runner-observability] native promptAccepted read failed for ${vars.slotId}: ${(error as Error).message}`,
    );
  }
  return null;
}

function classifyPromptAcceptanceReading(
  reading: ObservabilityReading<boolean> | null,
  usesNativePromptAcceptance: boolean,
  requirePromptDigest?: boolean,
): RunnerHandoffAckProbe {
  if (!isObservabilityReadingAuthoritative(reading) || reading.value !== true) {
    return { accepted: false, reason: 'runner prompt acceptance not observed' };
  }
  const exactPromptAccepted =
    reading.exactPromptMatch === true &&
    reading.confidence === 'high' &&
    (reading.source === 'signal' || reading.source === 'hook');
  if (requirePromptDigest && !exactPromptAccepted) {
    return {
      accepted: false,
      reason: `digest-required handoff rejected non-exact ${reading.source} activity`,
    };
  }
  const nativeSignal = reading.source === 'signal';
  return {
    accepted: true,
    reason: nativeSignal
      ? 'exact prompt accepted by runner-native signal provider'
      : `runner ${reading.source} activity observed after prompt handoff`,
    source: nativeSignal
      ? 'native-signal'
      : reading.exactPromptMatch
        ? 'hook-digest'
        : 'hook-activity',
    // Hook timestamps are not native turn ids and cannot lease work.
    ...(reading.turnToken && (!usesNativePromptAcceptance || nativeSignal)
      ? { turnToken: reading.turnToken }
      : {}),
  };
}

export async function runnerHasDurablePromptHandoff(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runner: string,
  message: string,
  sinceMs: number,
  opts: {
    launchAckSignalPath?: string | null;
    launchAckBaseline?: LaunchAckSignalSnapshot | null;
    requirePromptDigest?: boolean;
    acceptExistingLaunchAck?: boolean;
    promptAcceptanceBaselineMs?: number | null;
    retainedSession?: { sessionId: string; sessionPath: string };
  } = {},
): Promise<RunnerHandoffAckProbe> {
  const observability = getRunnerObservability(runner);
  const usesNativePromptAcceptance = observability?.promptAcceptanceMode === 'native-text';
  const promptAcceptedSinceMs =
    opts.promptAcceptanceBaselineMs === undefined ? sinceMs : opts.promptAcceptanceBaselineMs;
  if (promptAcceptedSinceMs != null && opts.retainedSession && observability) {
    const retainedProbe = await probeRetainedSessionPromptAcceptance(
      observability,
      vars,
      target,
      opts.retainedSession,
      message,
      promptAcceptedSinceMs,
    );
    if (retainedProbe) return retainedProbe;
  }
  // Hook records carry the slot clock. Judging them by a gateway time lets an earlier session's
  // identical prompt pass when the slot runs ahead, so without a slot boundary they prove nothing.
  const readHooks = !usesNativePromptAcceptance && promptAcceptedSinceMs != null;
  const paneId = readHooks ? await resolveTmuxPaneId(vars, target) : null;
  const handoff = await probeRunnerHandoffAck(
    vars,
    target,
    message,
    promptAcceptedSinceMs ?? sinceMs,
    {
      paneId,
      launchAckSignalPath: opts.launchAckSignalPath,
      launchAckBaseline: opts.launchAckBaseline,
      requirePromptDigest: opts.requirePromptDigest,
      acceptExistingLaunchAck: opts.acceptExistingLaunchAck,
      preferHooks: readHooks,
    },
  );
  if (handoff.accepted) return handoff;
  if (!observability) return { accepted: false, reason: 'no runner observability provider' };
  if (promptAcceptedSinceMs == null) {
    return { accepted: false, reason: 'prompt acceptance baseline unavailable' };
  }
  try {
    const reading = await observability.promptAccepted(
      vars,
      target,
      runnerPromptDigest(message),
      promptAcceptedSinceMs,
      undefined,
      message,
    );
    return classifyPromptAcceptanceReading(
      reading,
      usesNativePromptAcceptance,
      opts.requirePromptDigest,
    );
  } catch (error) {
    console.warn(
      `[runner-observability] promptAccepted read failed for ${vars.slotId}: ${(error as Error).message}`,
    );
    return { accepted: false, reason: 'runner prompt acceptance probe failed' };
  }
}

export async function runnerShowsPromptDeliveryAccepted(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runner: string,
  message: string,
  sinceMs: number,
  postPane: string,
  previousPane: string,
  marker: string,
  opts: {
    launchAckSignalPath?: string | null;
    launchAckBaseline?: LaunchAckSignalSnapshot | null;
    requirePromptDigest?: boolean;
    acceptExistingLaunchAck?: boolean;
    promptAcceptanceBaselineMs?: number | null;
  } = {},
): Promise<boolean> {
  const promptAcceptanceBaselineMs =
    opts.promptAcceptanceBaselineMs == null
      ? opts.promptAcceptanceBaselineMs
      : opts.promptAcceptanceBaselineMs - PROMPT_ACCEPTANCE_CLOCK_TOLERANCE_MS;
  const handoff = await runnerHasDurablePromptHandoff(vars, target, runner, message, sinceMs, {
    ...opts,
    promptAcceptanceBaselineMs,
  });
  if (handoff.accepted) return true;
  // Digest-required callers (review/fix delivery) explicitly opted into the
  // runner capability contract. Cosmetic pane output is not acceptance: an
  // unsubmitted Claude composer can contain both the full prompt and a later
  // `❯` status line. Keep pane fallback only for callers that did not request
  // exact runner acknowledgement.
  if (opts.requirePromptDigest) return false;
  return runnerPaneShowsPromptAccepted(postPane, previousPane, message, marker, runner);
}

/** Poll for exact native/hook prompt acceptance without mutating the terminal. */
export async function observeRunnerPromptAcceptance(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runner: string,
  message: string,
  effectiveTimeoutMs: number,
  acceptanceSinceMs: number | undefined,
  retainedSession?: { sessionId: string; sessionPath: string },
): Promise<boolean> {
  if (!Number.isSafeInteger(acceptanceSinceMs) || acceptanceSinceMs! < 0)
    throw new Error('Launch observation requires a prompt acceptance boundary');
  const observability = getRunnerObservability(runner);
  if (!observability) return false;
  const loopStartMs = Date.now();
  do {
    const reading = await readRunnerPromptAcceptance(
      observability,
      vars,
      target,
      message,
      acceptanceSinceMs!,
      retainedSession,
    );
    if (
      reading?.value === true &&
      (reading.source === 'hook' || reading.source === 'signal') &&
      reading.confidence === 'high' &&
      reading.exactPromptMatch === true &&
      reading.observedAt >= acceptanceSinceMs!
    )
      return true;
    const remaining = loopStartMs + effectiveTimeoutMs - Date.now();
    if (remaining <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(500, remaining)));
  } while (Date.now() < loopStartMs + effectiveTimeoutMs);
  return false;
}

export async function resolveBusyComposerObsFirst(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runner: string,
): Promise<HookBusyDecision> {
  const reading = await readRunnerActivityFromObservability(vars, target, runner);
  if (isObservabilityReadingAuthoritative(reading) && reading.value !== 'unknown') {
    return { kind: 'hook', busy: runnerActivityIsBusy(reading.value) };
  }
  return { kind: 'fallback' };
}
