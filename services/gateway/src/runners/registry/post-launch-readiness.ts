import type { loadSlotVars } from '../../core/config.js';
import {
  captureFullRunnerTmuxPane,
  captureRunnerTmuxPaneTail,
} from '../../host-services/runner-slot-ops.js';
import { runnerActivityIsBusy } from '../observability-files.js';
import { isObservabilityReadingAuthoritative } from '../observability-send-decision.js';
import { paneOpenQuestion } from '../pane-state-script.js';
import { liveComposerHoldsInstruction, liveComposerState } from '../runner-pane-input.js';

import {
  detectRunnerLaunchBlocker,
  runnerPaneHasDeferredLaunchBlocker,
  writeRunnerLaunchBlockerSnapshot,
} from './launch-blockers.js';
import {
  readRunnerActivityFromObservability,
  runnerLooksIdleObsFirst,
} from './observability-probes.js';
import {
  runnerPaneShouldSubmitExistingInstruction,
  runnerPaneShowsTaskAlreadyRunning,
} from './pane-analysis.js';
import {
  type BlockerAttemptCounts,
  formatBlockerSnapshot,
  type PostLaunchContext,
  throwFatalLaunchBlocker,
  tryAutoResolveLaunchBlocker,
  writeOptionalFailureSnapshot,
} from './post-launch-blockers.js';

// At each deadline, deterministic evidence alone may still hand the runner to delivery:
// - an authoritative idle hook reading (a pane with a ticking status line never stabilises),
//   only over an empty composer or one holding exactly this instruction, never a draft;
// - with no authoritative reading, the exact instruction in the live composer.
// A launch blocker, an open question or a busy/awaiting-input reading hands over nothing.
async function evaluateDeadlineHandover(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runner: string,
  message: string,
  marker: string,
  logPrefix: string,
): Promise<{ handover: true; plainPane: string } | { handover: false }> {
  const pane = await captureFullRunnerTmuxPane(vars, target, true);
  const hook = await readRunnerActivityFromObservability(vars, target, runner);
  const hookActivity =
    isObservabilityReadingAuthoritative(hook) && hook.value !== 'unknown' ? hook.value : null;
  const plainPane = pane.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
  const composerState = liveComposerState(pane);
  const composerHoldsInstruction = liveComposerHoldsInstruction(pane, message);
  const deliveryReadsBuffered = runnerPaneShouldSubmitExistingInstruction(
    plainPane,
    message,
    marker,
    runner,
  );
  const quiet = !detectRunnerLaunchBlocker(plainPane, runner) && !paneOpenQuestion(plainPane);
  const handover =
    quiet &&
    deliveryReadsBuffered === composerHoldsInstruction &&
    (hookActivity
      ? !runnerActivityIsBusy(hookActivity) &&
        (composerHoldsInstruction || composerState === 'empty')
      : composerHoldsInstruction);
  if (!handover) return { handover: false };
  console.log(
    `[${logPrefix}] ${target} handed to delivery at the readiness deadline: ${
      hookActivity ? `activity reports ${hookActivity}` : 'the instruction is in the live composer'
    }`,
  );
  return { handover: true, plainPane };
}

interface ReadinessLoopState {
  readyDeadline: number;
  deadlineExtended: boolean;
  blockerResolveDeadlineExtended: boolean;
  lastCapturedPane: string;
  lastPaneActivityAt: number;
  lastPane: string;
  stableCount: number;
  ready: boolean;
  extraWindowGiven: boolean;
  attempts: BlockerAttemptCounts;
  snapshottedBlockers: Set<string>;
}

async function pollReadinessStep(
  ctx: PostLaunchContext,
  state: ReadinessLoopState,
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  message: string,
  marker: string,
  logPrefix: string,
): Promise<'already-accepted' | 'ready' | 'continue'> {
  const pane = await captureFullRunnerTmuxPane(vars, target);
  if (pane !== state.lastCapturedPane) {
    state.lastCapturedPane = pane;
    state.lastPaneActivityAt = Date.now();
  }
  // A cold-starting runner can still be painting its boot output when the deadline
  // expires. Extend once by half the budget while activity is recent.
  if (
    !state.deadlineExtended &&
    state.readyDeadline - Date.now() <= ctx.pollIntervalMs &&
    Date.now() - state.lastPaneActivityAt <= 3 * ctx.pollIntervalMs
  ) {
    state.deadlineExtended = true;
    state.readyDeadline += Math.round(ctx.readyTimeoutMs / 2);
    console.log(
      `[${logPrefix}] runner in ${target} still starting at the readiness deadline — extending once by ${Math.round(ctx.readyTimeoutMs / 2000)}s`,
    );
  }

  const blocker = detectRunnerLaunchBlocker(pane, ctx.runner);
  if (blocker && ctx.opts.blockerSnapshotPath && !state.snapshottedBlockers.has(blocker.kind)) {
    await writeRunnerLaunchBlockerSnapshot(
      vars,
      ctx.opts.blockerSnapshotPath,
      formatBlockerSnapshot(vars, ctx.runner, target, blocker.kind, blocker.summary, pane),
    );
    state.snapshottedBlockers.add(blocker.kind);
  }
  const resolvedReason = await tryAutoResolveLaunchBlocker(
    vars,
    target,
    ctx.runner,
    pane,
    blocker,
    logPrefix,
    ctx.opts,
    state.attempts,
  );
  if (resolvedReason) {
    if (!state.blockerResolveDeadlineExtended) {
      state.blockerResolveDeadlineExtended = true;
      const bumpMs = Math.round(ctx.readyTimeoutMs / 2);
      state.readyDeadline = Math.max(state.readyDeadline, Date.now()) + bumpMs;
      console.log(
        `[${logPrefix}] extended readiness deadline by ${Math.round(bumpMs / 1000)}s after ${resolvedReason} in ${target}`,
      );
    }
    state.stableCount = 0;
    state.lastPane = '';
    return 'continue';
  }
  if (runnerPaneHasDeferredLaunchBlocker(pane, ctx.runner)) {
    state.stableCount = 0;
    state.lastPane = '';
    return 'continue';
  }
  if (blocker) await throwFatalLaunchBlocker(blocker, ctx);

  if (ctx.structuredTaskAccepted && (await ctx.structuredTaskAccepted())) {
    return 'already-accepted';
  }
  const paneClaimsTaskActive = runnerPaneShowsTaskAlreadyRunning(pane, message, marker, ctx.runner);
  if (!ctx.structuredTaskAccepted && paneClaimsTaskActive) {
    console.log(
      `[${logPrefix}] prompt already executing in ${target}; skipping duplicate post-launch send`,
    );
    return 'already-accepted';
  }
  if (
    (ctx.structuredTaskAccepted && paneClaimsTaskActive) ||
    !(await runnerLooksIdleObsFirst(vars, target, ctx.runner, pane))
  ) {
    state.stableCount = 0;
    state.lastPane = '';
    return 'continue';
  }
  if (pane === state.lastPane) {
    state.stableCount++;
    if (state.stableCount >= ctx.stabilityPolls) {
      state.ready = true;
      return 'ready';
    }
  } else {
    state.stableCount = 1;
    state.lastPane = pane;
  }
  return 'continue';
}

export async function waitForPostLaunchReadiness(
  ctx: PostLaunchContext,
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  message: string,
  marker: string,
  logPrefix: string,
): Promise<{ outcome: 'already-accepted' } | { outcome: 'ready'; lastPane: string }> {
  const readyStart = Date.now();
  const state: ReadinessLoopState = {
    readyDeadline: readyStart + ctx.readyTimeoutMs,
    deadlineExtended: false,
    blockerResolveDeadlineExtended: false,
    lastCapturedPane: '',
    lastPaneActivityAt: readyStart,
    lastPane: '',
    stableCount: 0,
    ready: false,
    extraWindowGiven: false,
    attempts: {
      workspaceTrust: 0,
      grokProject: 0,
      codexHooksReview: 0,
      codexUpdatePrompt: 0,
    },
    snapshottedBlockers: new Set<string>(),
  };

  const actAtDeadline = async (): Promise<boolean> => {
    const decision = await evaluateDeadlineHandover(
      vars,
      target,
      ctx.runner,
      message,
      marker,
      logPrefix,
    );
    if (decision.handover) {
      state.ready = true;
      state.lastPane = decision.plainPane;
      return false;
    }
    if (state.extraWindowGiven) return false;
    state.extraWindowGiven = true;
    state.readyDeadline = Date.now() + ctx.readyTimeoutMs;
    console.warn(
      `[${logPrefix}] ${target} not ready at the readiness deadline; waiting ${Math.round(ctx.readyTimeoutMs / 1000)}s more for a stable ready pane`,
    );
    return true;
  };

  while (Date.now() < state.readyDeadline || (await actAtDeadline())) {
    await new Promise((r) => setTimeout(r, ctx.pollIntervalMs));
    const step = await pollReadinessStep(ctx, state, vars, target, message, marker, logPrefix);
    if (step === 'already-accepted') return { outcome: 'already-accepted' };
    if (step === 'ready') break;
  }

  if (!state.ready) {
    const timeoutPane = await captureRunnerTmuxPaneTail(vars, target, 80);
    const snapshotNote = await writeOptionalFailureSnapshot(
      vars,
      ctx.opts.blockerSnapshotPath,
      ctx.runner,
      target,
      'ready-timeout',
      'runner launch did not reach a stable ready state before prompt delivery timed out.',
      timeoutPane,
    );
    throw new Error(
      `Runner launch (${ctx.runner}) did not reach a stable ready state within ${ctx.readyTimeoutMs / 1000}s` +
        `${state.extraWindowGiven ? ` (and ${ctx.readyTimeoutMs / 1000}s more after the deadline)` : ''} in tmux target ${target}. ` +
        `Prompt delivery aborted to avoid sending into a half-booted runner TUI.${snapshotNote}\n` +
        `Last pane content:\n${timeoutPane}`,
    );
  }
  return { outcome: 'ready', lastPane: state.lastPane };
}
