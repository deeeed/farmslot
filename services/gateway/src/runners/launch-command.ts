import path from 'node:path';

import {
  effectiveModelQuestions,
  modelQuestionsOffByRunner,
  type ModelQuestionsSwitch,
} from '@farmslot/agent-runtime/native/model-questions';
import { opencodeEnvironment } from '@farmslot/agent-runtime/native/opencode';
import {
  codexWorkspaceTrustConfig,
  nativeRunnerDefinitions,
} from '@farmslot/agent-runtime/native/registry';
import {
  DEFAULT_CODEX_EFFORT,
  DEFAULT_CURSOR_MODEL,
  DEFAULT_GROK_EFFORT,
  DEFAULT_GROK_MODEL,
  DEFAULT_PI_MODEL,
  DEFAULT_PI_THINKING,
  isPiFarmslotHarnessProfileId,
  isPiThinkingLevel,
  normalizeHarnessProfileId,
  resolveCodexReasoningEffort,
  type Run,
  type SafetyTier,
  type ScriptedRunnerConfig,
} from '@farmslot/protocol';
import { literalReplacement } from '@farmslot/protocol/scripts/literal-replacement.mjs';
import { currentProjectSources, sourceWorkerEnvironment } from '@farmslot/slot-config';

import { runnerRuntimeDir } from '../../../../scripts/lib/runner-runtime.cjs';
import type { loadSlotVars, ProjectVars, RawPoolJson, RawProjectJson } from '../core/config.js';
import {
  expandDispatchCmd,
  expandTemplate,
  quoteRunnerArgValue,
  resolveEffectiveDomain,
} from '../core/hooks.js';
import { applyProjectCommandEnv, withMachineEnv } from '../core/project-env.js';
import { shellExpressionForRemotePath } from '../core/remote-paths.js';
import { shellQuote } from '../core/tmux.js';
import {
  blindEnvironmentNames,
  type BlindTrialWorkerBoundary,
  withBlindTrialBoundary,
} from '../evals/blind-git.js';

import { nodeModelCatalogs } from './model-catalog.js';
import {
  assertRunnerTransport,
  assertSafeRunnerArgumentValue,
  getRunnerDefinition,
  normalizeRunner,
  runnerDefaultSafetyTier,
  runnerFlagsForTier,
  runnerNeedsPostLaunchPrompt,
  runnerSupportsInitialPromptArg,
  runnerSupportsInteractivePrompt,
  runnerSupportsSessionContinuation,
  WORKER_ENV_PREFIX,
} from './registry.js';
import {
  buildClaudeObservabilityFallbackCommand,
  buildRunnerObservabilityInstallCommand,
  claudeObservabilitySettingsPath,
  gatewayRunnerObservabilityInstallCommand,
  piObservabilityVerificationCommand,
  withRequiredRunnerInstall,
  withRunnerObservabilityInstall,
} from './runner-observability.js';
import { resumableSessionContentProbeCommand } from './session-process.js';

const CODEX_PLUGIN_HOOK_ARGS =
  ' "$FARMSLOT_CODEX_PLUGIN_HOOK_ARG_1" "$FARMSLOT_CODEX_PLUGIN_HOOK_ARG_2"';

/**
 * Resolve reasoning effort for runners that support it.
 * - empty/omitted → runner default (Codex: high, Grok: xhigh)
 * - `auto` → leave unset so the CLI/config default applies
 * - any other non-empty value → pass through
 */
/**
 * Single construction point for `--model`. Asserting here covers every launch
 * path (fresh, retained reload, interactive refinement) instead of trusting
 * each call site to validate first.
 */
function runnerModelFlag(model?: string | null): string {
  if (!model || model === 'unknown') return '';
  assertSafeRunnerArgumentValue('model', model);
  return ` --model ${quoteRunnerArgValue(model)}`;
}

function assertedModel(model: string): string {
  assertSafeRunnerArgumentValue('model', model);
  return model;
}

/**
 * The model's question tool for a run's runner processes: an autonomous run has no operator to
 * answer it. A live process keeps the setting it was launched with, so another run may reuse it
 * in place only when this value is the same for both runs.
 */
export function modelQuestionsForRun(run: Pick<Run, 'mode'> | null | undefined): 'off' | undefined {
  return run?.mode === 'autonomous' ? 'off' : undefined;
}

/** Recorded process setting, distinct from the optional CLI switch. */
export function effectiveModelQuestionsForRun(
  run: Pick<Run, 'mode'> | null | undefined,
): 'on' | 'off' {
  return effectiveModelQuestions(modelQuestionsForRun(run));
}

const modelQuestionSwitches: Readonly<Partial<Record<string, ModelQuestionsSwitch>>> =
  modelQuestionsOffByRunner;

/** Shell words that remove the model's own question tool, with a leading space, or ''. */
function modelQuestionsArgs(runner: string, modelQuestions?: 'off'): string {
  const args = modelQuestions === 'off' ? modelQuestionSwitches[runner]?.args : undefined;
  return args?.length ? ` ${args.map(shellQuote).join(' ')}` : '';
}

/** The runner's environment that removes the model's own question tool. */
export function modelQuestionsEnvironment(
  runner: string,
  modelQuestions?: 'off',
): Readonly<Record<string, string>> {
  return (modelQuestions === 'off' && modelQuestionSwitches[runner]?.environment) || {};
}

/** Exports each variable ahead of the command. */
function withExportedEnvironment(
  environment: Readonly<Record<string, string>>,
  command: string,
): string {
  return `${Object.entries(environment)
    .map(([key, value]) => `export ${key}=${shellQuote(value)};`)
    .join(' ')} ${command}`;
}

function withModelQuestionsEnvironment(
  command: string,
  runner: string,
  modelQuestions?: 'off',
): string {
  const environment = modelQuestionsEnvironment(runner, modelQuestions);
  return Object.keys(environment).length ? withExportedEnvironment(environment, command) : command;
}

function isExplicitPiEffort(effort?: string | null): boolean {
  const trimmed = effort?.trim();
  return Boolean(trimmed && trimmed.toLowerCase() !== 'auto');
}

function defaultPiThinkingLevel(
  model?: string | null,
  machine?: string,
  transport: 'tmux' | 'native' = 'tmux',
): string {
  if (model && model !== 'unknown') {
    const cliModel = resolvePiModel(model);
    if (nodeModelCatalogs.modelReasoning('pi', cliModel, machine, transport) === false) {
      return 'off';
    }
  }
  return DEFAULT_PI_THINKING;
}

export function resolveRunnerEffort(
  runnerId: string,
  effort?: string | null,
  model?: string | null,
  machine?: string,
  transport: 'tmux' | 'native' = 'tmux',
): string | undefined {
  const runner = normalizeRunner(runnerId);
  const trimmed = effort?.trim();
  if (trimmed?.toLowerCase() === 'auto') return undefined;
  if (trimmed) return trimmed;
  if (runner === 'codex') return DEFAULT_CODEX_EFFORT;
  if (runner === 'grok') return DEFAULT_GROK_EFFORT;
  if (runner === 'pi') return defaultPiThinkingLevel(model, machine, transport);
  return undefined;
}

const RECIPE_SOURCE_ENV_NAMES = [
  'FARMSLOT_RECIPE_SOURCE_TRUST',
  'FARMSLOT_RECIPE_SOURCE_KIND',
  'FARMSLOT_RECIPE_SOURCE_NAME',
  'FARMSLOT_RECIPE_SOURCE_DIGEST',
  'FARMSLOT_RECIPE_APPROVE_PLAN',
] as const;

export function taskRecipeTrustEnvironment(inherited: boolean): {
  unset: string[];
  set: Record<string, string>;
} {
  return inherited
    ? {
        unset: ['FARMSLOT_RECIPE_SOURCE_DIGEST', 'FARMSLOT_RECIPE_APPROVE_PLAN'],
        set: {
          FARMSLOT_RECIPE_SOURCE_TRUST: 'untrusted',
          FARMSLOT_RECIPE_SOURCE_KIND: 'task',
          FARMSLOT_RECIPE_SOURCE_NAME: 'task-inherited',
        },
      }
    : { unset: [...RECIPE_SOURCE_ENV_NAMES], set: {} };
}

/**
 * Mark agent commands spawned for a task containing caller-untrusted recipe
 * input. The source sidecar is written by the gateway, not by recipe content.
 * This preserves provenance across runner launches; it is not an OS sandbox for
 * a worker that already has unrestricted shell access.
 */
export function withTaskRecipeTrustEnvironment(
  command: string,
  repo: string,
  taskDir?: string,
): string {
  const clear = `unset ${taskRecipeTrustEnvironment(false).unset.join(' ')}`;
  if (!taskDir) return `${clear}; ${command}`;
  const taskRoot = path.posix.isAbsolute(taskDir) ? taskDir : path.posix.join(repo, taskDir);
  const sidecar = path.posix.join(taskRoot, 'inputs/inherited/recipe-source.json');
  const inherited = taskRecipeTrustEnvironment(true);
  const mark = [
    `unset ${inherited.unset.join(' ')}`,
    ...Object.entries(inherited.set).map(([name, value]) => `export ${name}=${value}`),
  ].join('; ');
  return `if [ -f ${shellExpressionForRemotePath(sidecar)} ]; then ${mark}; else ${clear}; fi; ${command}`;
}

/**
 * How long post-launch prompt delivery waits for an interactive runner TUI to
 * reach a stable idle composer. Claude launches also run observability install
 * first, so cold starts routinely exceed the legacy 30–60s window.
 */
export const RUNNER_LAUNCH_READY_TIMEOUT_MS = 120_000;

export function buildCursorAgentLaunch(options: {
  binary: string;
  model?: string | null;
  prompt: string;
  repo: string;
  safetyTier?: SafetyTier;
}): string {
  const effectiveModel =
    options.model && options.model !== 'unknown' ? options.model : DEFAULT_CURSOR_MODEL;
  const flagList = runnerFlagsForTier('cursor', options.safetyTier);
  const flagFragment = flagList.length ? ` ${flagList.join(' ')}` : '';
  const prompt = options.prompt.trim() ? ` ${shellQuote(options.prompt)}` : '';
  return `cd ${shellQuote(options.repo)} && ${options.binary}${flagFragment} --model ${quoteRunnerArgValue(assertedModel(effectiveModel))}${prompt}`;
}

export function resolveCursorAgentBinary(preferred?: string | null): string {
  if (preferred && preferred.trim()) return preferred.trim();
  return 'cursor-agent';
}

export function buildGrokLaunch(options: {
  binary: string;
  model?: string | null;
  effort?: string | null;
  prompt: string;
  repo: string;
  safetyTier?: SafetyTier;
}): string {
  const effectiveModel =
    options.model && options.model !== 'unknown' ? options.model : DEFAULT_GROK_MODEL;
  const flagList = runnerFlagsForTier('grok', options.safetyTier);
  const flagFragment = flagList.length ? ` ${flagList.join(' ')}` : '';
  const effortFlag = runnerEffortFlag('grok', options.effort);
  return `cd ${shellQuote(options.repo)} && ${options.binary}${flagFragment}${effortFlag} --model ${quoteRunnerArgValue(assertedModel(effectiveModel))}`;
}

export function resolveGrokBinary(preferred?: string | null): string {
  if (preferred && preferred.trim()) return preferred.trim();
  return 'grok';
}

export function resolvePiBinary(preferred?: string | null): string {
  if (preferred && preferred.trim()) return preferred.trim();
  return 'pi';
}

export function resolvePiModel(model?: string | null): string {
  model = model && model !== 'unknown' ? model : DEFAULT_PI_MODEL;
  if (model.includes('/')) return model;
  if (model.startsWith('grok-')) return `xai/${model}`;
  return model;
}

/**
 * Return the explicit Pi harness profile id to enforce on launch (`pi-stock` or `pi-farmslot-v1`),
 * or `undefined` for an unprofiled default run so ordinary launches keep ambient Pi extension
 * discovery and remain wire-compatible with older native worker nodes.
 */
export function explicitPiHarnessProfileForRun(
  run: Pick<Run, 'requestedHarnessProfile' | 'harnessProfile'> | null | undefined,
  runner: string,
): string | undefined {
  if (!run || normalizeRunner(runner) !== 'pi') return undefined;
  const requested = normalizeHarnessProfileId(run.requestedHarnessProfile);
  if (requested && (!run.harnessProfile || run.harnessProfile.runner === 'pi')) {
    return requested;
  }
  if (run.harnessProfile?.runner === 'pi' && isPiFarmslotHarnessProfileId(run.harnessProfile.id)) {
    return normalizeHarnessProfileId(run.harnessProfile.id);
  }
  return undefined;
}

export function piObservabilityExtensionPath(repo: string, runtimeDir = '.agent'): string {
  return path.posix.join(
    runnerRuntimeDir(repo, runtimeDir),
    '.observability',
    'bin',
    'pi-farmslot-observability.ts',
  );
}

export function piExtensionEntryPath(repo: string, runtimeDir = '.agent'): string {
  return path.posix.join(
    runnerRuntimeDir(repo, runtimeDir),
    '.observability',
    'pi-extension',
    'src',
    'extension.ts',
  );
}

export function buildPiLaunch(options: {
  binary: string;
  model?: string | null;
  repo: string;
  runtimeDir?: string;
  slotId?: string;
  machine?: string;
  safetyTier?: SafetyTier;
  effort?: string | null;
  taskFile?: string | null;
  /** Optional harness profile id (`pi-stock` or `pi-farmslot-v1`). */
  harnessProfileId?: string | null;
  /** Explicit override for the `@farmslot/pi-extension` entry path (defaults to the verified bundle copy). */
  piExtensionPath?: string | null;
}): string {
  const cliModel = resolvePiModel(options.model);
  const runtimeDir = options.runtimeDir ?? '.agent';
  const obsDir = path.posix.join(runnerRuntimeDir(options.repo, runtimeDir), '.observability');
  const extension = piObservabilityExtensionPath(options.repo, runtimeDir);
  const harnessProfileId = normalizeHarnessProfileId(options.harnessProfileId);
  const piExtensionActive = isPiFarmslotHarnessProfileId(harnessProfileId);
  const piExtension = piExtensionActive
    ? options.piExtensionPath?.trim() || piExtensionEntryPath(options.repo, runtimeDir)
    : null;
  const flagList = runnerFlagsForTier('pi', options.safetyTier);
  const flagFragment = flagList.length ? ` ${flagList.join(' ')}` : '';
  const thinkingFlag = piThinkingFlag(options.effort, cliModel, options.machine);
  const thinking = resolvePiThinkingLevel(options.effort, cliModel, options.machine);
  const explicitThinking = isExplicitPiEffort(options.effort);
  const taskFile = options.taskFile?.trim()
    ? path.isAbsolute(options.taskFile)
      ? options.taskFile
      : path.posix.join(options.repo, options.taskFile)
    : '';
  const envPrefix = [
    `FARMSLOT_OBS_DIR=${shellExpressionForRemotePath(obsDir)}`,
    `FARMSLOT_SLOT_ID=${shellQuote(options.slotId ?? '')}`,
    'FARMSLOT_RUNNER=pi',
    ...(harnessProfileId
      ? [`FARMSLOT_HARNESS_PROFILE=${shellQuote(harnessProfileId)}`, "FARMSLOT_PI_SUBAGENT='0'"]
      : []),
    `FARMSLOT_THINKING=${shellQuote(thinking)}`,
    ...(explicitThinking ? [] : ["FARMSLOT_THINKING_EXPLICIT='0'"]),
    `FARMSLOT_MODEL=${shellQuote(cliModel)}`,
    ...(taskFile ? [`FARMSLOT_TASK_FILE=${shellQuote(taskFile)}`] : []),
  ].join(' ');
  // Explicit profiles isolate against ambient ~/.pi/agent/settings.json extensions via --no-extensions
  // while keeping explicit -e extensions active so pi-stock vs pi-farmslot-v1 stay strictly A/B-clean.
  const noExtensionsFlag = harnessProfileId ? ' --no-extensions' : '';
  const piExtensionFlag = piExtension ? ` -e ${shellExpressionForRemotePath(piExtension)}` : '';
  return `${piObservabilityVerificationCommand(obsDir)} && cd ${shellQuote(options.repo)} && ${envPrefix} ${options.binary}${flagFragment}${thinkingFlag} --approve${noExtensionsFlag} -e ${shellExpressionForRemotePath(extension)}${piExtensionFlag} --model ${quoteRunnerArgValue(assertedModel(cliModel))}`;
}

/**
 * Interactive refinement launch argv (roadmap/backlog tmux sessions).
 * Runner-name CLI syntax lives here — not in domain refinement modules.
 * Prompt content is read from `promptPath` at shell runtime via `cat`.
 */
/** Reserve an empty native CLI chat without running a model. */
export function workspaceTerminalSessionCreateArgv(runner: string, repo: string): string[] | null {
  if (getRunnerDefinition(runner).sessionContinuation.terminal?.reservation !== 'create-chat')
    return null;
  return [resolveCursorAgentBinary(), '--trust', '--workspace', repo, 'create-chat'];
}

/**
 * CLI syntax comes only from the runner's continuation declaration.
 *
 * `sessionPath` is the saved conversation file when one was captured. A runner
 * whose resume flag takes a path (pi's `--session <path|id>`) needs it: its
 * saved identity is the file stem, which is neither a path nor an id it can
 * resolve, so handing over the id alone makes it exit with "No session found".
 */
export function runnerSessionContinuationArgs(
  runner: string,
  sessionId: string,
  sessionPath?: string | null,
): string[] {
  const capability = getRunnerDefinition(runner).sessionContinuation.terminal;
  if (!runnerSupportsSessionContinuation(runner, 'tmux') || !capability)
    throw new Error(`Runner '${runner}' cannot continue a terminal session`);
  assertSafeRunnerArgumentValue('sessionId', sessionId);
  if (sessionPath) assertSafeRunnerArgumentValue('sessionPath', sessionPath);
  // Handed its own saved id, pi opens a *new* conversation, which then passes
  // every liveness check. Callers that can refuse do (reopen, recovery); this
  // builder still emits the best command it can, but it says so.
  if (capability.sessionReference === 'path' && !sessionPath)
    console.warn(
      `[launch-command] runner '${runner}' resumes by its saved session file, and this session has no recorded path; the command falls back to its id and may open a new conversation`,
    );
  return capability.args(sessionId, sessionPath ?? undefined);
}

/**
 * Prefix a resume command with a check of its own saved transcript.
 *
 * For a runner that resumes by file, a path whose file is gone or empty is not
 * an error: it opens a new conversation there, which then passes every liveness
 * check and looks like the old session restored. A command that may run much
 * later — pasted by an operator, replayed by a step — has to prove the state is
 * still there at the moment it runs, not when it was built.
 */
export function guardedSessionReloadCommand(
  runner: string,
  command: string,
  options: { sessionPath?: string | null } = {},
): string {
  const { sessionPath } = options;
  if (!sessionPath) return command;
  const capability = getRunnerDefinition(normalizeRunner(runner)).sessionContinuation.terminal;
  if (capability?.sessionReference !== 'path') return command;
  assertSafeRunnerArgumentValue('sessionPath', sessionPath);
  const refusal = shellQuote(
    `Saved ${runner} session ${sessionPath} is missing, unreadable or empty; resuming here would start a new conversation. Restore the transcript first.`,
  );
  return `{ ${resumableSessionContentProbeCommand(sessionPath)}; } || { echo ${refusal} >&2; exit 1; } && ${command}`;
}

function renderSessionContinuationArgs(args: readonly string[]): string {
  // Adapter syntax is fixed; the final session argument is the opaque saved identity.
  return [...args.slice(0, -1), shellQuote(args[args.length - 1]!)].join(' ');
}

const SECRET_ENV_NAME = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i;
// Codex's "core" set plus locale and terminal; none of them carries a secret.
const BASIC_SHELL_ENV = [
  'HOME',
  'LOGNAME',
  'PATH',
  'SHELL',
  'USER',
  'USERNAME',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
];

/**
 * `shell_environment_policy` as an exact allowlist. Codex merges a `-c` table into
 * the node's, so `exclude` and `include_only` are spelled out to replace the node's
 * arrays, and `include_only` also drops any variable the node's own `set` adds.
 * `ZDOTDIR=/var/empty` stops zsh re-exporting secrets from the operator's
 * ~/.zshenv and ~/.zshrc.
 */
export function codexShellEnvironmentPolicy(names: string[]): string {
  // Codex reads include_only entries as globs: only plain identifiers may pass.
  const refused = names.filter(
    (name) => SECRET_ENV_NAME.test(name) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name),
  );
  if (refused.length) {
    console.warn(
      `[launch] names kept out of Codex tool shells (secret-like or not a plain name): ${refused.join(', ')}`,
    );
  }
  const allowed = [
    ...new Set([...BASIC_SHELL_ENV, ...names.filter((name) => !refused.includes(name)), 'ZDOTDIR']),
  ];
  return `shell_environment_policy={inherit="all",exclude=[],include_only=[${allowed.map((name) => JSON.stringify(name)).join(',')}],set={ZDOTDIR="/var/empty"}}`;
}

/** Canonical mapping from runner ID to its machine pool executable field. */
export const MACHINE_RUNNER_PATH_FIELDS = {
  codex: 'codex_path',
  claude: 'claude_path',
  cursor: 'cursor_path',
  grok: 'grok_path',
  pi: 'pi_path',
  opencode: 'opencode_path',
  antigravity: 'antigravity_path',
} as const satisfies Record<string, keyof RawPoolJson>;

/** The machine pool's configured executable for a runner; undefined leaves the runner's own default. */
export function machineRunnerPath(runner: string, machine?: RawPoolJson): string | undefined {
  const trimmed = runner.trim();
  if (!Object.hasOwn(MACHINE_RUNNER_PATH_FIELDS, trimmed)) return undefined;
  const field = MACHINE_RUNNER_PATH_FIELDS[trimmed as keyof typeof MACHINE_RUNNER_PATH_FIELDS];
  const value = machine?.[field];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function interactiveRunnerExecutable(options: {
  runner: string;
  binary?: string;
  machine?: RawPoolJson;
}): string {
  const runnerId = options.runner.trim();
  const binary = options.binary || machineRunnerPath(runnerId, options.machine);
  const resolver: Record<string, (preferred?: string | null) => string> = {
    codex: resolveCodexBinary,
    cursor: resolveCursorAgentBinary,
    grok: resolveGrokBinary,
    pi: resolvePiBinary,
  };
  return resolver[runnerId]?.(binary) ?? (binary || runnerId);
}

export function buildInteractiveRefinementRunnerCommand(options: {
  runner: string;
  model?: string | null;
  promptPath: string;
  repo: string;
  safetyTier?: SafetyTier;
  binary?: string;
  effort?: string;
  trustWorkspace?: boolean;
  workspaceTrust?: 'trusted' | 'untrusted';
  /** Frozen review support, alongside the source and sibling task directory. */
  reviewReadOnlyRoots?: string[];
  /** Codex only: no startup update check, whose modal would block an unattended launch. */
  skipUpdateCheck?: boolean;
  /** Codex only: hooks off, so the operator's own hooks neither run nor ask for review. */
  disableHooks?: boolean;
  /**
   * Codex only: tool shells see exactly these environment names (plus a few
   * non-secret basics), with their values from the launch environment, whatever the
   * node's shell_environment_policy says. Secret-like names are refused.
   */
  shellEnvironmentNames?: string[];
  machine?: RawPoolJson;
  /** Execution node machine name for node-scoped catalog lookups (e.g. Pi reasoning capability). */
  machineName?: string;
  resumeSessionId?: string;
  /** The saved conversation file of that session, for runners that resume by path. */
  resumeSessionPath?: string | null;
  /** Argument switches only; the caller sets modelQuestionsEnvironment in the launch environment. */
  modelQuestions?: 'off';
  /** Optional harness profile id (`pi-stock`, `pi-farmslot-v1`, `pi-farmslot-v1+subagent`). */
  harnessProfileId?: string | null;
}): string | null {
  const runnerId = options.runner.trim();
  if (!runnerId) return null;
  assertRunnerTransport(runnerId, 'tmux');
  const binary = interactiveRunnerExecutable(options);
  const questionsArgs = modelQuestionsArgs(runnerId, options.modelQuestions);
  const modelFlag = options.model?.trim() ? ` --model ${shellQuote(options.model.trim())}` : '';
  const promptArg = `"$(cat ${shellQuote(options.promptPath)})"`;
  const safetyFlags = runnerFlagsForTier(runnerId, options.safetyTier).map(shellQuote).join(' ');
  const resume = options.resumeSessionId
    ? renderSessionContinuationArgs(
        runnerSessionContinuationArgs(runnerId, options.resumeSessionId, options.resumeSessionPath),
      )
    : '';
  const reviewFlags =
    options.workspaceTrust === 'untrusted'
      ? (nativeRunnerDefinitions[runnerId]?.reviewStartupArgs ?? []).map(shellQuote).join(' ')
      : '';
  if (runnerId === 'codex') {
    const codexSafety = safetyFlags || '--sandbox workspace-write --ask-for-approval on-request';
    return [
      shellQuote(binary),
      `--cd ${shellQuote(options.repo)}`,
      codexSafety,
      options.workspaceTrust
        ? `--config ${shellQuote(codexWorkspaceTrustConfig(options.repo, options.workspaceTrust))}`
        : '',
      codexStartupUpdateFlag(options.skipUpdateCheck).trim(),
      options.disableHooks ? `--config ${shellQuote('features.hooks=false')}` : '',
      options.shellEnvironmentNames
        ? `--config ${shellQuote(codexShellEnvironmentPolicy(options.shellEnvironmentNames))}`
        : '',
      questionsArgs.trim(),
      modelFlag.trim(),
      options.effort ? codexReasoningEffortFlag(options.effort, options.model).trim() : '',
      resume,
      promptArg,
    ]
      .filter(Boolean)
      .join(' ');
  }
  if (runnerId === 'cursor') {
    const flags = safetyFlags ? ` ${safetyFlags}` : '';
    return `${shellQuote(binary)}${options.trustWorkspace ? ' --trust' : ''} --workspace ${shellQuote(options.repo)}${flags}${modelFlag}${resume ? ` ${resume}` : ''} ${promptArg}`;
  }
  if (runnerId === 'grok') {
    const isolated = options.workspaceTrust === 'untrusted' ? ' --no-leader' : '';
    const flags = safetyFlags ? ` ${safetyFlags}` : '';
    return `${shellQuote(binary)}${isolated}${flags}${modelFlag}${resume ? ` ${resume}` : ''} ${promptArg}`;
  }
  if (runnerId === 'opencode' && options.workspaceTrust === 'untrusted') {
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
  if (runnerId === 'pi') {
    const executionMachine = options.machineName ?? options.machine?.machine;
    const harnessProfileId = normalizeHarnessProfileId(options.harnessProfileId);
    const piExtensionActive = isPiFarmslotHarnessProfileId(harnessProfileId);
    if (options.workspaceTrust === 'untrusted') {
      const taskDir = path.posix.dirname(options.promptPath);
      const support = path.posix.join(taskDir, 'inputs/runner-observability');
      const cliModel = resolvePiModel(options.model);
      const explicitThinking = isExplicitPiEffort(options.effort);
      const isolateAmbientExtensions =
        Boolean(harnessProfileId) && !reviewFlags.includes('--no-extensions');
      return [
        `${piObservabilityVerificationCommand(support)} &&`,
        `FARMSLOT_OBS_DIR=${shellQuote(getRunnerDefinition(runnerId).reviewObservabilityDir!(taskDir))}`,
        `FARMSLOT_TASK_FILE=${shellQuote(path.posix.join(taskDir, 'TASK.md'))}`,
        `FARMSLOT_RUNNER=${shellQuote('pi')}`,
        ...(harnessProfileId
          ? [`FARMSLOT_HARNESS_PROFILE=${shellQuote(harnessProfileId)}`, "FARMSLOT_PI_SUBAGENT='0'"]
          : []),
        `FARMSLOT_THINKING=${shellQuote(resolvePiThinkingLevel(options.effort, cliModel, executionMachine))}`,
        ...(explicitThinking ? [] : ["FARMSLOT_THINKING_EXPLICIT='0'"]),
        `FARMSLOT_MODEL=${shellQuote(cliModel)}`,
        "FARMSLOT_PI_WORKSPACE_TRUST='untrusted'",
        shellQuote(binary),
        reviewFlags,
        ...(isolateAmbientExtensions ? ['--no-extensions'] : []),
        piThinkingFlag(options.effort, cliModel, executionMachine).trim(),
        `-e ${shellQuote(path.posix.join(support, 'bin/pi-farmslot-observability.ts'))}`,
        ...(piExtensionActive
          ? [`-e ${shellQuote(path.posix.join(support, 'pi-extension/src/extension.ts'))}`]
          : []),
        `--model ${shellQuote(cliModel)}`,
        resume,
        promptArg,
      ]
        .filter(Boolean)
        .join(' ');
    }
    const launch = `${buildPiLaunch({
      binary,
      model: options.model,
      repo: options.repo,
      machine: executionMachine,
      safetyTier: options.safetyTier,
      effort: options.effort,
      harnessProfileId: options.harnessProfileId,
    })}${resume ? ` ${resume}` : ''} ${promptArg}`;
    return withRequiredRunnerInstall(
      launch,
      gatewayRunnerObservabilityInstallCommand('pi', options.repo),
    );
  }
  const flags = safetyFlags ? ` ${safetyFlags}` : '';
  const effortFlag = runnerId === 'claude' ? runnerEffortFlag('claude', options.effort) : '';
  // Claude's list-valued switch goes ahead of the review and safety options, never before the prompt.
  return `${shellQuote(binary || runnerId)}${questionsArgs}${reviewFlags ? ` ${reviewFlags}` : ''}${flags}${modelFlag}${effortFlag}${resume ? ` ${resume}` : ''} ${promptArg}`;
}

/** Runners whose persisted sessions can be resumed via buildRunnerSessionReloadCommand. */
export function runnerSupportsSessionReload(runnerId: string): boolean {
  return runnerSupportsSessionContinuation(runnerId, 'tmux');
}

/**
 * Wrap a gateway-built command so it is safe to paste into an operator's own
 * interactive shell.
 *
 * The reload command embeds the observability installer's `case` pattern
 * `*[!0-9a-f]*`. tmux launch paths run it through a non-interactive
 * `bash -lc`, where that is inert. Pasted into an interactive zsh it is not:
 * ZLE applies history expansion to `!0` and aborts the whole line with
 * `zsh: event not found: 0`, so nothing runs. Single-quoting the entire command
 * stops history expansion in both zsh and bash, and `shellQuote`'s `'\''`
 * escaping keeps the payload's own quotes intact.
 *
 * Applied only at the operator boundary. The tmux paths keep the unwrapped
 * command they already deliver correctly.
 */
export function buildOperatorPasteableCommand(command: string): string {
  return `bash -lc ${shellQuote(command)}`;
}

function codexStartupUpdateFlag(skip?: boolean): string {
  return skip ? ` --config ${shellQuote('check_for_update_on_startup=false')}` : '';
}

interface RunnerSessionReloadOptions {
  /**
   * The saved conversation file, when the gateway captured one. Runners whose
   * resume flag takes a path need it; the others ignore it.
   */
  sessionPath?: string | null;
  repo?: string;
  taskDir?: string;
  effort?: string | null;
  safetyTier?: SafetyTier;
  /** 'off' for an autonomous run: the resumed model has no question tool. */
  modelQuestions?: 'off';
  runtimeDir?: string;
  codexAccountLabel?: string | null;
  codexAuthSource?: string | null;
  initialPrompt?: string;
  /** Capsule of a blind eval trial; the resumed worker keeps the trial boundary. */
  blindTrialBoundary?: BlindTrialWorkerBoundary;
  /** Optional harness profile id (`pi-stock`, `pi-farmslot-v1`, `pi-farmslot-v1+subagent`). */
  harnessProfileId?: string | null;
}

function blindModelEnvironment(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  runner: string,
  model: string | null | undefined,
): readonly string[] | undefined {
  return getRunnerDefinition(runner).blindModelEnvironment?.(model, {
    ...process.env,
    ...vars.machineEnv,
  });
}

/** Every name a blind trial worker of this runner and model may receive. */
export function blindLaunchEnvironment(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  runnerId: string,
  model: string | null | undefined,
): string[] {
  return blindEnvironmentNames(blindModelEnvironment(vars, normalizeRunner(runnerId), model));
}

/** A blind launch inlines only the pool entries its worker may receive. */
function blindMachineVars(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  runner: string,
  model: string | null | undefined,
  boundary: BlindTrialWorkerBoundary | undefined,
): Awaited<ReturnType<typeof loadSlotVars>> {
  if (!boundary) return vars;
  const names = new Set(blindLaunchEnvironment(vars, runner, model));
  return {
    ...vars,
    machineEnv: Object.fromEntries(
      Object.entries(vars.machineEnv ?? {}).filter(([name]) => names.has(name)),
    ),
  };
}

// Claude runs the user's own settings hooks in every worker. iTerm's agent hook
// (`it2 handle-agent-hook`) asks iTerm which session shows the $TMUX pane and
// never returns for a worker pane, stalling each tool call. Without TMUX it exits
// at once. Only TMUX naming tmux's fallback socket is dropped, so a bare `tmux`
// still reaches the same server; any other socket keeps its routing. Like tmux,
// a TMUX_TMPDIR that does not exist falls back to /tmp. TMUX_PANE stays: the observability
// hook keys pane snapshots on it.
export const CLAUDE_WORKER_ENV_UNSET =
  'unset CLAUDECODE && if [ "${TMUX%%,*}" = "$(d="${TMUX_TMPDIR:-/tmp}"; [ -e "$d" ] || d=/tmp; cd -P "$d" 2>/dev/null && pwd)/tmux-$(id -u)/default" ]; then unset TMUX; fi';

export function buildRunnerSessionReloadCommand(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  runnerId: string,
  model: string | null | undefined,
  sessionId: string,
  opts: RunnerSessionReloadOptions = {},
): string {
  const runner = normalizeRunner(runnerId);
  if (!runnerSupportsSessionReload(runner))
    throw new Error(`Runner '${runner}' does not support persisted session reload`);
  assertRunnerTransport(runner, 'tmux');
  const repo = opts.repo ?? vars.remoteRepo;
  const tier = opts.safetyTier ?? runnerDefaultSafetyTier(runner);
  const resumeArgs = runnerSessionContinuationArgs(runner, sessionId, opts.sessionPath);
  const resume = renderSessionContinuationArgs(resumeArgs);
  const initialPrompt = opts.initialPrompt?.trim()
    ? ` ${shellQuote(opts.initialPrompt.trim())}`
    : '';
  const blind = (command: string): string =>
    opts.blindTrialBoundary
      ? withBlindTrialBoundary(
          command,
          opts.blindTrialBoundary,
          blindModelEnvironment(vars, runner, model),
        )
      : command;
  const machineVars = blindMachineVars(vars, runner, model, opts.blindTrialBoundary);

  if (runner === 'claude') {
    const installCommand = buildRunnerObservabilityInstallCommand(
      vars,
      runner,
      repo,
      opts.runtimeDir,
    );
    const modelFlag = runnerModelFlag(model);
    const effortFlag = runnerEffortFlag('claude', opts.effort);
    const flagList = runnerFlagsForTier(runner, tier);
    const flags = flagList.length ? ` ${flagList.join(' ')}` : '';
    const claudePath = resolveClaudeBinary(vars.claudePath);
    const settingsFlag = ` --settings ${shellExpressionForRemotePath(
      claudeObservabilitySettingsPath(repo, opts.runtimeDir ?? '.agent'),
    )}`;
    const settingsFallback = buildClaudeObservabilityFallbackCommand(
      claudeObservabilitySettingsPath(repo, opts.runtimeDir ?? '.agent'),
    );
    return withMachineEnv(
      withTaskRecipeTrustEnvironment(
        blind(
          withRunnerObservabilityInstall(
            `cd ${shellExpressionForRemotePath(repo)} && ${CLAUDE_WORKER_ENV_UNSET} && ${claudePath}${flags}${modelFlag}${effortFlag}${modelQuestionsArgs(runner, opts.modelQuestions)}${settingsFlag} ${resume}${initialPrompt}`,
            installCommand,
            settingsFallback,
          ),
        ),
        repo,
        opts.taskDir,
      ),
      machineVars,
    );
  }

  if (runner === 'codex') {
    const installCommand = buildRunnerObservabilityInstallCommand(
      vars,
      runner,
      repo,
      opts.runtimeDir,
      {
        accountLabel: opts.codexAccountLabel,
        authSource: opts.codexAuthSource,
      },
    );
    const modelFlag = runnerModelFlag(model);
    const effortFlag = codexReasoningEffortFlag(opts.effort, model);
    const workerConfigFlags = `${codexWorkerConfigFlags()}${modelQuestionsArgs(runner, opts.modelQuestions)}`;
    const flagList = runnerFlagsForTier(runner, tier);
    const flags = flagList.length ? ` ${flagList.join(' ')}` : '';
    const codexHomeSetup = buildCodexHomeSetup(repo, opts.runtimeDir ?? '.agent', {
      resumeSessionId: sessionId,
    });
    return withMachineEnv(
      withTaskRecipeTrustEnvironment(
        blind(
          withRunnerObservabilityInstall(
            `unset CLAUDECODE && cd ${shellQuote(repo)} && ${codexHomeSetup} && ${resolveCodexBinary(
              vars.codexPath,
            )}${CODEX_PLUGIN_HOOK_ARGS} ${resumeArgs[0]}${flags}${effortFlag}${workerConfigFlags}${modelFlag} ${renderSessionContinuationArgs(resumeArgs.slice(1))}${initialPrompt}`,
            installCommand,
          ),
        ),
        repo,
        opts.taskDir,
      ),
      machineVars,
    );
  }

  if (runner === 'grok') {
    const installCommand = buildRunnerObservabilityInstallCommand(
      vars,
      runner,
      repo,
      opts.runtimeDir,
    );
    const modelFlag = runnerModelFlag(model);
    const effortFlag = runnerEffortFlag('grok', opts.effort);
    const flagList = runnerFlagsForTier(runner, tier);
    const flags = flagList.length ? ` ${flagList.join(' ')}` : '';
    return withMachineEnv(
      withTaskRecipeTrustEnvironment(
        blind(
          withModelQuestionsEnvironment(
            withRequiredRunnerInstall(
              `cd ${shellQuote(repo)} && ${resolveGrokBinary(
                vars.grokPath,
              )}${flags}${effortFlag}${modelFlag} ${resume}${initialPrompt}`,
              installCommand,
            ),
            runner,
            opts.modelQuestions,
          ),
        ),
        repo,
        opts.taskDir,
      ),
      machineVars,
    );
  }

  if (runner === 'pi' || runner === 'cursor') {
    const command =
      runner === 'pi'
        ? `${buildPiLaunch({
            binary: resolvePiBinary(vars.piPath),
            model,
            repo,
            runtimeDir: opts.runtimeDir,
            slotId: vars.slotId,
            machine: vars.machine,
            safetyTier: tier,
            effort: opts.effort,
            taskFile: opts.taskDir ? path.posix.join(opts.taskDir, 'TASK.md') : undefined,
            harnessProfileId: opts.harnessProfileId,
          })} ${resume}${initialPrompt}`
        : `cd ${shellQuote(repo)} && ${shellQuote(resolveCursorAgentBinary(vars.cursorPath))} --trust --workspace ${shellQuote(repo)} ${runnerFlagsForTier(runner, tier).map(shellQuote).join(' ')}${runnerModelFlag(model)} ${resume}${initialPrompt}`;
    return withMachineEnv(
      withTaskRecipeTrustEnvironment(
        blind(
          withModelQuestionsEnvironment(
            withRequiredRunnerInstall(
              command,
              buildRunnerObservabilityInstallCommand(vars, runner, repo, opts.runtimeDir),
            ),
            runner,
            opts.modelQuestions,
          ),
        ),
        repo,
        opts.taskDir,
      ),
      machineVars,
    );
  }
  throw new Error(`Runner '${runner}' does not support persisted session reload`);
}

export function assertRunnerLaunchPrerequisites(
  _vars: Awaited<ReturnType<typeof loadSlotVars>>,
  _runnerId?: string | null,
): void {
  // No runner-specific prerequisites today. Per-runner binary resolution
  // (resolveCodexBinary / resolveCursorAgentBinary / etc.) falls back to the
  // bare CLI name when the pool omits an explicit `*_path`, matching SSH
  // PATH lookup. Machines whose binary lives outside PATH (or under a
  // non-standard install location) must still
  // configure `<runner>_path` in their pool JSON; the failure surfaces at
  // launch time as a missing-binary error rather than here.
}

export function buildCodexHomeSetup(
  repo: string,
  runtimeDir = '.agent',
  options: { resumeSessionId?: string } = {},
): string {
  const codexHome = path.posix.join(runnerRuntimeDir(repo, runtimeDir), 'codex-home');
  // Codex refuses to start when CODEX_HOME points at a non-existent dir ("Error
  // finding codex home"), which leaves dispatch with an empty pane and a false
  // ready-timeout. The observability install (bootstrapCodexHome) provisions this
  // isolated home (auth + isolated config.toml with hook-trust + hooks.json) so the
  // host's ~/.codex config is never written. Use it ONLY when that install actually
  // provisioned it: auth.json linked, or the install's provider-auth marker when the
  // routed provider needs no OpenAI auth (codex-lb has no auth.json to link).
  // Otherwise fall back to the global ~/.codex with no farmslot observability, so a
  // codex worker launches regardless. We never create or write the home here — that
  // keeps the global config clean and avoids a half-built home that codex would reject.
  const provisioned = `{ [ -e ${shellExpressionForRemotePath(`${codexHome}/auth.json`)} ] || [ -e ${shellExpressionForRemotePath(`${codexHome}/.farmslot-provider-auth`)} ]; }`;
  // Codex resumes only from $CODEX_HOME/sessions. A session started on the global
  // home (before its node's codex-home was usable) keeps resuming there.
  const rollout = options.resumeSessionId ? shellQuote(`*${options.resumeSessionId}*.jsonl`) : null;
  const resumable = rollout
    ? ` && { find ${shellExpressionForRemotePath(`${codexHome}/sessions`)} -name ${rollout} 2>/dev/null | grep -q . || ! find "$HOME/.codex/sessions" -name ${rollout} 2>/dev/null | grep -q .; }`
    : '';
  return (
    `if ${provisioned}${resumable}; then export CODEX_HOME=${shellExpressionForRemotePath(codexHome)}; export FARMSLOT_CODEX_PLUGIN_HOOK_ARG_1='--config'; export FARMSLOT_CODEX_PLUGIN_HOOK_ARG_2='features.hooks=true'; ` +
    `else unset CODEX_HOME; export FARMSLOT_CODEX_PLUGIN_HOOK_ARG_1='--disable'; export FARMSLOT_CODEX_PLUGIN_HOOK_ARG_2='plugin_hooks'; echo "[farmslot] codex-home not selected; using global ~/.codex without observability" >&2; fi`
  );
}

export function buildCodexExecLaunch(options: {
  binary: string;
  model?: string | null;
  effort?: string | null;
  prompt?: string;
  repo: string;
  runtimeDir?: string;
  /** Safety tier (ADR-023). Omit to let `runnerFlagsForTier` apply the codex default (`sandboxed`). */
  safetyTier?: SafetyTier;
  modelQuestions?: 'off';
}): string {
  const modelFlag = runnerModelFlag(options.model);
  const effortFlag = codexReasoningEffortFlag(options.effort, options.model);
  const workerConfigFlags = `${codexWorkerConfigFlags()}${modelQuestionsArgs('codex', options.modelQuestions)}`;
  const flagList = runnerFlagsForTier('codex', options.safetyTier);
  const flagFragment = flagList.length ? ` ${flagList.join(' ')}` : '';
  const prompt = options.prompt?.trim() ? ` ${shellQuote(options.prompt)}` : '';
  const codexHomeSetup = buildCodexHomeSetup(options.repo, options.runtimeDir ?? '.agent');
  return `unset CLAUDECODE && cd ${shellQuote(options.repo)} && ${codexHomeSetup} && ${options.binary}${CODEX_PLUGIN_HOOK_ARGS}${flagFragment}${effortFlag}${workerConfigFlags}${modelFlag}${prompt}`;
}

function runnerEffortFlag(runner: string, effort?: string | null): string {
  const effective = resolveRunnerEffort(runner, effort);
  if (!effective) return '';
  assertSafeRunnerArgumentValue('effort', effective);
  return ` --effort ${quoteRunnerArgValue(effective)}`;
}

function codexReasoningEffortFlag(effort?: string | null, model?: string | null): string {
  const effective = resolveCodexReasoningEffort(effort, model);
  if (!effective) return '';
  return ` --config ${shellQuote(`model_reasoning_effort="${effective}"`)}`;
}

function resolvePiThinkingLevel(
  effort?: string | null,
  model?: string | null,
  machine?: string,
): string {
  const trimmed = effort?.trim();
  if (trimmed && trimmed.toLowerCase() !== 'auto') return trimmed.toLowerCase();
  return defaultPiThinkingLevel(model, machine);
}

function piThinkingFlag(effort?: string | null, model?: string | null, machine?: string): string {
  const normalized = resolvePiThinkingLevel(effort, model, machine);
  if (!isPiThinkingLevel(normalized)) {
    throw new Error(`Invalid PI thinking level: ${effort}`);
  }
  assertSafeRunnerArgumentValue('effort', normalized);
  return ` --thinking ${quoteRunnerArgValue(normalized)}`;
}

function codexWorkerConfigFlags(): string {
  // Do not inject `mcp_servers.<name>.enabled=false` for arbitrary server
  // names. Newer Codex versions reject partial MCP tables when the server is
  // not already defined in the node's config, which breaks portable dispatch.
  // Workers never self-update at launch; Codex versions are a deliberate rollout.
  return codexStartupUpdateFlag(true);
}

export function resolveCodexBinary(preferred?: string | null): string {
  if (preferred && preferred.trim()) return preferred.trim();
  return 'codex';
}

export function resolveClaudeBinary(preferred?: string | null): string {
  if (preferred && preferred.trim()) return preferred.trim();
  return 'claude';
}

/**
 * agent-browser names its daemon after the session: a slot session lets terminal cleanup tell
 * this slot's daemon from the 'default' one workers on other slots share. Every tmux worker
 * shell (dispatch, parked reload, retained reactivation and runtime recovery) starts with it.
 */
export function agentBrowserSessionExport(slotId: string): string {
  return `export AGENT_BROWSER_SESSION=${shellQuote(slotId)}`;
}

/**
 * The env every worker shell starts with: project `command_env` (with the
 * run's or slot's domain overlay) around WORKER_ENV_PREFIX. Dispatch wraps its
 * runner launch here and `slot check` its runner probes, so a probe resolves
 * node and the runner exactly as the launch does.
 */
export function wrapWorkerShellCommand(
  command: string,
  context: {
    projectJson: RawProjectJson;
    vars: Awaited<ReturnType<typeof loadSlotVars>>;
    projectVars?: ProjectVars;
    runDomain?: string | null;
    /** A bound run's pinned recipe libraries (pinnedTaskLibraries). */
    taskLibraries?: ReadonlyMap<string, string>;
  },
): string {
  const domain = resolveEffectiveDomain(context.runDomain, context.vars.domain);
  return applyProjectCommandEnv(
    context.projectJson,
    `${WORKER_ENV_PREFIX} && ${agentBrowserSessionExport(context.vars.slotId)} && ${command}`,
    {
      ...(domain ? { domain } : {}),
      ...(context.taskLibraries ? { taskLibraries: context.taskLibraries } : {}),
      expandDomainValue: (value) =>
        expandTemplate(value, context.vars, context.projectVars, { domain: domain ?? '' }),
    },
  );
}

/**
 * Argv-prompt runners (Cursor) put the task on the launch line via `{task_prompt}`.
 * Pool templates that only expand `{runner_path} {safety_flags}` drop it, so
 * review respawns an idle TUI. Insert the placeholder next to the runner
 * invocation — not after a trailing `printf` / `;` command.
 */
export function withArgvTaskPromptPlaceholder(dispatchCmd: string): string {
  if (dispatchCmd.includes('{task_prompt}')) return dispatchCmd;
  if (dispatchCmd.includes('{safety_flags}')) {
    return dispatchCmd.replace('{safety_flags}', '{safety_flags} {task_prompt}');
  }
  const runnerPlaceholder = dispatchCmd.match(/\{(?:runner_path|cursor_path|runner)\}/);
  if (runnerPlaceholder?.[0]) {
    return dispatchCmd.replace(runnerPlaceholder[0], `${runnerPlaceholder[0]} {task_prompt}`);
  }
  return `${dispatchCmd} {task_prompt}`;
}

/**
 * Detect whether the pool's dispatch_cmd is runner-aware — i.e. it already
 * references the runner binary via {runner_path}, {runner}, or a
 * runner-specific placeholder such as {codex_path}/{opencode_path}/{cursor_path}/{grok_path}.
 *
 * Consumers never branch on this directly — it's absorbed into
 * {@link buildLaunchCommand} so every call site gets identical semantics.
 */
function dispatchCmdIsRunnerAware(dispatchCmd: string | undefined | null, runner: string): boolean {
  if (!dispatchCmd) return false;
  if (dispatchCmd.includes('{runner_path}') || dispatchCmd.includes('{runner}')) {
    return true;
  }
  if (runner === 'codex' && dispatchCmd.includes('{codex_path}')) return true;
  if (runner === 'opencode' && dispatchCmd.includes('{opencode_path}')) return true;
  if (runner === 'cursor' && dispatchCmd.includes('{cursor_path}')) return true;
  if (runner === 'grok' && dispatchCmd.includes('{grok_path}')) return true;
  if (runner === 'pi' && dispatchCmd.includes('{pi_path}')) return true;
  return false;
}

export interface ScriptedCommandLaunchConfig {
  command: string;
  timeoutMs?: number;
  cwd?: string;
}

function buildScriptedRunnerLaunch(options: {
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

export interface BuildLaunchOptions {
  /** Opt-in first instruction; ordinary dispatch keeps its current delivery policy. */
  initialPromptOnLaunch?: boolean;
  /** Override the repo used for inline `cd` (defaults to `vars.remoteRepo`). */
  repo?: string;
  /** Relative path to the TASK.md passed to dispatch_cmd expansion. */
  taskFile?: string;
  /** Reasoning effort passed through to dispatch_cmd expansion. */
  effort?: string;
  /** Relative worker task directory consumed by exec-mode runners such as `scripted`. */
  taskDir?: string;
  /** Required when runner is scripted. */
  scripted?: ScriptedRunnerConfig;
  /** Resolved project-owned command for scripted.command mode. */
  scriptedCommand?: ScriptedCommandLaunchConfig;
  /** Verified installer/project support selected by ensureNodeSupportBundle. */
  supportDir?: string;
  /**
   * When true, the Claude runner routes through `expandDispatchCmd` and
   * requires a pool `dispatch_cmd` (production dispatch flow).
   * When false (default), the Claude runner is launched inline via its
   * configured binary + tier-driven flags — used by relaunch paths
   * (review, CI follow-up) that always bypass the dispatch template.
   */
  claudeUsesDispatchCmd?: boolean;
  /**
   * Runner execution safety tier (ADR-023). Overrides the runner's fallback.
   * When omitted, `runnerDefaultSafetyTier(runnerId)` is consulted.
   */
  safetyTier?: SafetyTier;
  /** Project runtime directory that owns observability files (defaults to .agent). */
  runtimeDir?: string;
  /**
   * Provider account label resolved for this launch. Installer expands the
   * credential path on the execution host (multi-node safe). Does not change
   * buildCodexHomeSetup output.
   */
  codexAccountLabel?: string | null;
  /**
   * Optional explicit auth.json path override (tests). Prefer codexAccountLabel.
   */
  codexAuthSource?: string | null;
  /** Capsule of a blind eval trial; its worker starts without GitHub credentials. */
  blindTrialBoundary?: BlindTrialWorkerBoundary;
  /** 'off' for an autonomous run: the model has no question tool (modelQuestionsOffByRunner). */
  modelQuestions?: 'off';
  /** Optional harness profile id (`pi-stock`, `pi-farmslot-v1`, `pi-farmslot-v1+subagent`). */
  harnessProfileId?: string | null;
  /** Explicit override for the `@farmslot/pi-extension` entry path. */
  piExtensionPath?: string | null;
}

/**
 * Construct the shell command used to launch a runner inside a tmux pane.
 *
 * Single source of truth across dispatch, review, and CI-watch relaunch
 * sites. Callers pass the runner id + prompt; the function absorbs
 * `expandDispatchCmd` routing, runner-aware-dispatch detection, and
 * per-runner inline flag selection via the capability registry.
 */
export function buildLaunchCommand(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  runnerId: string,
  model: string | null | undefined,
  prompt: string,
  opts: BuildLaunchOptions = {},
): string {
  const runner = normalizeRunner(runnerId);
  assertRunnerTransport(runner, 'tmux');
  const repo = opts.repo ?? vars.remoteRepo;
  const hasDispatchCmd = Boolean(vars.dispatchCmd);
  const cmdIsRunnerAware = dispatchCmdIsRunnerAware(vars.dispatchCmd, runner);
  const cmdHasModelPlaceholder = hasDispatchCmd && vars.dispatchCmd.includes('{model}');
  const modelFlag = runnerModelFlag(model);
  const tier = opts.safetyTier ?? runnerDefaultSafetyTier(runner);
  if (opts.initialPromptOnLaunch && !runnerSupportsInitialPromptArg(runner))
    throw new Error('Runner does not support an initial prompt argument');
  const launchPrompt =
    opts.initialPromptOnLaunch || !runnerNeedsPostLaunchPrompt(runner) ? prompt : '';

  const withSourceInputs = (command: string): string => {
    const sources = currentProjectSources();
    return sources ? withExportedEnvironment(sourceWorkerEnvironment(sources), command) : command;
  };
  const withRecipeTrust = (launch: string): string => {
    // Grok's and OpenCode's switches are environment, on whichever path launches them.
    const command = withModelQuestionsEnvironment(launch, runner, opts.modelQuestions);
    return withMachineEnv(
      withTaskRecipeTrustEnvironment(
        // Innermost, so neither pool nor project environment restores a credential.
        withSourceInputs(
          opts.blindTrialBoundary
            ? withBlindTrialBoundary(
                command,
                opts.blindTrialBoundary,
                blindModelEnvironment(vars, runner, model),
              )
            : command,
        ),
        repo,
        opts.taskDir ?? (opts.taskFile ? path.posix.dirname(opts.taskFile) : undefined),
      ),
      blindMachineVars(vars, runner, model, opts.blindTrialBoundary),
    );
  };
  const questionsArgs = modelQuestionsArgs(runner, opts.modelQuestions);

  // none runner: no launch command (silent sentinel; callers decide what to do).
  if (runner === 'none') return '';

  // Scripted scenarios use their checkout; project commands use verified node support.
  if (runner === 'scripted') {
    if (!opts.taskDir) {
      throw new Error(`Runner 'scripted' requires opts.taskDir to locate the task directory`);
    }
    if (!opts.scripted) {
      throw new Error(`Runner 'scripted' requires opts.scripted`);
    }
    return withRecipeTrust(
      buildScriptedRunnerLaunch({
        repo,
        projectName: vars.projectName,
        taskDir: opts.taskDir,
        scripted: opts.scripted,
        command: opts.scriptedCommand,
        supportDir: opts.supportDir ?? expandTemplate('{{farmslot_dir}}', vars),
        farmDir: expandTemplate('{{farmslot_dir}}', vars),
      }),
    );
  }

  const safetyFlagsString = runnerFlagsForTier(runner, tier).join(' ');
  // Resolve defaults before template expansion so `{effort}` placeholders get
  // the runner default when the operator left effort unset.
  const resolvedEffort = resolveRunnerEffort(runner, opts.effort, model, vars.machine);
  // Assert once, before any expansion, for every runner path. A dispatch_cmd
  // carrying `{model}` or `{effort}` is filled in by expandDispatchCmd and never
  // reaches the per-flag helpers that validate, so `--effort --help` would
  // otherwise be emitted verbatim.
  assertSafeRunnerArgumentValue('model', model);
  assertSafeRunnerArgumentValue('effort', resolvedEffort);
  const injectQuotedArgvPrompt =
    hasDispatchCmd &&
    Boolean(launchPrompt.trim()) &&
    !runnerNeedsPostLaunchPrompt(runner) &&
    runnerSupportsInteractivePrompt(runner) &&
    !vars.dispatchCmd.includes('{task_prompt}');
  const dispatchCmdForExpand = injectQuotedArgvPrompt
    ? withArgvTaskPromptPlaceholder(vars.dispatchCmd)
    : vars.dispatchCmd;
  // A runner-aware dispatch_cmd is free to omit `{model}` (and `{effort}`), but
  // the operator's selection must still reach the CLI or the runner silently
  // starts on its own default. `runnerArgs` is appended right after the runner
  // binary during `{runner_path}` expansion, which is where every runner expects
  // its flags. Placeholders present in the template win, so nothing duplicates.
  const cmdHasEffortPlaceholder = hasDispatchCmd && vars.dispatchCmd.includes('{effort}');
  const dispatchRunnerArgs = [
    // Grok only: codex injects its own reasoning-effort config flag after
    // expansion, and cursor has no effort flag at all.
    runner === 'grok' && !cmdHasEffortPlaceholder
      ? runnerEffortFlag('grok', resolvedEffort).trim()
      : '',
    cmdHasModelPlaceholder ? '' : modelFlag.trim(),
  ]
    .filter(Boolean)
    .join(' ');
  const expanded = hasDispatchCmd
    ? expandDispatchCmd(
        { ...vars, dispatchCmd: dispatchCmdForExpand },
        {
          runner,
          model: model ?? undefined,
          taskFile: opts.taskFile,
          taskPrompt: injectQuotedArgvPrompt ? shellQuote(launchPrompt) : launchPrompt,
          effort: resolvedEffort,
          safetyFlags: safetyFlagsString,
          ...(runner === 'claude' ? {} : { runnerArgs: dispatchRunnerArgs }),
        },
      )
    : '';

  // Claude: either route through dispatch_cmd (production dispatch) or launch
  // inline via its configured binary + inline flags (relaunch paths).
  if (runner === 'claude') {
    const effortFlag = runnerEffortFlag('claude', resolvedEffort);
    const installCommand = buildRunnerObservabilityInstallCommand(
      vars,
      runner,
      repo,
      opts.runtimeDir,
      { supportDir: opts.supportDir },
    );
    const settingsFlag = ` --settings ${shellExpressionForRemotePath(
      claudeObservabilitySettingsPath(repo, opts.runtimeDir ?? '.agent'),
    )}`;
    const settingsFallback = buildClaudeObservabilityFallbackCommand(
      claudeObservabilitySettingsPath(repo, opts.runtimeDir ?? '.agent'),
    );
    if (opts.claudeUsesDispatchCmd) {
      if (!hasDispatchCmd) {
        throw new Error(`No dispatch_cmd in pool config for ${vars.machine}`);
      }
      if (
        !vars.dispatchCmd.includes('{runner_path}') &&
        !vars.dispatchCmd.includes('{claude_path}')
      ) {
        throw new Error(
          `Claude dispatch_cmd on ${vars.machine} must include {runner_path} or {claude_path} so runtime arguments target the runner executable`,
        );
      }
      const runnerArgs = [
        cmdHasModelPlaceholder ? '' : modelFlag.trim(),
        cmdHasEffortPlaceholder ? '' : effortFlag.trim(),
        questionsArgs.trim(),
        settingsFlag.trim(),
      ]
        .filter(Boolean)
        .join(' ');
      const claudeDispatchCommand = expandDispatchCmd(vars, {
        runner,
        model: model ?? undefined,
        taskFile: opts.taskFile,
        taskPrompt: launchPrompt,
        effort: resolvedEffort,
        safetyFlags: safetyFlagsString,
        runnerArgs,
      });
      return withRecipeTrust(
        withRunnerObservabilityInstall(
          `${CLAUDE_WORKER_ENV_UNSET} && ${claudeDispatchCommand}`,
          installCommand,
          settingsFallback,
        ),
      );
    }
    const claudePath = resolveClaudeBinary(vars.claudePath);
    const flagList = runnerFlagsForTier(runner, tier);
    const flags = flagList.join(' ');
    return withRecipeTrust(
      withRunnerObservabilityInstall(
        `cd ${shellExpressionForRemotePath(repo)} && ${CLAUDE_WORKER_ENV_UNSET} && ${claudePath}${flags ? ` ${flags}` : ''}${modelFlag}${effortFlag}${questionsArgs}${settingsFlag}${launchPrompt ? ` ${shellQuote(launchPrompt)}` : ''}`,
        installCommand,
        settingsFallback,
      ),
    );
  }

  // Codex: route through dispatch_cmd when it's runner-aware; otherwise fall
  // back to the inline exec-mode launcher (keeps working on pools that only
  // know about Claude-shaped dispatch templates).
  if (runner === 'codex') {
    const installCommand = buildRunnerObservabilityInstallCommand(
      vars,
      runner,
      repo,
      opts.runtimeDir,
      {
        accountLabel: opts.codexAccountLabel,
        authSource: opts.codexAuthSource,
        supportDir: opts.supportDir,
      },
    );
    if (cmdIsRunnerAware) {
      return withRecipeTrust(
        withRunnerObservabilityInstall(
          `unset CLAUDECODE && ${buildCodexHomeSetup(repo, opts.runtimeDir)} && ${injectCodexReasoningEffortFlag(expanded, vars, opts.effort, model, questionsArgs)}`,
          installCommand,
        ),
      );
    }
    // Use the configured codex_path when present; otherwise leave resolution to
    // the worker shell's PATH. Do not infer a Node-sibling binary because asdf
    // toolchains can leave stale Codex installs beside older Node versions.
    return withRecipeTrust(
      withRunnerObservabilityInstall(
        buildCodexExecLaunch({
          binary: resolveCodexBinary(vars.codexPath),
          model,
          effort: opts.effort, // buildCodexExecLaunch applies DEFAULT_CODEX_EFFORT when omitted
          prompt: launchPrompt,
          repo,
          runtimeDir: opts.runtimeDir,
          safetyTier: tier,
          modelQuestions: opts.modelQuestions,
        }),
        installCommand,
      ),
    );
  }

  // Cursor Agent: argv carries the task (`needsPostLaunchPrompt: false`). A
  // runner-aware dispatch_cmd that omits `{task_prompt}` still has to receive
  // the prompt or review respawns an idle composer.
  if (runner === 'cursor') {
    const installCommand = buildRunnerObservabilityInstallCommand(
      vars,
      runner,
      repo,
      opts.runtimeDir,
      { supportDir: opts.supportDir },
    );
    return withRecipeTrust(
      withRequiredRunnerInstall(
        cmdIsRunnerAware
          ? expanded
          : buildCursorAgentLaunch({
              binary: resolveCursorAgentBinary(vars.cursorPath),
              model,
              prompt,
              repo,
              safetyTier: tier,
            }),
        installCommand,
      ),
    );
  }

  // Grok Build CLI: same interactive contract as Cursor. Launch the TUI first
  // and deliver the task prompt after the composer is ready. The install step
  // seeds Grok's directory-trust record so the trust prompt never appears; if
  // it cannot, the launch stops there rather than stalling on the prompt.
  if (runner === 'grok') {
    const installCommand = buildRunnerObservabilityInstallCommand(
      vars,
      runner,
      repo,
      opts.runtimeDir,
      { supportDir: opts.supportDir },
    );
    if (cmdIsRunnerAware) {
      return withRecipeTrust(withRequiredRunnerInstall(expanded, installCommand));
    }
    return withRecipeTrust(
      withRequiredRunnerInstall(
        buildGrokLaunch({
          binary: resolveGrokBinary(vars.grokPath),
          model,
          effort: opts.effort,
          prompt,
          repo,
          safetyTier: tier,
        }),
        installCommand,
      ),
    );
  }

  if (runner === 'pi') {
    const installCommand = buildRunnerObservabilityInstallCommand(
      vars,
      runner,
      repo,
      opts.runtimeDir,
      { supportDir: opts.supportDir },
    );
    return withRecipeTrust(
      withRequiredRunnerInstall(
        buildPiLaunch({
          binary: resolvePiBinary(vars.piPath),
          model,
          repo,
          runtimeDir: opts.runtimeDir,
          slotId: vars.slotId,
          machine: vars.machine,
          safetyTier: tier,
          effort: opts.effort,
          taskFile: opts.taskFile,
          harnessProfileId: opts.harnessProfileId,
          piExtensionPath: opts.piExtensionPath,
        }),
        installCommand,
      ),
    );
  }

  // Any other runner (opencode + future additions): must have a runner-aware
  // dispatch_cmd — there is no inline fallback.
  if (!cmdIsRunnerAware) {
    throw new Error(
      `Runner '${runner}' requires a runner-aware dispatch_cmd on ${vars.machine}. ` +
        `Use {runner_path} or a runner-specific placeholder such as {opencode_path}/{cursor_path}/{grok_path}.`,
    );
  }
  return withRecipeTrust(`unset CLAUDECODE && ${expanded}`);
}

function injectCodexReasoningEffortFlag(
  command: string,
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  effort?: string | null,
  model?: string | null,
  questionsArgs = '',
): string {
  const effortFlag = codexReasoningEffortFlag(effort, model);
  const workerConfigFlags = codexWorkerConfigFlags();
  if (command.includes('mcp_servers.n8n-mcp.enabled=false')) {
    return injectCodexWorkerConfigFlags(command, vars, `${CODEX_PLUGIN_HOOK_ARGS}${questionsArgs}`);
  }
  if (command.includes('model_reasoning_effort')) {
    return injectCodexWorkerConfigFlags(
      command,
      vars,
      `${CODEX_PLUGIN_HOOK_ARGS}${workerConfigFlags}${questionsArgs}`,
    );
  }
  const flags = `${CODEX_PLUGIN_HOOK_ARGS}${effortFlag}${workerConfigFlags}${questionsArgs}`;
  return injectCodexWorkerConfigFlags(command, vars, flags);
}

function injectCodexWorkerConfigFlags(
  command: string,
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  flags: string,
): string {
  const configuredPath = vars.codexPath?.trim();
  if (configuredPath && command.includes(configuredPath)) {
    return command.replace(configuredPath, literalReplacement(`${configuredPath}${flags}`));
  }
  // Inline fallback intentionally targets the bare PATH-resolved `codex`
  // command. Configured absolute paths are handled above, so this regex does
  // not need to match `/path/to/codex`.
  return command.replace(
    /(^|[\s;&|])(codex)(?=$|[\s;&|])/u,
    (_match, prefix: string, executable: string) => `${prefix}${executable}${flags}`,
  );
}
