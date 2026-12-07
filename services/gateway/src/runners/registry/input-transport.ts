import { AsyncLocalStorage } from 'node:async_hooks';

import { type ExecResult, normalizeRunner } from '@farmslot/protocol';

import type { loadSlotVars } from '../../core/config.js';
import {
  pasteTmuxText,
  shellQuote,
  splitTmuxFields,
  tmuxFieldFormat,
  tmuxShellSnippet,
} from '../../core/tmux.js';
import {
  captureRunnerTmuxPaneTail,
  defaultRunnerSlotExec,
  type RunnerSlotExec,
} from '../../host-services/runner-slot-ops.js';
import { ensureWorkerContinuationReady } from '../continuation-ready.js';
import { writeRunnerPromptSentinel } from '../observability-sentinel.js';
import type { SlotVars } from '../observability-types.js';

import { runnerPromptSubmitKey } from './capabilities.js';
import { captureRunnerPromptAcceptanceBaseline, getRunnerObservability } from './definitions.js';
import { observeRunnerPromptAcceptance } from './observability-probes.js';
import { runnerPaneHasBufferedInstruction } from './pane-analysis.js';
import {
  PromptDeliveryUncertainError,
  type RunnerInstructionOutcome,
  type RunnerPromptMutation,
} from './types.js';

export type SubmitInstructionOutcome = 'ok' | 'not-buffered' | 'stuck';

export const PROMPT_TYPE_FAILURE_EXIT_CODE = 85;

/**
 * Per-send record of whether the composer was actually touched by typing.
 * Stored in AsyncLocalStorage so concurrent sends to different slots never collide.
 */
export const composerTouchStore = new AsyncLocalStorage<{ touched: boolean }>();

export const promptMutationStore = new AsyncLocalStorage<{
  started: RunnerPromptMutation;
  confirmedUntouched?: RunnerPromptMutation;
}>();

export function withRunnerPromptMutationBoundary<Result>(
  onMutation: RunnerPromptMutation,
  send: () => Promise<Result>,
  onConfirmedUntouched?: RunnerPromptMutation,
): Promise<Result> {
  return promptMutationStore.run(
    { started: onMutation, confirmedUntouched: onConfirmedUntouched },
    send,
  );
}

/** A stale ready signal never authorizes input to a shell or background runner. */
export async function execRunnerInput(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runner: string,
  command: (paneId: string) => string | Promise<string>,
  exec: RunnerSlotExec = defaultRunnerSlotExec,
): Promise<ExecResult> {
  const pane = await exec(
    vars,
    tmuxShellSnippet(
      `display-message -p -t ${shellQuote(target)} '${tmuxFieldFormat(
        '#{pane_id}',
        '#{pane_pid}',
        '#{pane_current_command}',
      )}'`,
    ),
  );
  const [paneId, panePid, foreground] = splitTmuxFields(pane.stdout.trim(), 3);
  if (pane.exitCode !== 0 || !/^%\d+$/.test(paneId ?? '') || !/^\d+$/.test(panePid ?? ''))
    throw new Error(`Runner input refused: terminal ${target} is unavailable; no input was sent`);
  const { buildRunnerInputHostGuardCommand, probeRunnerDescendantPid, isShellProcessCommand } =
    await import('../session-process.js');
  const probe = await probeRunnerDescendantPid(
    vars,
    panePid!,
    runner,
    { foregroundOnly: true, attempts: 2, deadline: Date.now() + 20_000 },
    { exec },
  );
  if (probe.state !== 'present')
    throw new Error(
      `Runner input refused: ${probe.state === 'unknown' ? `process check failed: ${probe.reason}` : isShellProcessCommand(foreground ?? '') ? `${target} is a shell without a live foreground ${runner}` : `no live foreground ${runner} in ${target}`}; no input was sent`,
    );
  // A transport resend could reach a shell after the checked runner exited.
  const hostGuard = buildRunnerInputHostGuardCommand(
    paneId!,
    panePid!,
    runner,
    PROMPT_TYPE_FAILURE_EXIT_CODE,
  );
  return exec(vars, `${hostGuard}\n${await command(paneId!)}`, { noRetry: true });
}

export function runnerKeysCommand(paneId: string, keys: string): string {
  return tmuxShellSnippet(`send-keys -t ${shellQuote(paneId)} ${keys} 2>/dev/null`);
}

export function execRunnerKeys(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runner: string,
  keys: string,
  exec: RunnerSlotExec = defaultRunnerSlotExec,
  beforeMutation?: RunnerPromptMutation,
): Promise<ExecResult> {
  return execRunnerInput(
    vars,
    target,
    runner,
    async (paneId) => {
      await beforeMutation?.();
      return runnerKeysCommand(paneId, keys);
    },
    exec,
  );
}

/** Guarded paste shared by post-launch prompts, farm steers and terminal sends. */
export async function pasteRunnerPromptInput(
  vars: SlotVars,
  target: string,
  runner: string,
  message: string,
  observation: {
    beforeInput?: () => Promise<void>;
    verifyInputTarget?: () => Promise<void>;
    afterSubmit?: () => Promise<void>;
  } = {},
): Promise<ExecResult> {
  let inputStarted = false;
  let pasteCompleted = false;
  let refused: ExecResult | undefined;
  try {
    await pasteTmuxText(vars, target, message, {
      submitKey: runnerPromptSubmitKey(runner),
      executeInput: async (paneId, command) => {
        const submitting = pasteCompleted || !message;
        const result = await execRunnerInput(vars, paneId, runner, async () => {
          if (!inputStarted) {
            await observation.beforeInput?.();
            await promptMutationStore.getStore()?.started();
            await observation.verifyInputTarget?.();
          }
          inputStarted = true;
          return command;
        });
        if (result.exitCode === PROMPT_TYPE_FAILURE_EXIT_CODE && !pasteCompleted) {
          inputStarted = false;
          refused = result;
        }
        if (result.exitCode === 0) {
          pasteCompleted = true;
          const touch = composerTouchStore.getStore();
          if (touch && message) touch.touched = true;
          if (submitting) await observation.afterSubmit?.();
        }
        return result;
      },
    });
    return { exitCode: 0, stdout: '', stderr: '' };
  } catch (error) {
    // The host guard proves no paste occurred. A cleanup failure still needs reporting.
    if (refused && !(error instanceof AggregateError)) return refused;
    if (inputStarted) {
      const touch = composerTouchStore.getStore();
      if (touch && message) touch.touched = true;
      throw new PromptDeliveryUncertainError(
        `Prompt paste to ${target} is uncertain: ${(error as Error).message}`,
        { cause: error },
      );
    }
    throw error;
  }
}

/** A transport write is not submission. Never retype after an unconfirmed paste. */
export async function submitRunnerPrompt(
  vars: SlotVars,
  target: string,
  runner: string,
  message: string,
  options: {
    submitOnly?: boolean;
    timeoutMs?: number;
    retainedSession?: { sessionId: string; sessionPath: string };
  } = {},
): Promise<RunnerInstructionOutcome> {
  await ensureWorkerContinuationReady(vars.slotId);
  const observability = getRunnerObservability(runner);
  if (!observability) return 'held-untouched';
  let retainedSession = options.retainedSession;
  let confirmed = false;
  let boundaryUnavailable = false;
  let sinceMs: number;
  try {
    const written = await pasteRunnerPromptInput(
      vars,
      target,
      runner,
      options.submitOnly ? '' : message,
      {
        beforeInput: async () => {
          retainedSession ??= (await observability.getSessionBinding?.(vars, target)) ?? undefined;
          const captured = await captureRunnerPromptAcceptanceBaseline(vars, target, runner);
          if (captured === null) {
            boundaryUnavailable = true;
            throw new Error('Runner prompt clock boundary is unavailable');
          }
          sinceMs = captured;
        },
        verifyInputTarget:
          runner === 'pi'
            ? async () => {
                if (!retainedSession) return;
                const live = await observability.getSessionDeliveryState(
                  vars,
                  target,
                  retainedSession.sessionId,
                  retainedSession.sessionPath,
                );
                if (live?.confidence !== 'high' || live.value === 'unknown') {
                  boundaryUnavailable = true;
                  throw new Error('The retained runner session is no longer in this pane');
                }
              }
            : undefined,
        afterSubmit: async () => {
          // A bare Enter can submit an existing draft, but its text is unknown here.
          if (!message.trim()) return;
          confirmed = await observeRunnerPromptAcceptance(
            vars,
            target,
            normalizeRunner(runner),
            message,
            options.timeoutMs ?? 2000,
            sinceMs,
            retainedSession,
          );
        },
      },
    );
    if (written.exitCode !== 0) {
      await promptMutationStore.getStore()?.confirmedUntouched?.();
      return 'held-untouched';
    }
  } catch (error) {
    if (boundaryUnavailable && !(error instanceof AggregateError)) return 'held-untouched';
    if (error instanceof PromptDeliveryUncertainError) return 'typed-unconfirmed';
    throw error;
  }
  return confirmed ? 'sent' : 'typed-unconfirmed';
}

/** Semantic terminal sends may return success only after the runner accepts the prompt. */
export async function sendRunnerPrompt(
  ...args: Parameters<typeof submitRunnerPrompt>
): Promise<void> {
  const outcome = await submitRunnerPrompt(...args);
  assertRunnerPromptSent(outcome);
}

export function assertRunnerPromptSent(outcome: RunnerInstructionOutcome): void {
  if (outcome !== 'sent')
    throw new Error(
      outcome === 'held-untouched'
        ? 'Runner submission was not confirmed; no input was sent.'
        : 'Runner submission was not confirmed; text may be buffered. Do not paste it again.',
    );
}

export async function submitRunnerInstruction(
  vars: SlotVars,
  target: string,
  runner: string,
  message: string,
  logPrefix: string,
  mode: 'send' | 'submit-existing',
  retainedSession?: { sessionId: string; sessionPath: string },
): Promise<SubmitInstructionOutcome> {
  if (mode === 'submit-existing') {
    const pane = await captureRunnerTmuxPaneTail(vars, target);
    if (!runnerPaneHasBufferedInstruction(pane, message, runner)) return 'not-buffered';
  } else {
    try {
      await writeRunnerPromptSentinel(vars, message);
    } catch (error) {
      console.warn(`[${logPrefix}] failed to write prompt sentinel: ${(error as Error).message}`);
    }
  }
  const outcome = await submitRunnerPrompt(vars, target, runner, message, {
    submitOnly: mode === 'submit-existing',
    retainedSession,
  });
  return outcome === 'sent' ? 'ok' : outcome === 'held-untouched' ? 'not-buffered' : 'stuck';
}
