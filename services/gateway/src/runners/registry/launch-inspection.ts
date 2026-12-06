import path from 'node:path';

import { parse as parseLaunchShell } from 'shell-quote';

import { isReviewerWindowName, normalizeRunner, type WorkerSignal } from '@farmslot/protocol';

import type { loadSlotVars } from '../../core/config.js';
import { slotWriteFiles } from '../../core/slot-io.js';
import {
  DEVSERVER_LOG_WINDOW_NAME,
  resolveTmuxSession,
  shellQuote,
  splitTmuxFields,
  tmuxFieldFormat,
} from '../../core/tmux.js';
import { runRunnerTmuxCommand } from '../../host-services/runner-slot-ops.js';
import { isTerminalWorkerSignal, normalizeWorkerSignal } from '../../tasks/worker-signals.js';
import type { SlotVars } from '../observability-types.js';
import { resolveWorkerDispatchPrompt } from '../worker-prompt.js';

import { runnerSupportsTmuxNudges } from './capabilities.js';
import { getRunnerDefinition, isKnownRunner } from './definitions.js';
import type { RunnerLaunchPaths } from './types.js';

type HeadlessPrintMode = 'interactive' | 'headless' | 'unknown';
const UNRESOLVED_LAUNCH_VARIABLE = '\u0000';
const SHELL_REDIRECT_OPS = new Set(['>', '>>', '<', '>&', '<&', '<<<']);
const SHELL_SEPARATOR_OPS = new Set(['&&', '||', ';', ';;', '|', '|&', '&', '(', ')']);
const DISPATCH_PROMPT_FILE = 'DISPATCH-PROMPT.md';

/** Interrupt an active turn using only the registered runner capability. */
export async function interruptRunnerTurn(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runnerId?: string | null,
): Promise<boolean> {
  if (!isKnownRunner(runnerId)) return false;
  const keys = getRunnerDefinition(runnerId).interruptKeys;
  if (keys.length === 0) return false;
  await runRunnerTmuxCommand(
    vars,
    `send-keys -t ${shellQuote(target)} ${keys.map((key) => shellQuote(key)).join(' ')}`,
    { timeout: 5000 },
  );
  return true;
}

function skipShellEnvPrefixes(words: string[]): number {
  let position = 0;
  while (position < words.length) {
    const word = words[position];
    if (/^[A-Za-z_][A-Za-z_0-9]*=/.test(word) || word === 'exec') {
      position++;
    } else if (path.posix.basename(word) === 'env') {
      position++;
      while (
        words[position] === '-i' ||
        (words[position] !== undefined && /^[A-Za-z_][A-Za-z_0-9]*=/.test(words[position]))
      ) {
        position++;
      }
    } else {
      break;
    }
  }
  return position;
}

function runnerArgvForShellSegment(
  runner: string,
  words: string[],
  vars?: RunnerLaunchPaths,
): string[] | null {
  const definition = getRunnerDefinition(runner);
  const position = skipShellEnvPrefixes(words);
  const executable = words[position];
  if (!executable) return null;
  const configured = definition.headlessPrintPath && vars?.[definition.headlessPrintPath];
  if (
    executable === configured ||
    definition.headlessPrintExecutables?.includes(path.posix.basename(executable))
  ) {
    return words.slice(position + 1);
  }
  if (path.posix.basename(executable) !== 'node') return null;
  const script = words[position + 1];
  if (
    !script ||
    !definition.headlessPrintEntrypoints?.some((entrypoint) => script.endsWith(`/${entrypoint}`))
  ) {
    return null;
  }
  return words.slice(position + 2);
}

function argMatchesHeadlessFlag(arg: string, flag: string): boolean {
  return (
    arg === flag ||
    (flag.startsWith('--') && arg.startsWith(`${flag}=`)) ||
    (flag.length === 2 && /^-[A-Za-z]{2,}$/u.test(arg) && arg.slice(1).includes(flag[1]))
  );
}

function argvUsesHeadlessFlag(runner: string, argv: string[]): boolean {
  const stopAt = argv.indexOf('--');
  const flags = getRunnerDefinition(runner).headlessPrintFlags;
  if (!flags) return false;
  return argv
    .slice(0, stopAt < 0 ? undefined : stopAt)
    .some((arg) => flags.some((flag) => argMatchesHeadlessFlag(arg, flag)));
}

function headlessPrintMode(
  runner: string,
  launchCommand: unknown,
  vars?: RunnerLaunchPaths,
): HeadlessPrintMode {
  if (typeof launchCommand !== 'string' || !launchCommand.trim()) return 'interactive';
  if (!getRunnerDefinition(runner).headlessPrintExecutables) return 'interactive';
  let tokens: ReturnType<typeof parseLaunchShell>;
  try {
    tokens = parseLaunchShell(launchCommand, () => UNRESOLVED_LAUNCH_VARIABLE);
  } catch {
    return 'unknown';
  }
  let words: string[] = [];
  let mode: HeadlessPrintMode = 'unknown';
  const inspectSegment = (): boolean => {
    const argv = runnerArgvForShellSegment(runner, words, vars);
    words = [];
    if (!argv) return true;
    if (argv.some((word) => word.includes(UNRESOLVED_LAUNCH_VARIABLE))) return false;
    if (mode !== 'unknown') return false;
    mode = argvUsesHeadlessFlag(runner, argv) ? 'headless' : 'interactive';
    return true;
  };
  let redirectTarget = false;
  for (const token of tokens) {
    if (redirectTarget) {
      redirectTarget = false;
      continue;
    }
    if (typeof token === 'string') {
      words.push(token);
    } else if ('op' in token && token.op === 'glob') {
      words.push(token.pattern);
    } else if ('comment' in token) {
      break;
    } else if ('op' in token && SHELL_REDIRECT_OPS.has(token.op)) {
      redirectTarget = true;
    } else if ('op' in token && SHELL_SEPARATOR_OPS.has(token.op)) {
      if (!inspectSegment()) return 'unknown';
    } else {
      return 'unknown';
    }
  }
  return inspectSegment() ? mode : 'unknown';
}

export function runnerLaunchCommandUsesHeadlessPrint(
  runnerId?: string | null,
  launchCommand?: unknown,
  vars?: RunnerLaunchPaths,
): boolean {
  return headlessPrintMode(normalizeRunner(runnerId), launchCommand, vars) === 'headless';
}

export function runnerSupportsTmuxNudgesForLaunch(
  runnerId?: string | null,
  launchCommand?: unknown,
  vars?: RunnerLaunchPaths,
): boolean {
  const runner = normalizeRunner(runnerId);
  return (
    runnerSupportsTmuxNudges(runner) &&
    headlessPrintMode(runner, launchCommand, vars) === 'interactive'
  );
}

export function runnerTmuxNudgeUnsupportedDescription(
  runnerId?: string | null,
  launchCommand?: unknown,
  violationType?: string,
  vars?: RunnerLaunchPaths,
): string {
  const runner = normalizeRunner(runnerId);
  const reason =
    violationType === 'stuck'
      ? 'has not produced terminal output'
      : violationType === 'idle'
        ? 'appears idle'
        : 'is waiting';
  if (runnerLaunchCommandUsesHeadlessPrint(runner, launchCommand, vars)) {
    return `${runner} ${reason}, but this lane was launched with --print/headless, so tmux keystrokes cannot reach a live chat prompt. Re-run or resume the worker instead of using tmux nudge.`;
  }
  if (
    runnerSupportsTmuxNudges(runner) &&
    headlessPrintMode(runner, launchCommand, vars) === 'unknown'
  ) {
    return `${runner} ${reason}, but its launch argv could not be identified, so tmux nudge safety is unknown. Inspect the launch before sending pane instructions.`;
  }
  return `${runnerId ?? 'runner'} ${reason}, but this launch mode does not support tmux nudges`;
}

function dispatchPromptPointer(taskDir: string): string {
  return `Read ${JSON.stringify(path.posix.join(taskDir, DISPATCH_PROMPT_FILE))} and follow its instructions.`;
}

/** The returned text is also the exact prompt used for acknowledgement and session binding. */
export async function prepareRunnerDispatchPrompt(
  vars: SlotVars,
  runnerId: string,
  message: string,
  taskDir: string,
): Promise<string> {
  if (!getRunnerDefinition(runnerId).fileBackedDispatchPrompt) return message;
  await slotWriteFiles(
    vars,
    path.posix.isAbsolute(taskDir) ? taskDir : path.posix.join(vars.remoteRepo, taskDir),
    [{ path: DISPATCH_PROMPT_FILE, content: Buffer.from(message).toString('base64'), mode: 0o600 }],
  );
  return dispatchPromptPointer(taskDir);
}

/**
 * The exact prompt a dispatch hands its worker, for the dispatch itself and for recovery matching
 * acknowledgements against it. Only dispatch materializes a file-backed prompt's file.
 */
export async function workerDispatchPrompt(
  vars: SlotVars,
  runnerId: string,
  task: { taskFile: string; taskDir: string },
  { materialize }: { materialize: boolean },
): Promise<string> {
  if (!materialize && getRunnerDefinition(runnerId).fileBackedDispatchPrompt)
    return dispatchPromptPointer(task.taskDir);
  const message = await resolveWorkerDispatchPrompt(vars.projectName, task);
  return materialize ? prepareRunnerDispatchPrompt(vars, runnerId, message, task.taskDir) : message;
}

export function runnerSignalShowsCompletion(signalText: string): boolean {
  let signal: unknown;
  try {
    signal = JSON.parse(signalText);
  } catch {
    // A missing/incomplete/partially-written signal is expected while workers
    // are still running. It is not completion evidence.
    return false;
  }
  if (!signal || typeof signal !== 'object') return false;
  const result = normalizeWorkerSignal(signal as WorkerSignal);
  return (
    result.ok &&
    isTerminalWorkerSignal(result.signal) &&
    (result.signal.status === 'complete' || result.signal.status === 'done')
  );
}

export async function resolvePrimaryWorkerTarget(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
): Promise<string> {
  const session = await resolveTmuxSession(vars.slotId, vars);
  const result = await runRunnerTmuxCommand(
    vars,
    `list-windows -t ${shellQuote(`=${session}`)} -F '${tmuxFieldFormat(
      '#{window_index}',
      '#{window_name}',
    )}' 2>/dev/null`,
  );
  if (result.exitCode !== 0)
    throw new Error(
      `Cannot inspect worker windows in ${session}: ${result.stderr || `exit ${result.exitCode}`}`,
    );
  for (const line of result.stdout.split('\n')) {
    const [index, name] = splitTmuxFields(line.trim(), 2);
    if (index && name !== DEVSERVER_LOG_WINDOW_NAME && !isReviewerWindowName(name))
      return `${session}:${index}`;
  }
  throw new Error(`Tmux session ${session} has no worker window`);
}

export function stripRunnerNoise(content: string, runnerId?: string | null): string {
  const runner = normalizeRunner(runnerId);
  const lines = content
    .split('\n')
    .map((line) => line.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trimEnd());

  if (runner === 'claude') {
    return lines
      .filter((line) => !/^─ Worked for /.test(line))
      .filter((line) => !/^⏵/.test(line))
      .filter((line) => !/^─{10,}/.test(line))
      .filter((line) => !/^⏸/.test(line))
      .filter((line) => !/\[OMC#.*\]/.test(line))
      .filter((line) => !/shift\+tab to cycle/i.test(line))
      .join('\n');
  }

  return lines.join('\n');
}
