import path from 'node:path';

import { opencodeEnvironment } from '@farmslot/agent-runtime/native/opencode';
import type { SafetyTier, ScriptedRunnerConfig } from '@farmslot/protocol';

import { quoteRunnerArgValue } from '../core/hooks.js';
import { shellExpressionForRemotePath } from '../core/remote-paths.js';
import { shellQuote } from '../core/tmux.js';

import { buildAntigravityArgvPrompt } from './antigravity-launch.js';
import { assertSafeRunnerArgumentValue } from './registry.js';

export interface ScriptedCommandLaunchConfig {
  command: string;
  timeoutMs?: number;
  cwd?: string;
}

/**
 * Argv-prompt runners (Cursor, Antigravity) put the task on the launch line via `{task_prompt}`.
 * Pool templates that only expand `{runner_path} {safety_flags}` drop it, so
 * review respawns an idle TUI. Insert the placeholder next to the runner
 * invocation — not after a trailing `printf` / `;` command.
 */
export function withArgvTaskPromptPlaceholder(dispatchCmd: string): string {
  if (dispatchCmd.includes('{task_prompt}')) return dispatchCmd;
  if (dispatchCmd.includes('{safety_flags}')) {
    return dispatchCmd.replace('{safety_flags}', '{safety_flags} {task_prompt}');
  }
  const runnerPlaceholder = dispatchCmd.match(
    /\{(?:runner_path|cursor_path|antigravity_path|runner)\}/,
  );
  if (runnerPlaceholder?.[0]) {
    return dispatchCmd.replace(runnerPlaceholder[0], `${runnerPlaceholder[0]} {task_prompt}`);
  }
  return `${dispatchCmd} {task_prompt}`;
}

const RUNNER_PATH_PLACEHOLDERS: Readonly<Record<string, string>> = {
  codex: '{codex_path}',
  opencode: '{opencode_path}',
  cursor: '{cursor_path}',
  grok: '{grok_path}',
  pi: '{pi_path}',
  antigravity: '{antigravity_path}',
};

/**
 * Detect whether the pool's dispatch_cmd is runner-aware — i.e. it already
 * references the runner binary via {runner_path}, {runner}, or a
 * runner-specific placeholder such as {codex_path}/{opencode_path}/{cursor_path}/{grok_path}/{antigravity_path}.
 */
export function dispatchCmdIsRunnerAware(
  dispatchCmd: string | undefined | null,
  runner: string,
): boolean {
  if (!dispatchCmd) return false;
  if (dispatchCmd.includes('{runner_path}') || dispatchCmd.includes('{runner}')) return true;
  const placeholder = RUNNER_PATH_PLACEHOLDERS[runner];
  return Boolean(placeholder && dispatchCmd.includes(placeholder));
}

export function buildDispatchRunnerArgs(
  runner: string,
  resolvedEffort: string | undefined,
  modelFlag: string,
  cmdHasEffortPlaceholder: boolean,
  cmdHasModelPlaceholder: boolean,
): string {
  let effortArg = '';
  if (
    (runner === 'grok' || runner === 'antigravity') &&
    !cmdHasEffortPlaceholder &&
    resolvedEffort
  ) {
    assertSafeRunnerArgumentValue('effort', resolvedEffort);
    effortArg = `--effort ${quoteRunnerArgValue(resolvedEffort)}`;
  }
  return [effortArg, cmdHasModelPlaceholder ? '' : modelFlag.trim()].filter(Boolean).join(' ');
}

export function formatExpandedTaskPrompt(
  runner: string,
  launchPrompt: string,
  injectQuotedArgvPrompt: boolean,
): string {
  if (!injectQuotedArgvPrompt) return launchPrompt;
  return runner === 'antigravity'
    ? buildAntigravityArgvPrompt(launchPrompt)
    : shellQuote(launchPrompt);
}

export function buildScriptedRunnerLaunch(options: {
  repo: string;
  projectName: string;
  taskDir: string;
  scripted: ScriptedRunnerConfig;
  command?: ScriptedCommandLaunchConfig;
  supportDir: string;
  farmDir: string;
}): string {
  const scenario = options.scripted.mode === 'scenario';
  const base = [
    ...(scenario
      ? [
          'FARMSLOT_ROOT="$PWD"',
          'FARMSLOT_ENABLE_SCRIPTED_SCENARIOS=1',
          'node',
          '"$PWD/packages/cli/bin/farmslot.mjs"',
        ]
      : []),
    'scripted-runner',
    '--task-dir',
    shellQuote(options.taskDir),
  ];
  if (options.scripted.mode === 'scenario') {
    base.push('--mode', 'scenario', '--scenario', options.scripted.scenario);
    if (options.scripted.promptScenario)
      base.push('--prompt-scenario', options.scripted.promptScenario);
    if (options.scripted.stepDelayMs !== undefined) {
      base.push('--step-delay-ms', String(options.scripted.stepDelayMs));
    }
  } else {
    if (!options.command) {
      throw new Error(`scripted command mode requires a resolved project commandRef`);
    }
    base.push('--mode', 'command', '--project', shellQuote(options.projectName));
    base.push('--command-ref', shellQuote(options.scripted.commandRef));
    const timeoutMs = options.scripted.timeoutMs ?? options.command.timeoutMs;
    if (timeoutMs !== undefined) base.push('--timeout-ms', String(timeoutMs));
  }
  if (!scenario) {
    const script =
      'farm="$1"; support="$2"; shift 2; export FARMSLOT_POOL_DIR="${FARMSLOT_POOL_DIR:-$farm/pool}"; export FARMSLOT_ROOT="$support"; source "$support/scripts/lib/resolve-farmslot-cli.sh" && exec "$FARMSLOT_CLI" "$@"';
    return `cd ${shellQuote(options.repo)} && bash -c ${shellQuote(script)} farmslot-scripted ${shellExpressionForRemotePath(options.farmDir)} ${shellExpressionForRemotePath(options.supportDir)} ${base.join(' ')}`;
  }
  return `cd ${shellQuote(options.repo)} && ${base.join(' ')}`;
}

export function buildOpenCodeUntrustedRefinementCommand(
  binary: string,
  modelFlag: string,
  promptArg: string,
  options: {
    repo: string;
    promptPath: string;
    safetyTier?: SafetyTier;
    modelQuestions?: 'off';
    reviewReadOnlyRoots?: string[];
  },
): string {
  const environment = opencodeEnvironment({
    cwd: options.repo,
    executable: binary,
    safetyTier: options.safetyTier,
    modelQuestions: options.modelQuestions,
    filesystemPolicy: {
      readOnlyRoots: [options.repo, ...(options.reviewReadOnlyRoots ?? [])],
      writableRoots: [path.posix.dirname(options.promptPath)],
    },
  });
  const prefix = Object.entries(environment)
    .map(([key, value]) => `${key}=${shellQuote(value)}`)
    .join(' ');
  return `${prefix} ${shellQuote(binary)}${modelFlag} --prompt ${promptArg}`;
}
