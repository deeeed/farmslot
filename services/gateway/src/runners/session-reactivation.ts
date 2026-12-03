import { isTerminalWorkerSignalStatus, type SafetyTier } from '@farmslot/protocol';

import { type loadSlotVars, resolveProjectRuntimeDir } from '../core/config.js';
import { execOnSlot } from '../core/exec.js';
import {
  listExactTmuxWindows,
  resolveExactTmuxWindowPane,
  resolveTmuxPaneId,
  resolveTmuxWindowId,
  respawnTmuxWindowWithCommand,
  shellQuote,
  TMUX_WINDOW_RESPAWN_SETTLE_MS,
  tmuxShellSnippet,
} from '../core/tmux.js';
import { ensureNodeSupportBundle } from '../node-support/ensure.js';

import { ensureWorkerContinuationReady } from './continuation-ready.js';
import {
  agentBrowserSessionExport,
  buildLaunchCommand,
  buildRunnerSessionReloadCommand,
  RUNNER_LAUNCH_READY_TIMEOUT_MS,
} from './launch-command.js';
import { writeRunnerPromptSentinel } from './observability-sentinel.js';
import {
  type LaunchAckSignalSnapshot,
  readLaunchAckSignalSnapshot,
} from './prompt-delivery-evidence.js';
import {
  captureRunnerPromptAcceptanceBaseline,
  execRunnerKeys,
  getRunnerDefinition,
  getRunnerObservability,
  normalizeRunner,
  resolveLaunchBlockerWithFreshEvidence,
  resolveSafeSendTimeoutMs,
  type RetainedSessionHandoff,
  runnerContextResetCommand,
  runnerHasDurablePromptHandoff,
  runnerNeedsPostLaunchPrompt,
  type RunnerPromptMutation,
  runnerRetainedSessionHandoff,
  type RunnerSendRecoveryContext,
  runnerSupportsSessionContinuation,
  sendRunnerInstructionSafely,
  sendRunnerPostLaunchPrompt,
  withRunnerPromptMutationBoundary,
  WORKER_ENV_PREFIX,
} from './registry.js';
import { buildRunnerObservabilityInstallCommand } from './runner-observability.js';
import {
  isRunnerAliveUnderPane,
  probeRunnerDescendantPid,
  resolveRunnerSessionBinding,
  resumableSessionContentProbeCommand,
} from './session-process.js';

type SlotVars = Awaited<ReturnType<typeof loadSlotVars>>;
const RUNNER_SESSION_ACCEPTANCE_POLL_MS = 2_000;
const RUNNER_TURN_TOKEN_GRACE_MS = 2_000;

export interface RunnerSessionReactivationOptions {
  vars: SlotVars;
  target: string;
  runnerId: string;
  sessionId?: string | null;
  sessionPath?: string | null;
  model?: string | null;
  prompt: string;
  effort?: string | null;
  safetyTier?: SafetyTier;
  /** 'off' for an autonomous run: a relaunched or resumed model has no question tool. */
  modelQuestions?: 'off';
  /** Optional harness profile id (`pi-stock`, `pi-farmslot-v1`, `pi-farmslot-v1+subagent`). */
  harnessProfileId?: string | null;
  runtimeDir?: string;
  taskDir?: string;
  taskFile?: string;
  replacementReadySignalPath?: string | null;
  replacementReadySignalAttemptId?: string | null;
  replacementReadySignal?: LaunchAckSignalSnapshot | null;
  launchAckSignalPath?: string | null;
  launchAckBaseline?: LaunchAckSignalSnapshot | null;
  acceptExistingLaunchAck?: boolean;
  priorPromptSendAttempted?: boolean;
  onPromptMutationStart?: RunnerPromptMutation;
  onPromptMutationConfirmedUntouched?: RunnerPromptMutation;
  timeoutMs?: number;
  recovery?: RunnerSendRecoveryContext;
  sendLogPrefix?: string;
  forceBusyPoll?: boolean;
  /** Override the runner's retained handoff for this delivery (extra-review follow-up). */
  handoff?: RetainedSessionHandoff;
}

export type RetainedSessionDeliveryResult =
  | {
      delivered: true;
      acknowledgement: 'structured' | 'safe-send';
      turnToken?: string;
      /**
       * The delivery respawned the runner with the prompt in its argv, so the prompt went to a
       * new runner session. The caller's retained binding names the replaced session; it must
       * capture the new one from the pane.
       */
      runnerReplaced?: true;
    }
  | {
      delivered: false;
      disposition: 'safe-send' | 'hold';
      reason: string;
      retryable?: boolean;
      sendAttempted?: boolean;
    };

function taskSignalMatchesAttempt(
  raw: string | null,
  attemptId: string | null | undefined,
): boolean {
  if (!attemptId) return true;
  if (!raw) return false;
  try {
    return (JSON.parse(raw) as { attemptId?: unknown }).attemptId === attemptId;
  } catch {
    return false;
  }
}

async function relaunchRunnerWithArgvPrompt(
  options: RunnerSessionReactivationOptions,
): Promise<RetainedSessionDeliveryResult> {
  const runner = normalizeRunner(options.runnerId);
  let exactTarget = options.target;
  if (!/^[@%]\d+$/.test(exactTarget)) {
    const separator = exactTarget.indexOf(':');
    const windowSelector = separator > 0 ? exactTarget.slice(separator + 1).split('.', 1)[0] : '';
    if (windowSelector && !/^\d+$/.test(windowSelector)) {
      const matches = await listExactTmuxWindows(
        options.vars,
        exactTarget.slice(0, separator),
        windowSelector,
      );
      if (matches.length !== 1) {
        return {
          delivered: false,
          disposition: 'hold',
          reason: `${runner} argv relaunch target ${options.target} resolves to ${matches.length} exact named windows`,
          retryable: false,
          sendAttempted: false,
        };
      }
      exactTarget = matches[0]!.windowId;
    }
  }
  const owningPane = await resolveExactTmuxWindowPane(options.vars, exactTarget);
  if (!owningPane) {
    return {
      delivered: false,
      disposition: 'hold',
      reason: `${runner} argv relaunch requires an exact pane or named role window target`,
      retryable: false,
    };
  }
  const panes = await execOnSlot(
    options.vars,
    tmuxShellSnippet(`list-panes -t ${shellQuote(owningPane.paneId)} -F '#{pane_id}'`),
  );
  if (panes.exitCode !== 0) {
    return {
      delivered: false,
      disposition: 'hold',
      reason: `Cannot inspect ${runner} argv relaunch window ${options.target}: ${panes.stderr || panes.stdout || `exit ${panes.exitCode}`}`,
      retryable: false,
    };
  }
  const paneCount = panes.stdout.split('\n').filter((line) => line.trim()).length;
  if (paneCount !== 1) {
    return {
      delivered: false,
      disposition: 'hold',
      reason: `${runner} argv relaunch window ${options.target} has ${paneCount} panes; refusing window-wide replacement`,
      retryable: false,
    };
  }
  const owningWindowId = await resolveTmuxWindowId(options.vars, owningPane.paneId);
  if (!owningWindowId) {
    return {
      delivered: false,
      disposition: 'hold',
      reason: `Cannot resolve the exact tmux window that owns ${owningPane.paneId}`,
      retryable: true,
      sendAttempted: false,
    };
  }
  if (!options.launchAckSignalPath) {
    return {
      delivered: false,
      disposition: 'hold',
      reason: `${runner} argv relaunch requires a task-scoped acknowledgement signal`,
      retryable: false,
      sendAttempted: false,
    };
  }
  const existingRunner = await probeRunnerDescendantPid(options.vars, owningPane.panePid, runner, {
    timeout: 10_000,
  });
  if (existingRunner.state === 'unknown') {
    return {
      delivered: false,
      disposition: 'hold',
      reason: `Cannot establish whether ${runner} still owns ${options.target}: ${existingRunner.reason ?? 'process probe unavailable'}`,
      retryable: true,
      sendAttempted: false,
    };
  }
  if (existingRunner.state === 'present') {
    const replacementReadySignalPath = options.replacementReadySignalPath?.trim();
    if (!replacementReadySignalPath) {
      return {
        delivered: false,
        disposition: 'hold',
        reason: `Live ${runner} replacement requires a prior task signal`,
        retryable: true,
        sendAttempted: false,
      };
    }
    const preservedReplacementReady = options.replacementReadySignal;
    const replacementReady = isTerminalWorkerSignalStatus(preservedReplacementReady?.status ?? null)
      ? preservedReplacementReady
      : await readLaunchAckSignalSnapshot(options.vars, replacementReadySignalPath);
    if (
      !replacementReady ||
      !isTerminalWorkerSignalStatus(replacementReady.status) ||
      !taskSignalMatchesAttempt(replacementReady.raw, options.replacementReadySignalAttemptId)
    ) {
      return {
        delivered: false,
        disposition: 'hold',
        reason: `Live ${runner} prior task is not terminal at ${replacementReadySignalPath}; refusing process replacement`,
        retryable: true,
        sendAttempted: false,
      };
    }
  }
  try {
    await ensureWorkerContinuationReady(options.vars.slotId);
  } catch (error) {
    return {
      delivered: false,
      disposition: 'hold',
      reason: `${runner} argv relaunch runtime readiness failed: ${(error as Error).message}`,
      retryable: true,
      sendAttempted: false,
    };
  }
  // Capture this at the mutation boundary. A caller baseline may predate other
  // work and could let an unrelated pre-relaunch write acknowledge this task.
  const acknowledgementBaseline = await readLaunchAckSignalSnapshot(
    options.vars,
    options.launchAckSignalPath,
  );
  if (acknowledgementBaseline === null) {
    return {
      delivered: false,
      disposition: 'hold',
      reason: `Cannot capture the task-signal baseline before ${runner} argv relaunch`,
      retryable: true,
      sendAttempted: false,
    };
  }

  await ensureNodeSupportBundle(options.vars, options.runtimeDir ?? '.agent');
  const launchedAt = Date.now();
  const deadline = launchedAt + (options.timeoutMs ?? RUNNER_LAUNCH_READY_TIMEOUT_MS);
  const launchCommand = buildLaunchCommand(
    options.vars,
    runner,
    options.model ?? undefined,
    options.prompt,
    {
      effort: options.effort ?? undefined,
      safetyTier: options.safetyTier,
      runtimeDir: options.runtimeDir,
      taskDir: options.taskDir,
      taskFile: options.taskFile,
      modelQuestions: options.modelQuestions,
      harnessProfileId: options.harnessProfileId,
    },
  );
  try {
    await respawnTmuxWindowWithCommand(
      options.vars,
      owningWindowId,
      `${WORKER_ENV_PREFIX} && ${agentBrowserSessionExport(options.vars.slotId)} && ${launchCommand}`,
      { preserveWindowAfterExit: true, beforeRespawn: options.onPromptMutationStart },
    );
  } catch (error) {
    return {
      delivered: false,
      disposition: 'hold',
      reason: `${runner} argv relaunch may have started but tmux did not confirm completion: ${(error as Error).message}`,
      retryable: false,
      sendAttempted: true,
    };
  }
  let replacementRunnerAlive = false;
  while (Date.now() < deadline) {
    const pane = await resolveExactTmuxWindowPane(options.vars, owningWindowId);
    if (
      pane &&
      (await isRunnerAliveUnderPane(options.vars, pane.panePid, runner, { timeout: 10_000 }))
    ) {
      replacementRunnerAlive = true;
      break;
    }
    await new Promise((resolve) =>
      setTimeout(
        resolve,
        Math.max(0, Math.min(TMUX_WINDOW_RESPAWN_SETTLE_MS, deadline - Date.now())),
      ),
    );
  }
  if (!replacementRunnerAlive) {
    return {
      delivered: false,
      disposition: 'hold',
      reason: `${runner} argv relaunch did not leave a live runner in ${options.target}`,
      retryable: true,
      sendAttempted: true,
    };
  }

  while (Date.now() < deadline) {
    const acknowledgement = await runnerHasDurablePromptHandoff(
      options.vars,
      owningWindowId,
      runner,
      options.prompt,
      launchedAt,
      {
        launchAckSignalPath: options.launchAckSignalPath,
        launchAckBaseline: acknowledgementBaseline,
        requirePromptDigest: true,
        acceptExistingLaunchAck: false,
      },
    );
    if (acknowledgement.accepted) {
      return { delivered: true, acknowledgement: 'structured', runnerReplaced: true };
    }
    await new Promise((resolve) =>
      setTimeout(
        resolve,
        Math.max(0, Math.min(RUNNER_SESSION_ACCEPTANCE_POLL_MS, deadline - Date.now())),
      ),
    );
  }

  return {
    delivered: false,
    disposition: 'hold',
    reason: `${runner} argv relaunch did not advance ${options.launchAckSignalPath}`,
    retryable: false,
    sendAttempted: true,
  };
}

export type LiveRunnerDeliveryOptions = RunnerSessionReactivationOptions & {
  promptMarker: string;
};

/**
 * Replace an idle retained TUI with a resumed instance that receives its next
 * task through the runner's argv contract. This avoids interpreting TUI glyphs
 * or mutating an unknown composer buffer with send-keys.
 */
async function reactivateRunnerSessionWithPrompt(
  options: RunnerSessionReactivationOptions & { sessionId: string },
): Promise<RetainedSessionDeliveryResult> {
  const runner = normalizeRunner(options.runnerId);
  if (!runnerSupportsSessionContinuation(runner, 'tmux')) {
    return {
      delivered: false,
      disposition: 'safe-send',
      reason: `Runner '${runner}' does not support retained resume-with-prompt handoff`,
    };
  }
  const observability = getRunnerObservability(runner);
  if (!observability) {
    return {
      delivered: false,
      disposition: 'safe-send',
      reason: `Runner '${runner}' has no structured session-delivery provider`,
    };
  }
  let paneMutationStarted = false;
  try {
    const panes = await execOnSlot(
      options.vars,
      tmuxShellSnippet(`list-panes -t ${shellQuote(options.target)} -F '#{pane_id}'`),
    );
    if (panes.exitCode !== 0) {
      return {
        delivered: false,
        disposition: 'safe-send',
        reason: `Cannot inspect retained runner window ${options.target}: ${panes.stderr || panes.stdout || `exit ${panes.exitCode}`}`,
      };
    }
    const paneCount = panes.stdout.split('\n').filter((line) => line.trim()).length;
    if (paneCount !== 1) {
      return {
        delivered: false,
        disposition: 'safe-send',
        reason: `Retained runner window ${options.target} has ${paneCount} panes; refusing window-wide replacement`,
      };
    }

    const sessionPath = options.sessionPath?.trim();
    if (!sessionPath) {
      return {
        delivered: false,
        disposition: 'safe-send',
        reason: `Retained ${runner} session ${options.sessionId} has no resumable session path`,
      };
    }

    const state = await observability.getSessionDeliveryState(
      options.vars,
      options.target,
      options.sessionId,
      sessionPath,
    );
    if (state?.value !== 'idle' || state.confidence !== 'high') {
      return {
        delivered: false,
        disposition: 'safe-send',
        reason: `Retained ${runner} session ${options.sessionId} is ${state?.value ?? 'unknown'}; refusing to replace a session without structured terminal proof`,
      };
    }
    // Content, not just existence: a failed copy leaves a zero-byte transcript
    // beside a valid idle receipt, and a runner that resumes by file opens a new
    // conversation there — whose own prompt acknowledgement then looks like
    // continuity. An empty transcript is not a session to hand back.
    const probe = await execOnSlot(options.vars, resumableSessionContentProbeCommand(sessionPath), {
      timeout: 10_000,
    });
    if (probe.exitCode !== 0) {
      return {
        delivered: false,
        disposition: 'safe-send',
        reason: `Retained ${runner} session file is unavailable or empty: ${sessionPath}`,
      };
    }

    const runtimeDir =
      options.runtimeDir ?? (await resolveProjectRuntimeDir(options.vars.projectName));
    const promptSentinel = await writeRunnerPromptSentinel(options.vars, options.prompt);
    const promptAcceptanceBaselineMs = await captureRunnerPromptAcceptanceBaseline(
      options.vars,
      options.target,
      runner,
      promptSentinel.sentAt,
    );
    if (promptAcceptanceBaselineMs == null) {
      return {
        delivered: false,
        disposition: 'safe-send',
        reason: `Retained ${runner} prompt acceptance baseline is unavailable`,
      };
    }
    await ensureNodeSupportBundle(options.vars, runtimeDir);
    const command = `${WORKER_ENV_PREFIX} && ${agentBrowserSessionExport(options.vars.slotId)} && ${buildRunnerSessionReloadCommand(
      options.vars,
      runner,
      options.model,
      options.sessionId,
      {
        // This path was just verified on the slot above; it is also the form a
        // runner like pi needs to resume at all.
        sessionPath,
        effort: options.effort,
        safetyTier: options.safetyTier,
        modelQuestions: options.modelQuestions,
        harnessProfileId: options.harnessProfileId,
        runtimeDir,
        taskDir: options.taskDir,
        initialPrompt: options.prompt,
      },
    )}`;
    await ensureWorkerContinuationReady(options.vars.slotId);
    await respawnTmuxWindowWithCommand(options.vars, options.target, command, {
      preserveWindowAfterExit: true,
      beforeRespawn: async () => {
        paneMutationStarted = true;
        await options.onPromptMutationStart?.();
      },
    });
    let trustPromptConfirmed = false;
    let acknowledgedWithoutTurnTokenAt: number | null = null;

    const deadline = Date.now() + (options.timeoutMs ?? RUNNER_LAUNCH_READY_TIMEOUT_MS);
    while (Date.now() < deadline) {
      const accepted = await runnerHasDurablePromptHandoff(
        options.vars,
        options.target,
        runner,
        options.prompt,
        promptAcceptanceBaselineMs,
        {
          requirePromptDigest: true,
          promptAcceptanceBaselineMs,
          retainedSession: { sessionId: options.sessionId, sessionPath },
        },
      );
      // Only exact post-respawn prompt evidence is accepted; generic activity,
      // task signals, and pane text cannot acknowledge this resumed prompt.
      if (
        accepted.accepted &&
        (accepted.turnToken || !getRunnerObservability(runner)?.getTurnState)
      ) {
        return {
          delivered: true,
          acknowledgement: 'structured',
          ...(accepted.turnToken ? { turnToken: accepted.turnToken } : {}),
        };
      }
      if (accepted.accepted) acknowledgedWithoutTurnTokenAt ??= Date.now();
      if (
        acknowledgedWithoutTurnTokenAt != null &&
        Date.now() - acknowledgedWithoutTurnTokenAt >= RUNNER_TURN_TOKEN_GRACE_MS
      ) {
        return { delivered: true, acknowledgement: 'structured' };
      }
      if (!trustPromptConfirmed) {
        const trustResult = await resolveLaunchBlockerWithFreshEvidence({
          runnerId: runner,
          target: options.target,
          logPrefix: 'retained-handoff',
          exec: (tmuxCommand) => execOnSlot(options.vars, tmuxShellSnippet(tmuxCommand)),
          sendKeys: (keys) => execRunnerKeys(options.vars, options.target, runner, keys),
          refreshCodexHooks:
            runner === 'codex'
              ? async () => {
                  const refreshed = await execOnSlot(
                    options.vars,
                    buildRunnerObservabilityInstallCommand(
                      options.vars,
                      runner,
                      options.vars.remoteRepo,
                      runtimeDir,
                    ),
                  );
                  if (refreshed.exitCode !== 0) {
                    throw new Error(
                      `Failed to refresh trusted Codex hooks: ${refreshed.stderr || refreshed.stdout || `exit ${refreshed.exitCode}`}`,
                    );
                  }
                }
              : undefined,
          logNoFreshEvidence: false,
        });
        trustPromptConfirmed = trustResult.outcome === 'sent';
      }
      await new Promise((resolve) => setTimeout(resolve, RUNNER_SESSION_ACCEPTANCE_POLL_MS));
    }
    if (acknowledgedWithoutTurnTokenAt != null) {
      return { delivered: true, acknowledgement: 'structured' };
    }
    return {
      delivered: false,
      disposition: 'hold',
      reason: `Reloaded ${runner} session ${options.sessionId}, but no exact structured prompt acknowledgement arrived`,
      retryable: false,
    };
  } catch (error) {
    return {
      delivered: false,
      disposition: 'hold',
      reason: `Retained ${runner} handoff failed: ${(error as Error).message}`,
      retryable: !paneMutationStarted,
    };
  }
}

/**
 * Deliver a task to a retained runner session through the runner's declared
 * protocol. Callers provide session facts; they never interpret runner UI.
 */
export async function deliverPromptToRetainedRunnerSession(
  options: RunnerSessionReactivationOptions,
): Promise<RetainedSessionDeliveryResult> {
  const runner = normalizeRunner(options.runnerId);
  const deliver = getRunnerDefinition(runner).deliverPrompt;
  if (deliver) {
    const delivered = await deliver(options);
    if (delivered) return delivered;
  }
  const handoff = runnerRetainedSessionHandoff(runner);
  if (runnerSupportsSessionContinuation(runner, 'tmux')) {
    const sessionId = options.sessionId?.trim();
    if (!sessionId) {
      return {
        delivered: false,
        disposition: 'safe-send',
        reason: `Runner '${runner}' requires a persisted session id for retained handoff`,
      };
    }
    return reactivateRunnerSessionWithPrompt({ ...options, sessionId });
  }
  if (handoff === 'in-place') {
    return deliverPromptInPlace(options);
  }
  return {
    delivered: false,
    disposition: 'safe-send',
    reason: `Runner '${runner}' does not support retained-session handoff`,
  };
}

/** Deliver through the shared non-destructive in-place runner contract. */
export async function deliverPromptInPlace(
  options: RunnerSessionReactivationOptions,
): Promise<RetainedSessionDeliveryResult> {
  const runner = normalizeRunner(options.runnerId);
  try {
    const delayedAcknowledgement = await probeDelayedPromptAcknowledgement(options);
    if (delayedAcknowledgement) return delayedAcknowledgement;
    if (options.priorPromptSendAttempted) {
      return retryableUnacknowledgedPriorSendHold(runner);
    }
    const timeoutMs = options.timeoutMs ?? resolveSafeSendTimeoutMs(runner);
    const sentAtMs = Date.now();
    const promptAcceptanceBaselineMs = await captureRunnerPromptAcceptanceBaseline(
      options.vars,
      options.target,
      runner,
      sentAtMs,
    );
    const send = () =>
      sendRunnerInstructionSafely(
        options.vars,
        options.target,
        runner,
        options.prompt,
        options.sendLogPrefix ?? '[retained-handoff]',
        timeoutMs,
        {
          forceBusyPoll: options.forceBusyPoll ?? true,
          recovery: options.recovery,
          ...(options.sessionId && options.sessionPath
            ? {
                retainedSession: {
                  sessionId: options.sessionId,
                  sessionPath: options.sessionPath,
                },
              }
            : {}),
        },
      );
    const accepted = options.onPromptMutationStart
      ? await withRunnerPromptMutationBoundary(
          options.onPromptMutationStart,
          send,
          options.onPromptMutationConfirmedUntouched,
        )
      : await send();
    if (accepted && options.launchAckSignalPath) {
      // Pane-only runners have no exact prompt hook/native acknowledgement.
      // Probe the generic task signal once, then preserve the runner-specific
      // safe-send result instead of waiting for a capability they do not expose.
      const observability = getRunnerObservability(runner);
      if (!observability) {
        const acknowledgement = await runnerHasDurablePromptHandoff(
          options.vars,
          options.target,
          runner,
          options.prompt,
          sentAtMs,
          {
            launchAckSignalPath: options.launchAckSignalPath,
            launchAckBaseline: options.launchAckBaseline,
            requirePromptDigest: true,
            acceptExistingLaunchAck: options.acceptExistingLaunchAck,
            promptAcceptanceBaselineMs,
            ...(options.sessionId && options.sessionPath
              ? {
                  retainedSession: {
                    sessionId: options.sessionId,
                    sessionPath: options.sessionPath,
                  },
                }
              : {}),
          },
        );
        return acknowledgement.accepted
          ? {
              delivered: true,
              acknowledgement: 'structured',
              ...(acknowledgement.turnToken ? { turnToken: acknowledgement.turnToken } : {}),
            }
          : { delivered: true, acknowledgement: 'safe-send' };
      }
      const acknowledgementDeadline = Date.now() + Math.min(timeoutMs, 30_000);
      let acknowledgedWithoutTurnTokenAt: number | null = null;
      while (Date.now() < acknowledgementDeadline) {
        const acknowledgement = await runnerHasDurablePromptHandoff(
          options.vars,
          options.target,
          runner,
          options.prompt,
          sentAtMs,
          {
            launchAckSignalPath: options.launchAckSignalPath,
            launchAckBaseline: options.launchAckBaseline,
            requirePromptDigest: true,
            acceptExistingLaunchAck: options.acceptExistingLaunchAck,
            promptAcceptanceBaselineMs,
            ...(options.sessionId && options.sessionPath
              ? {
                  retainedSession: {
                    sessionId: options.sessionId,
                    sessionPath: options.sessionPath,
                  },
                }
              : {}),
          },
        );
        if (acknowledgement.accepted) {
          if (acknowledgement.turnToken || !observability.getTurnState) {
            return {
              delivered: true,
              acknowledgement: 'structured',
              ...(acknowledgement.turnToken ? { turnToken: acknowledgement.turnToken } : {}),
            };
          }
          acknowledgedWithoutTurnTokenAt ??= Date.now();
          if (Date.now() - acknowledgedWithoutTurnTokenAt >= RUNNER_TURN_TOKEN_GRACE_MS) {
            return { delivered: true, acknowledgement: 'structured' };
          }
        }
        await new Promise((resolve) =>
          setTimeout(
            resolve,
            Math.max(
              0,
              Math.min(RUNNER_SESSION_ACCEPTANCE_POLL_MS, acknowledgementDeadline - Date.now()),
            ),
          ),
        );
      }
      if (acknowledgedWithoutTurnTokenAt != null) {
        return { delivered: true, acknowledgement: 'structured' };
      }
      return {
        delivered: false,
        disposition: 'hold',
        reason: `Live ${runner} retained handoff was sent, but the task signal or exact prompt hook did not acknowledge it`,
        retryable: false,
      };
    }
    if (accepted) return { delivered: true, acknowledgement: 'safe-send' };
    return {
      delivered: false,
      disposition: 'hold',
      reason: `Live ${runner} retained handoff was not accepted; refusing a destructive fresh-dispatch fallback`,
      retryable: true,
    };
  } catch (error) {
    return {
      delivered: false,
      disposition: 'hold',
      reason: `Live ${runner} retained handoff failed: ${(error as Error).message}`,
    };
  }
}

/** Reset a live runner through its declared native context command. */
export async function resetLiveRunnerContext(
  options: Omit<RunnerSessionReactivationOptions, 'prompt'>,
): Promise<RetainedSessionDeliveryResult> {
  const runner = normalizeRunner(options.runnerId);
  const resetCommand = runnerContextResetCommand(runner);
  if (!resetCommand) {
    return {
      delivered: false,
      disposition: 'safe-send',
      reason: `Runner '${runner}' does not declare a native context-reset command`,
    };
  }
  return deliverPromptInPlace({
    ...options,
    prompt: resetCommand,
    priorPromptSendAttempted: false,
    launchAckSignalPath: null,
    launchAckBaseline: null,
    sendLogPrefix: options.sendLogPrefix ?? '[runner-context-reset]',
  });
}

async function probeDelayedPromptAcknowledgement(
  options: RunnerSessionReactivationOptions,
): Promise<RetainedSessionDeliveryResult | null> {
  if (!options.priorPromptSendAttempted) return null;
  const acknowledgement = await runnerHasDurablePromptHandoff(
    options.vars,
    options.target,
    normalizeRunner(options.runnerId),
    options.prompt,
    // The prompt contains the task-scoped path, so its digest is the durable
    // recovery identity. Unlike gateway timestamps, it is safe across node
    // clock skew and proves whether the lost in-memory send already happened.
    0,
    {
      launchAckSignalPath: options.launchAckSignalPath,
      launchAckBaseline: options.launchAckBaseline,
      acceptExistingLaunchAck: false,
      requirePromptDigest: true,
      promptAcceptanceBaselineMs: 0,
      ...(options.sessionId && options.sessionPath
        ? {
            retainedSession: {
              sessionId: options.sessionId,
              sessionPath: options.sessionPath,
            },
          }
        : {}),
    },
  );
  return acknowledgement.accepted
    ? {
        delivered: true,
        acknowledgement: 'structured',
        ...(acknowledgement.turnToken ? { turnToken: acknowledgement.turnToken } : {}),
      }
    : null;
}

function retryableUnacknowledgedPriorSendHold(runner: string): RetainedSessionDeliveryResult {
  return {
    delivered: false,
    disposition: 'hold',
    reason: `A prior ${runner} retained handoff send was recorded, but no exact prompt acknowledgement is available; refusing duplicate delivery`,
    retryable: true,
  };
}

/** Prefer native retained resume, then use the shared non-destructive in-place contract. */
export async function deliverPromptWithRetainedFallback(
  options: RunnerSessionReactivationOptions,
): Promise<RetainedSessionDeliveryResult> {
  let resolvedOptions = options;
  const runner = normalizeRunner(options.runnerId);
  const argvRelaunch = runnerRetainedSessionHandoff(runner) === 'argv-relaunch';
  try {
    const delayedAcknowledgement = await probeDelayedPromptAcknowledgement(options);
    // An argv-relaunch runner's earlier send was itself a respawn.
    if (delayedAcknowledgement?.delivered && argvRelaunch)
      return { ...delayedAcknowledgement, runnerReplaced: true };
    if (delayedAcknowledgement) return delayedAcknowledgement;
    if (options.priorPromptSendAttempted) {
      return retryableUnacknowledgedPriorSendHold(normalizeRunner(options.runnerId));
    }
  } catch (error) {
    return {
      delivered: false,
      disposition: 'hold',
      reason: `Delayed retained handoff acknowledgement probe failed: ${(error as Error).message}`,
    };
  }

  if (argvRelaunch) {
    return relaunchRunnerWithArgvPrompt(options);
  }
  if (
    runnerRetainedSessionHandoff(runner) === 'resume-with-prompt' &&
    (!options.sessionId?.trim() || !options.sessionPath?.trim())
  ) {
    try {
      const paneId = await resolveTmuxPaneId(options.vars, options.target);
      const binding = paneId
        ? await resolveRunnerSessionBinding(options.vars, runner, [], {
            paneId,
            slotId: options.vars.slotId,
          })
        : null;
      if (binding) {
        resolvedOptions = {
          ...options,
          sessionId: binding.runnerSessionId,
          sessionPath: binding.runnerSessionPath,
        };
      }
    } catch (error) {
      // Binding enrichment is optional; retain the caller's persisted identity
      // and let the standard native/in-place delivery contract decide safely.
      console.warn(
        `[retained-handoff] failed to enrich runner session binding for ${options.target}: ${(error as Error).message}`,
      );
    }
  }
  const retained = await deliverPromptToRetainedRunnerSession(resolvedOptions);
  if (!retained.delivered && retained.disposition === 'safe-send') {
    return deliverPromptInPlace(resolvedOptions);
  }
  return retained;
}

/**
 * Deliver to the runner session the caller actually owns.
 *
 * A complete persisted binding requests retained continuity. No binding means
 * the workflow intentionally launched a fresh replacement and must use the
 * same verified post-launch contract as initial dispatch. A partial binding is
 * unsafe: it proves neither continuity nor a fresh session, so fail closed.
 */
export async function deliverPromptToLiveRunner(
  options: LiveRunnerDeliveryOptions,
): Promise<RetainedSessionDeliveryResult> {
  const runner = normalizeRunner(options.runnerId);
  const deliver = getRunnerDefinition(runner).deliverPrompt;
  if (deliver) {
    const delivered = await deliver(options);
    if (delivered) return delivered;
  }
  const handoff = options.handoff ?? runnerRetainedSessionHandoff(runner);
  if (handoff === 'argv-relaunch') {
    return deliverPromptWithRetainedFallback(options);
  }

  const sessionId = options.sessionId?.trim() ?? '';
  const sessionPath = options.sessionPath?.trim() ?? '';
  if (sessionId && sessionPath) return deliverPromptWithRetainedFallback(options);
  if (sessionId || sessionPath) {
    return {
      delivered: false,
      disposition: 'hold',
      reason: 'Runner session binding is incomplete; refusing to guess retained or fresh delivery',
      retryable: false,
    };
  }

  if (!runnerNeedsPostLaunchPrompt(runner)) return deliverPromptInPlace(options);

  // `forceBusyPoll` and `recovery` are options of safe-send's busy-composer
  // poll loop, which is what the in-place contract uses to reach an occupied
  // retained session. The post-launch contract below does not run that loop —
  // it waits for the runner's own send-ready state before every attempt — so
  // there is nothing to forward them to. Thread them here only if this path
  // ever gains a busy-composer wait.
  try {
    const delayedAcknowledgement = await probeDelayedPromptAcknowledgement(options);
    if (delayedAcknowledgement) return delayedAcknowledgement;
    if (options.priorPromptSendAttempted) {
      return retryableUnacknowledgedPriorSendHold(runner);
    }
    const handoffAckSinceMs = Date.now();
    const send = () =>
      sendRunnerPostLaunchPrompt(
        options.vars,
        options.target,
        runner,
        options.prompt,
        options.promptMarker,
        options.sendLogPrefix ?? 'live-runner-handoff',
        {
          readyTimeoutMs: options.timeoutMs ?? RUNNER_LAUNCH_READY_TIMEOUT_MS,
          maxAttempts: 5,
          ...(options.taskDir
            ? {
                blockerSnapshotPath: `${options.taskDir}/artifacts/runner-blockers/live-runner-handoff.txt`,
              }
            : {}),
          ...(options.launchAckSignalPath
            ? {
                signalPath: options.launchAckSignalPath,
                launchAckSignalPath: options.launchAckSignalPath,
              }
            : {}),
          launchAckBaseline: options.launchAckBaseline,
          requirePromptDigest: true,
          acceptExistingLaunchAck: options.acceptExistingLaunchAck,
          handoffAckSinceMs,
          softAcceptOnHandoffAck: true,
          ...(options.runtimeDir ? { runtimeDir: options.runtimeDir } : {}),
        },
      );
    if (options.onPromptMutationStart) {
      await withRunnerPromptMutationBoundary(
        options.onPromptMutationStart,
        send,
        options.onPromptMutationConfirmedUntouched,
      );
    } else {
      await send();
    }
    return { delivered: true, acknowledgement: 'structured' };
  } catch (error) {
    return {
      delivered: false,
      disposition: 'hold',
      reason: `Fresh ${runner} handoff failed: ${(error as Error).message}`,
      retryable: true,
    };
  }
}
