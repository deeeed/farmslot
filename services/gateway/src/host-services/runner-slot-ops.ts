// Typed host-service boundary for runner registry slot shell and tmux operations.
import type { SlotVars } from '../core/config.js';
import { execOnSlot, type ExecResult } from '../core/exec.js';
import { shellQuote, tmuxShellSnippet } from '../core/tmux.js';

export type RunnerSlotExec = typeof execOnSlot;

/** Run a runner-owned shell command on the slot (e.g. observability bundle refresh). */
export async function runRunnerSlotCommand(
  vars: SlotVars,
  command: string,
  optsOrCwd?: Parameters<RunnerSlotExec>[2],
): Promise<ExecResult> {
  return execOnSlot(vars, command, optsOrCwd);
}

export const defaultRunnerSlotExec: RunnerSlotExec = runRunnerSlotCommand;

/** Run a tmux subcommand on the slot with an optional timeout. */
export async function runRunnerTmuxCommand(
  vars: SlotVars,
  tmuxCommand: string,
  opts?: { timeout?: number },
): Promise<ExecResult> {
  return execOnSlot(vars, tmuxShellSnippet(tmuxCommand), opts);
}

/** Capture the full visible pane (optionally preserving ANSI escape sequences). */
export async function captureFullRunnerTmuxPane(
  vars: SlotVars,
  target: string,
  preserveAnsi = false,
): Promise<string> {
  return (
    await execOnSlot(
      vars,
      tmuxShellSnippet(
        `capture-pane -p${preserveAnsi ? ' -e' : ''} -t ${shellQuote(target)} 2>/dev/null`,
      ),
    )
  ).stdout;
}

/** Capture the trailing N lines of a runner tmux pane. */
export async function captureRunnerTmuxPaneTail(
  vars: SlotVars,
  target: string,
  tailLines = 40,
  preserveAnsi = false,
): Promise<string> {
  return (
    await execOnSlot(
      vars,
      tmuxShellSnippet(
        `capture-pane -p${preserveAnsi ? ' -e' : ''} -t ${shellQuote(target)} 2>/dev/null | tail -${tailLines}`,
      ),
    )
  ).stdout;
}

/** Read a runner signal file relative to the slot's remote repo directory. */
export async function readRunnerSignalFile(
  vars: SlotVars,
  signalPath: string,
): Promise<ExecResult> {
  return execOnSlot(vars, `cat ${shellQuote(signalPath)} 2>/dev/null`, vars.remoteRepo);
}
