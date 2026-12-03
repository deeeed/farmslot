import { CLAUDE_ACP_EFFORTS } from '@farmslot/agent-runtime/native/claude-acp';
import { nativeRunnerDefinitions } from '@farmslot/agent-runtime/native/registry';
import { claudeCompactionArgs } from '@farmslot/agent-runtime/scripts/context-compaction.cjs';

import { piProviderEnvironment } from '../../../../scripts/runners/pi-farmslot-providers.mjs';

import {
  codexDebriefRoute,
  type DebriefModelRoute,
  piDebriefRoute,
  projectPiDebriefText,
} from './debrief-context.js';
import { resolvePiBinary, resolvePiModel } from './launch-command.js';
import {
  liveComposerHoldsInstruction,
  liveComposerState,
  runnerPaneContainsInstruction,
  runnerPaneHasQueuedInstruction,
  runnerPaneWithoutPromptSuggestion,
} from './runner-pane-input.js';
export {
  runnerPaneContainsInstruction,
  runnerPaneHasQueuedInstruction,
} from './runner-pane-input.js';
// runners.ts — Runner definitions and helpers (ADR-023 capability model)
// Capability-based registry: RunnerDefinition exposes runner capabilities; launch-command.ts owns shell command construction.

import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { parse as parseLaunchShell } from 'shell-quote';

import {
  BUILT_IN_HARNESS_PROFILES,
  builtInHarnessProfilesForRunner,
  codexReasoningEfforts,
  DEFAULT_CLAUDE_MODEL,
  DEFAULT_CODEX_MODEL,
  DEFAULT_CURSOR_MODEL,
  DEFAULT_GROK_MODEL,
  DEFAULT_PI_MODEL,
  DEFAULT_RUNNER,
  type ExecResult,
  findBuiltInHarnessProfile,
  type HarnessProfile,
  isPiFarmslotHarnessProfileId,
  isPiThinkingLevel,
  isReviewerWindowName,
  type NativeResultSchema,
  normalizeHarnessProfileId,
  normalizeRunner,
  PI_FARMSLOT_V1_HARNESS_PROFILE_ID,
  PI_STOCK_HARNESS_PROFILE_ID,
  RUNNER_ALIASES,
  RUNNER_MOBILE_KEY_PROFILES,
  RUNNER_PICKER_MODELS,
  type RunnerMobileKeyProfile,
  type SafetyTier,
  type ScriptedRunnerConfig,
  type WorkerSignal,
} from '@farmslot/protocol';

import { writeAuditRecord } from '../auto-recovery/audit-writer.js';
import type { loadSlotVars } from '../core/config.js';
import { execOnSlot } from '../core/exec.js';
import { lazyImport } from '../core/lazy-import.js';
import { slotWriteFiles } from '../core/slot-io.js';
import {
  DEVSERVER_LOG_WINDOW_NAME,
  pasteTmuxText,
  resolveTmuxPaneId,
  resolveTmuxSession,
  shellQuote,
  splitTmuxFields,
  tmuxFieldFormat,
  tmuxSendTextCommand,
  tmuxShellSnippet,
} from '../core/tmux.js';
import { isTerminalWorkerSignal, normalizeWorkerSignal } from '../tasks/worker-signals.js';

import { claudeHookObservability } from './claude-observability.js';
import { codexSessionObservability } from './codex-observability.js';
import { ensureWorkerContinuationReady } from './continuation-ready.js';
import { createCursorLogObservability } from './cursor-observability.js';
import { grokLogObservability } from './grok-observability.js';
import {
  nodeModelCatalogs,
  parseAntigravityModelCatalog,
  parseCodexModelCatalog,
  parseCursorModelCatalog,
  parseGrokModelCatalog,
  parseOpenCodeModelList,
  parsePiModelCatalog,
  type RunnerModelCatalogSource,
} from './model-catalog.js';
import {
  buildPendingDegradedAgreementEntry,
  buildRunnerObservabilityAgreementEntry,
  logRunnerObservabilityAgreement,
} from './observability-agreement.js';
import {
  buildObservabilityDegradedIntelligenceAction,
  buildObservabilityDegradedRecovery,
  logObservabilityDegradedRecovery,
} from './observability-degraded.js';
import { runnerActivityIsBusy } from './observability-files.js';
import {
  instructionNeedle,
  normalizeInstructionText,
  runnerPromptDigest,
} from './observability-prompt-digest.js';
import {
  computePromptAcceptedSinceMs,
  isObservabilityReadingAuthoritative,
  RUNNER_HOOK_SAFE_SEND_TIMEOUT_MS,
  RUNNER_PANE_SAFE_SEND_TIMEOUT_MS,
  selectIdleFromObservabilityAndPane,
  selectPendingFromObservabilityAndPane,
} from './observability-send-decision.js';
import { writeRunnerPromptSentinel } from './observability-sentinel.js';
import type {
  ObservabilityReading,
  ObservabilityScope,
  RunnerActivity,
  RunnerBackgroundWorkState,
  RunnerObservability,
  RunnerSessionDeliveryState,
  RunnerTaskProgressInput,
  RunnerTaskProgressReader,
  SlotVars,
} from './observability-types.js';
import {
  lineHasAuthBlockerPhrase,
  paneOpenQuestion,
  readPaneStateFromCapture,
} from './pane-state-script.js';
import { createPiHookObservability } from './pi-observability.js';
import {
  type LaunchAckSignalSnapshot,
  probeRunnerHandoffAck,
  readLaunchAckSignalSnapshot,
  readRunnerPromptAcceptance,
  type RunnerHandoffAckProbe,
} from './prompt-delivery-evidence.js';
import {
  buildPiAuthCheckCommand,
  buildPiModelCatalogCommand,
  buildRunnerObservabilityInstallCommand,
} from './runner-observability.js';
import {
  type RunnerSessionUsageProvider,
  runnerSessionUsageProviders,
} from './session-usage-provider.js';
import { resolveWorkerDispatchPrompt } from './worker-prompt.js';

/**
 * Env prefix for worker sessions.
 *
 * The asdf shim path is deliberately prepended before the runner starts so
 * every shell the runner opens inherits repo-local `.tool-versions` resolution.
 * Without this, machine-global package-manager installs (notably Homebrew's
 * `node`) can shadow the project-pinned Node version even when the slot
 * fixture injected the correct `.tool-versions` file.
 *
 * `~/.local/bin`, where deploy-node.sh links the node's farmslot CLI, then goes
 * ahead of the shims: workers start in a non-interactive `bash -lc` whose
 * dotfiles may never add it (the tmux server PATH on macpro and mini has neither
 * `~/.local/bin` nor `~/.npm-global/bin`), and it must win over a stale
 * asdf-installed farmslot. Nothing there is expected to share a name with an
 * asdf shim (on the nodes it holds farmslot and user-installed CLIs such as
 * cursor-agent), so node and the other pinned tools still resolve through the shims.
 *
 * The text lives verbatim in scripts/lib/worker-env-prefix.sh, so deploy-node.sh
 * verifies a node's CLI under exactly the prefix workers launch with.
 */
export const WORKER_ENV_PREFIX = readFileSync(
  new URL('../../../../scripts/lib/worker-env-prefix.sh', import.meta.url),
  'utf8',
).trim();

export type RetainedSessionHandoff =
  | 'resume-with-prompt'
  | 'in-place'
  | 'argv-relaunch'
  | 'unsupported';
export type SessionReloadCapability = 'with-prompt' | 'none';

/**
 * How far a persisted runner session can be carried before it stops resolving.
 *
 * `workspace` — the runner finds a session only from the working directory it
 * was recorded in. Claude keys its session store by a slug of the cwd and Codex
 * filters its session index by cwd, so resuming from a different slot's
 * worktree either fails or silently starts a FRESH conversation. Either way the
 * run's context is gone while the reload reports success.
 *
 * `machine` — the session resolves from anywhere on the host, so a restore may
 * reload it in a different slot's workspace.
 *
 * Read only through {@link runnerSessionPortability}, which fails closed to
 * `workspace` for anything unregistered. Cross-slot re-dispatch of a freed gate
 * park is gated on `machine`: a runner that cannot carry its session is refused
 * with `RESTORE_REHOME_SESSION_NOT_PORTABLE` rather than reloaded into a
 * workspace where its conversation does not exist.
 */
export type SessionPortability = 'machine' | 'workspace';

/**
 * Whether Farmslot copies the runner transcript at recycle for later History
 * projection. `jsonl` is the only snapshot unit today. `none` is fail-closed:
 * Cursor and runners without a projector stay here even if they persist other files.
 */
export type SessionArchiveCapability = 'jsonl' | 'none';

export interface RunnerGracefulExitCapability {
  /** Literal text delivered through tmux before any resource shutdown. */
  command: string;
  /** Runner-specific paste-burst guard before submitting the literal command. */
  submitDelayMs?: number;
}

export interface RunnerSlotRuntimeCleanupOptions {
  stillOwned: () => Promise<boolean>;
}

export interface RunnerFeedbackTiming {
  launchMs: number;
  inactivityMs: number;
  pollMs: number;
  retryMs: number;
  retryWindowMs: number;
}

export interface NativeRunnerChoices {
  models: string[];
  modes: Array<'default' | 'plan'>;
  defaultModel?: string;
  efforts?: string[];
  defaultEffort?: string | null;
}

/** Exact saved-conversation continuation; active-process handoff remains a separate operation. */
export interface RunnerSessionContinuation {
  /** Native protocol adapter implements exact saved-session loading. */
  native: boolean;
  terminal: {
    /**
     * Resume argv ending with the exact saved session reference.
     *
     * `sessionPath` is the saved conversation file when the gateway captured
     * one. A runner whose resume flag takes `<path|id>` must prefer it: its
     * saved identity is a file stem that the CLI cannot resolve on its own.
     */
    args: (sessionId: string, sessionPath?: string) => string[];
    /**
     * 'path' means the saved conversation file is the only form this runner can
     * resolve, so a binding without one is refused instead of producing a
     * command that silently starts a new conversation.
     */
    sessionReference?: 'path';
    workspace: 'retained' | 'current';
    reservation?: 'create-chat';
    /** Missing means unsupported on this transport. The adapter owns exact CLI syntax. */
    compaction?: {
      protocol: 'claude-stream-json';
      args: (sessionId: string, model: string) => string[];
    };
  } | null;
}

/** Only the selected model provider's explicit API variables cross a blind launch. */
function blindProviderEnvironment(model: string): readonly string[] {
  const provider = model.split('/')[0];
  const names: Record<string, readonly string[]> = {
    openai: ['OPENAI_API_KEY', 'OPENAI_BASE_URL'],
    anthropic: ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL'],
    xai: ['XAI_API_KEY', 'XAI_BASE_URL'],
    groq: ['GROQ_API_KEY'],
    google: ['GEMINI_API_KEY'],
    openrouter: ['OPENROUTER_API_KEY'],
    litellm: ['LITELLM_API_KEY', 'LITELLM_BASE_URL'],
    'codex-lb': ['CODEX_LB_API_KEY'],
    sparks: [],
  };
  // Custom providers use the runner's own config/auth files; never admit an
  // arbitrary *_KEY or *_TOKEN from a gateway's environment.
  return names[provider] ?? [];
}

export interface RunnerDefinition {
  /** Exact provider/model route recoverable from a retained session. */
  debriefText?: typeof projectPiDebriefText;
  debriefModelRoute?: (lines: readonly string[]) => DebriefModelRoute | undefined;
  /** Configuration and endpoint variables that affect a retained native reviewer. */
  reviewResumeEnvironment?: (environment: NodeJS.ProcessEnv) => readonly string[];
  /** Environment required by this runner's selected model, for blind workers only. */
  blindModelEnvironment?: (
    model?: string | null,
    environment?: NodeJS.ProcessEnv,
  ) => readonly string[];
  /** Hook destination for a read-only terminal review, shared by launch and observation. */
  reviewObservabilityDir?: (taskDir: string) => string;
  /** Tmux launches install and verify the copied runner observability bundle. */
  usesObservabilityBundle?: boolean;
  /** Stop only structured, slot-isolated managed processes after the workers are stopped. */
  cleanupSlotRuntime?: (
    vars: SlotVars,
    options: RunnerSlotRuntimeCleanupOptions,
  ) => Promise<string | null>;

  /** Structured provider authentication check before a worker process is launched. */
  authCheck?: (vars: SlotVars, model?: string | null) => string;
  /** Structured execution receipts for finite project-owned tasks. */
  taskProgress?: RunnerTaskProgressReader;
  /** Structured session input; null falls back to the ordinary delivery contract. */
  deliverPrompt?: (
    options: import('./session-reactivation.js').RunnerSessionReactivationOptions,
  ) => Promise<import('./session-reactivation.js').RetainedSessionDeliveryResult | null>;
  /** Finite workers need no terminal settling windows. */
  teardownSettleMs?: number;
  feedbackTiming?: RunnerFeedbackTiming;
  /** Shared support gate for saved-session continuation on either transport. */
  sessionContinuation: RunnerSessionContinuation;
  /** Exact, metadata-verified conversation files eligible for owned review expiry cleanup. */
  workspaceSessionFileCleanup?: 'codex-jsonl';
  /** Opt-in native protocol. Missing means structured sessions are unavailable. */
  nativeTransport?:
    | 'codex-app-server'
    | 'claude-stream-json'
    | 'cursor-acp'
    | 'grok-acp'
    | 'opencode-acp'
    | 'pi-rpc'
    | 'acp';
  nativeChoices?: NativeRunnerChoices;
  /** Protocol-only agents cannot be launched as a terminal CLI. */
  nativeOnly?: boolean;
  /**
   * Structured model catalog. Absent means this runner does not report one.
   * The reader must not parse runner TUI or CLI help text.
   */
  modelCatalog?: RunnerModelCatalogSource;
  id: string;
  /** Truthful default harness identity and capabilities for this runner. */
  harnessProfile?: HarnessProfile;
  defaultLaunchMode: 'interactive' | 'exec';
  /** A command launched directly in a role pane does not need interactive shell startup time. */
  roleWindowStartupSettleMs?: number;
  headlessPrintExecutables?: readonly string[];
  headlessPrintFlags?: readonly string[];
  headlessPrintPath?: keyof RunnerLaunchPaths;
  headlessPrintEntrypoints?: readonly string[];
  processMatchers: string[];
  /** Process name is too generic for destructive discovery without recorded runner identity. */
  requiresExplicitTerminationIdentity?: boolean;
  supportsInteractivePrompt: boolean;
  needsPostLaunchPrompt: boolean;
  /** Keep the full dispatch instruction out of the interactive input stream. */
  fileBackedDispatchPrompt?: boolean;
  /** Use the terminal's paste framing instead of a stream of literal keystrokes. */
  postLaunchPromptTransport?: 'bracketed-paste';
  /** Initial argv/extension task delivery must emit structured acceptance. */
  requiresInitialPromptAck?: boolean;
  /** Supports an explicit opt-in first instruction as a CLI argument. */
  supportsInitialPromptArg?: boolean;
  /** Runner starts with the task in argv and must clear safe launch blockers before dispatch can trust task execution. */
  resolvesPreTaskLaunchBlockers: boolean;
  supportsTmuxNudges: boolean;
  /** Structured interrupt capability used by clients such as the Gateway Co-Pilot runtime. */
  interruptKeys: string[];
  continueCommand: string | null;
  /** In-place command that starts a clean context while keeping the runner process warm. */
  contextResetCommand: string | null;
  /** Runner writes session files on disk (e.g. resumable session state). */
  persistsSessionFiles: boolean;
  /**
   * Opaque recycle snapshot of the runner transcript. Declared per runner so a
   * new entry cannot inherit Claude's copy-on-release behavior. Independent of
   * `persistsSessionFiles`: a runner can persist files we still refuse to archive.
   */
  sessionArchive: SessionArchiveCapability;
  /**
   * Whether a persisted session resolves from a working directory other than
   * the one it was recorded in. Declared per runner rather than inferred, and
   * every runner must state it — including the ones that persist no session at
   * all, so a new runner cannot silently inherit a portability nobody checked.
   */
  sessionPortability: SessionPortability;
  /** Static, runner-owned graceful process exit contract. Null means fail closed. */
  gracefulExit: RunnerGracefulExitCapability | null;
  /** How a completed worker session receives a chained task without TUI parsing. */
  retainedSessionHandoff: RetainedSessionHandoff;
  /** Exact persisted-session identity can gate retained prompt delivery. */
  supportsExactSessionDelivery: boolean;
  /** Runner's TUI can show a busy "composer" pane that swallows send-keys — poll before sending. */
  requiresBusyComposerPoll: boolean;
  /** Tmux key that submits text already typed into the runner's interactive composer. */
  promptSubmitKey: 'Enter' | 'C-m';
  /**
   * Per-tier CLI flags appended to the runner binary (ADR-023). Every tier maps to
   * an explicit list so callers never branch on runner-id when selecting flags —
   * the registry lookup picks the right set.
   */
  flagsByTier: Record<SafetyTier, string[]>;
  /** Tiers in which the runner applies its own macOS sandbox, which cannot start inside another. */
  ownSandboxTiers?: SafetyTier[];
  /**
   * Runner's fallback safety tier (ADR-023). Consulted only when neither the
   * Run nor the project config specified one. Lives on the registry entry so
   * `runnerDefaultSafetyTier()` stays a thin reader instead of another switch.
   */
  defaultSafetyTier: SafetyTier;
  /** Default model used when the operator/project did not provide one. */
  defaultModel: string | null;
  /**
   * Predicate invoked by `runCreate` to reject incompatible runner+model
   * combos at entry. Codex CLI accepts an `--model claude-opus` flag at the
   * binary level but the API rejects it with HTTP 400 ("'opus' not supported
   * with ChatGPT account"). Catching the mismatch synchronously avoids
   * dispatching workers that immediately error out. Only the obvious cross-
   * family case is enforced (Anthropic vs ChatGPT) — anything else passes
   * through and the runner CLI is the source of truth at dispatch time.
   */
  acceptsModel(model: string): boolean;
  /** Explicit reasoning effort support. Absent means the adapter has no effort control. */
  acceptsEffort?: (model: string, effort: string) => boolean;
  /**
   * How runner activity and composer liveness are observed. Event-driven runners
   * use structured activity signals; pane-only runners use tmux capture; none
   * skips activity reads. A runner may still require the generic pane fallback
   * when its structured signal is temporarily unknown.
   */
  observabilityScope: ObservabilityScope;
  /** Post-send hook heartbeat window for degraded-mode detection (ADR-032). Null skips check. */
  observabilityHeartbeatMs?: number | null;
  /** Bounded transcript accounting for the soft run budget, or explicit unsupported. */
  sessionUsageProvider: RunnerSessionUsageProvider | null;
  /** Extra phone terminal keys from the runner's documented bindings. Null: no runner row. */
  mobileKeyProfile: RunnerMobileKeyProfile | null;
}

const UNSAFE_BROAD_PROCESS_MATCHERS = new Set(['.', '.*', 'node', 'bash', 'sh', 'zsh']);

// Canonical id vocabulary lives in @farmslot/protocol (shared with slot-config
// template expansion); re-exported so existing imports keep working.
export { DEFAULT_RUNNER, normalizeRunner, RUNNER_ALIASES };

/** Operator Co-Pilot policy default; launch mechanics still come from RunnerDefinition. */
export const DEFAULT_COPILOT_RUNNER = 'codex';

export function assertSupportedRunnerSpelling(runnerId?: string | null): void {
  if ((runnerId ?? '').trim().toLowerCase() === 'fake') {
    throw new Error("runner 'fake' is no longer supported; use runner 'scripted'");
  }
}

// Anthropic-family model names (claude). Codex on a ChatGPT account rejects
// these at the API layer ("'opus' is not supported with ChatGPT account"),
// so the cross-runner compat check below uses this prefix set as the deny
// list for codex and the allow set for claude.
const CLAUDE_MODEL_PREFIXES = /^(claude|opus|sonnet|haiku|fable)\b/i;

const CLAUDE_CLOUD_RESUME_ENVIRONMENT: Record<string, readonly string[]> = {
  CLAUDE_CODE_USE_BEDROCK: [
    'AWS_PROFILE',
    'AWS_REGION',
    'AWS_DEFAULT_REGION',
    'AWS_ACCESS_KEY_ID',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_SESSION_TOKEN',
    'AWS_SHARED_CREDENTIALS_FILE',
    'AWS_CONFIG_FILE',
    'AWS_WEB_IDENTITY_TOKEN_FILE',
    'AWS_ROLE_ARN',
    'AWS_ROLE_SESSION_NAME',
    'AWS_BEARER_TOKEN_BEDROCK',
    'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI',
    'AWS_CONTAINER_CREDENTIALS_FULL_URI',
    'AWS_CONTAINER_AUTHORIZATION_TOKEN',
    'AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE',
    'ANTHROPIC_BEDROCK_BASE_URL',
  ],
  CLAUDE_CODE_USE_VERTEX: [
    'GOOGLE_APPLICATION_CREDENTIALS',
    'GOOGLE_CLOUD_PROJECT',
    'GCLOUD_PROJECT',
    'GOOGLE_CLOUD_QUOTA_PROJECT',
    'ANTHROPIC_VERTEX_PROJECT_ID',
    'CLOUD_ML_REGION',
    'ANTHROPIC_VERTEX_BASE_URL',
  ],
  CLAUDE_CODE_USE_FOUNDRY: [
    'ANTHROPIC_FOUNDRY_API_KEY',
    'ANTHROPIC_FOUNDRY_BASE_URL',
    'ANTHROPIC_FOUNDRY_RESOURCE',
    'AZURE_CLIENT_ID',
    'AZURE_CLIENT_SECRET',
    'AZURE_TENANT_ID',
    'AZURE_CLIENT_CERTIFICATE_PATH',
    'AZURE_CONFIG_DIR',
    'AZURE_FEDERATED_TOKEN_FILE',
  ],
};

export const KNOWN_RUNNERS: Record<string, RunnerDefinition> = {
  claude: {
    reviewResumeEnvironment: (environment) => [
      'CLAUDE_CONFIG_DIR',
      'CLAUDE_SECURESTORAGE_CONFIG_DIR',
      ...Object.keys(CLAUDE_CLOUD_RESUME_ENVIRONMENT),
      ...Object.entries(CLAUDE_CLOUD_RESUME_ENVIRONMENT).flatMap(([selector, names]) =>
        environment[selector] ? names : [],
      ),
    ],
    usesObservabilityBundle: true,
    supportsInitialPromptArg: true,
    id: 'claude',
    harnessProfile: {
      id: 'claude-official',
      runner: 'claude',
      label: 'Claude Code',
      capabilities: {
        subagents: true,
        planMode: true,
        compactionGuard: true,
        structuredTools: true,
        mcp: true,
        nativeChat: true,
      },
    },
    blindModelEnvironment: () => [
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_BASE_URL',
      'ANTHROPIC_AUTH_TOKEN',
      'CLAUDE_CODE_OAUTH_TOKEN',
    ],
    sessionContinuation: {
      native: true,
      terminal: {
        args: (sessionId) => ['--resume', sessionId],
        workspace: 'retained',
        compaction: {
          protocol: 'claude-stream-json',
          args: claudeCompactionArgs,
        },
      },
    },
    nativeTransport: 'claude-stream-json',
    nativeChoices: {
      models: [...RUNNER_PICKER_MODELS.claude],
      modes: ['default'],
      efforts: [...CLAUDE_ACP_EFFORTS],
      // Chat submits no effort. The label stays on that omission, not the review default.
      defaultEffort: null,
    },
    defaultLaunchMode: 'interactive',
    headlessPrintExecutables: ['claude'],
    headlessPrintFlags: ['-p', '--print'],
    headlessPrintPath: 'claudePath',
    headlessPrintEntrypoints: ['@anthropic-ai/claude-code/cli.js'],
    processMatchers: ['claude'],
    supportsInteractivePrompt: true,
    needsPostLaunchPrompt: true,
    resolvesPreTaskLaunchBlockers: false,
    supportsTmuxNudges: true,
    interruptKeys: ['C-c'],
    continueCommand: 'Continue the current task from where you left off.',
    contextResetCommand: '/clear',
    persistsSessionFiles: true,
    sessionArchive: 'jsonl',
    // Sessions live under a cwd-slug directory, so `--resume <id>` from another
    // slot's worktree does not see this conversation.
    sessionPortability: 'workspace',
    gracefulExit: { command: '/exit' },
    retainedSessionHandoff: 'resume-with-prompt',
    supportsExactSessionDelivery: true,
    requiresBusyComposerPoll: false,
    promptSubmitKey: 'Enter',
    // Claude has no "more dangerous" mode beyond --dangerously-skip-permissions,
    // so full-auto and dangerous collapse onto the same flag. Sandboxed drops it.
    flagsByTier: {
      sandboxed: [],
      'full-auto': ['--dangerously-skip-permissions'],
      dangerous: ['--dangerously-skip-permissions'],
    },
    // ADR-023 §3: safety tier is a policy decision, not a runner capability.
    // The intrinsic fallback is sandboxed (safest posture). Projects opt into
    // higher tiers via project.json `default_safety_tier`.
    defaultSafetyTier: 'sandboxed',
    defaultModel: DEFAULT_CLAUDE_MODEL,
    acceptsEffort: (_model, effort) => CLAUDE_ACP_EFFORTS.includes(effort),
    acceptsModel: (model) => model === 'unknown' || CLAUDE_MODEL_PREFIXES.test(model),
    observabilityScope: 'event-driven',
    observabilityHeartbeatMs: 5000,
    sessionUsageProvider: runnerSessionUsageProviders.get('claude') ?? null,
    mobileKeyProfile: RUNNER_MOBILE_KEY_PROFILES.claude,
  },
  codex: {
    reviewResumeEnvironment: () => ['CODEX_HOME'],
    usesObservabilityBundle: true,
    id: 'codex',
    harnessProfile: {
      id: 'codex-official',
      runner: 'codex',
      label: 'Codex CLI',
      capabilities: {
        subagents: true,
        planMode: true,
        compactionGuard: true,
        structuredTools: true,
        mcp: true,
        nativeChat: true,
      },
    },
    debriefModelRoute: codexDebriefRoute,
    blindModelEnvironment: () => [
      'OPENAI_API_KEY',
      'OPENAI_BASE_URL',
      'CODEX_API_KEY',
      'CODEX_LB_API_KEY',
    ],
    sessionContinuation: {
      native: true,
      terminal: { args: (sessionId) => ['resume', '--all', sessionId], workspace: 'current' },
    },
    cleanupSlotRuntime: async (vars, options) =>
      (await import('./codex-daemon.js')).cleanupCodexSlotRuntime(vars, options),
    nativeTransport: 'codex-app-server',
    nativeChoices: { models: [...RUNNER_PICKER_MODELS.codex], modes: ['default', 'plan'] },
    modelCatalog: {
      relativePath: '.codex/models_cache.json',
      parse: parseCodexModelCatalog,
    },
    defaultLaunchMode: 'interactive',
    processMatchers: ['codex'],
    supportsInteractivePrompt: true,
    needsPostLaunchPrompt: true,
    fileBackedDispatchPrompt: true,
    postLaunchPromptTransport: 'bracketed-paste',
    resolvesPreTaskLaunchBlockers: false,
    supportsTmuxNudges: true,
    interruptKeys: ['C-c'],
    // This string is sent into an already-running Codex TUI when resuming a paused
    // monitor. It must be natural language, not the shell-only `codex --continue`
    // launcher, or the text gets inserted into chat instead of executed by zsh.
    continueCommand: 'Continue the current task from where you left off.',
    contextResetCommand: null,
    persistsSessionFiles: true,
    sessionArchive: 'jsonl',
    workspaceSessionFileCleanup: 'codex-jsonl',
    // `codex resume` indexes sessions by cwd; a rollout recorded in another
    // slot's worktree is not offered there.
    sessionPortability: 'workspace',
    gracefulExit: { command: '/exit', submitDelayMs: 50 },
    retainedSessionHandoff: 'resume-with-prompt',
    supportsExactSessionDelivery: true,
    requiresBusyComposerPoll: true,
    promptSubmitKey: 'Enter',
    // Codex tier mapping:
    //   sandboxed  — default; Codex CLI prompts for approvals on destructive ops.
    //   full-auto  — workspace-write sandbox with approval prompts disabled.
    //   dangerous  — `--dangerously-bypass-approvals-and-sandbox`: bypass sandbox + approvals.
    // Keep this as explicit supported flags instead of the removed `--full-auto`
    // shorthand so fresh launches and session resumes use the same safety tier.
    flagsByTier: {
      sandboxed: [],
      'full-auto': ['--sandbox', 'workspace-write', '--ask-for-approval', 'never'],
      dangerous: ['--dangerously-bypass-approvals-and-sandbox'],
    },
    ownSandboxTiers: ['sandboxed', 'full-auto'],
    // ADR-023 §3: safety tier is a policy decision, not a runner capability.
    // The intrinsic fallback is sandboxed (safest posture). Projects opt into
    // higher tiers via project.json `default_safety_tier`.
    defaultSafetyTier: 'sandboxed',
    defaultModel: DEFAULT_CODEX_MODEL,
    acceptsEffort: (model, effort) =>
      codexReasoningEfforts(model).some((value) => value === effort),
    acceptsModel: (model) => model === 'unknown' || !CLAUDE_MODEL_PREFIXES.test(model),
    observabilityScope: 'event-driven',
    observabilityHeartbeatMs: 5000,
    sessionUsageProvider: runnerSessionUsageProviders.get('codex') ?? null,
    mobileKeyProfile: RUNNER_MOBILE_KEY_PROFILES.codex,
  },
  cursor: {
    reviewResumeEnvironment: () => [
      'HOME',
      'CURSOR_CONFIG_DIR',
      'CURSOR_DATA_DIR',
      'XDG_CONFIG_HOME',
      'XDG_DATA_HOME',
    ],
    usesObservabilityBundle: true,
    id: 'cursor',
    harnessProfile: {
      id: 'cursor-official',
      runner: 'cursor',
      label: 'Cursor Agent',
      capabilities: {
        subagents: true,
        planMode: true,
        compactionGuard: false,
        structuredTools: true,
        mcp: true,
        nativeChat: true,
      },
    },
    blindModelEnvironment: () => ['CURSOR_API_KEY', 'CURSOR_AUTH_TOKEN'],
    sessionContinuation: {
      native: true,
      terminal: {
        args: (sessionId) => ['--resume', sessionId],
        workspace: 'current',
        reservation: 'create-chat',
      },
    },
    modelCatalog: {
      command: 'cursor-agent',
      poolPathKey: 'cursor_path',
      args: ['--list-models'],
      parse: parseCursorModelCatalog,
    },
    nativeTransport: 'cursor-acp',
    nativeChoices: {
      models: [
        DEFAULT_CURSOR_MODEL,
        'cursor-grok-4.6-high-fast',
        'composer-2.5',
        'cursor-grok-4.6-xhigh',
        'grok-4.7-xhigh',
        'gpt-5.6-sol-medium',
        'gpt-5.6-sol-high',
        'gpt-5.6-sol-max',
      ],
      defaultModel: DEFAULT_CURSOR_MODEL,
      modes: ['default'],
    },
    defaultLaunchMode: 'interactive',
    headlessPrintExecutables: ['cursor-agent', 'agent'],
    headlessPrintFlags: ['-p', '--print'],
    headlessPrintPath: 'cursorPath',
    headlessPrintEntrypoints: ['cursor-agent/cli.js'],
    processMatchers: ['(^|/)(cursor-)?agent($| )'],
    requiresExplicitTerminationIdentity: true,
    // Cursor Agent v2026.06.19 leaves tmux-injected prompts buffered/reset at
    // the "Run Everything" composer. Passing the task as argv starts the same
    // steerable TUI turn without the fragile post-launch key path.
    supportsInteractivePrompt: true,
    needsPostLaunchPrompt: false,
    resolvesPreTaskLaunchBlockers: true,
    supportsTmuxNudges: true,
    interruptKeys: ['C-c'],
    continueCommand: null,
    contextResetCommand: null,
    persistsSessionFiles: false,
    sessionArchive: 'none',
    // No persisted session reload at all; declared closed rather than left to a
    // default nobody checked.
    sessionPortability: 'workspace',
    gracefulExit: null,
    // Cursor collapses injected multiline prompts into opaque composer entries,
    // so pane inspection cannot prove that the submit key started this task.
    // Replace the role window and carry each retained task through argv instead.
    retainedSessionHandoff: 'argv-relaunch',
    supportsExactSessionDelivery: false,
    requiresBusyComposerPoll: false,
    promptSubmitKey: 'C-m',
    flagsByTier: {
      sandboxed: ['--sandbox', 'enabled'],
      'full-auto': ['--force', '--sandbox', 'enabled'],
      dangerous: ['--force', '--sandbox', 'disabled'],
    },
    ownSandboxTiers: ['sandboxed', 'full-auto'],
    defaultSafetyTier: 'sandboxed',
    defaultModel: DEFAULT_CURSOR_MODEL,
    acceptsModel: (model) => model === 'unknown' || (model?.trim().length ?? 0) > 0,
    observabilityScope: 'pane-only',
    sessionUsageProvider: null,
    mobileKeyProfile: RUNNER_MOBILE_KEY_PROFILES.cursor,
  },
  grok: {
    reviewResumeEnvironment: () => ['GROK_HOME', 'GROK_BASE_URL', 'XAI_BASE_URL'],
    usesObservabilityBundle: true,
    id: 'grok',
    harnessProfile: {
      id: 'grok-official',
      runner: 'grok',
      label: 'Grok',
      capabilities: {
        subagents: false,
        planMode: false,
        compactionGuard: false,
        structuredTools: true,
        mcp: true,
        nativeChat: true,
      },
    },
    blindModelEnvironment: () => ['GROK_API_KEY', 'XAI_API_KEY'],
    sessionContinuation: {
      native: true,
      terminal: { args: (sessionId) => ['--resume', sessionId], workspace: 'retained' },
    },
    nativeTransport: 'grok-acp',
    nativeChoices: { models: [...RUNNER_PICKER_MODELS.grok], modes: ['default'] },
    modelCatalog: {
      relativePath: '.grok/models_cache.json',
      parse: parseGrokModelCatalog,
    },
    defaultLaunchMode: 'interactive',
    headlessPrintExecutables: ['grok'],
    headlessPrintFlags: ['-p', '--single', '--prompt-file', '--prompt-json'],
    headlessPrintPath: 'grokPath',
    processMatchers: ['(^|/)grok($| )'],
    // Grok Build's default mode is an interactive TUI. Match Cursor's
    // operator contract: open the pane first, then deliver the task prompt
    // after the live composer is ready. Session persistence points at
    // ~/.grok/sessions so usage extraction can join summary.json to Grok logs.
    supportsInteractivePrompt: true,
    needsPostLaunchPrompt: true,
    resolvesPreTaskLaunchBlockers: false,
    supportsTmuxNudges: true,
    interruptKeys: ['C-c'],
    continueCommand: null,
    contextResetCommand: null,
    persistsSessionFiles: true,
    sessionArchive: 'jsonl',
    // Reload resumes by id from the slot's repo directory; nothing declares that
    // id resolves from a different one.
    sessionPortability: 'workspace',
    gracefulExit: { command: '/exit' },
    retainedSessionHandoff: 'in-place',
    supportsExactSessionDelivery: true,
    requiresBusyComposerPoll: true,
    promptSubmitKey: 'C-m',
    flagsByTier: {
      sandboxed: [],
      'full-auto': ['--permission-mode', 'auto'],
      dangerous: ['--permission-mode', 'bypassPermissions'],
    },
    defaultSafetyTier: 'sandboxed',
    defaultModel: DEFAULT_GROK_MODEL,
    acceptsEffort: (_model, effort) => runnerArgumentValueIsSafe(effort),
    acceptsModel: (model) => model === 'unknown' || (model?.trim().length ?? 0) > 0,
    observabilityScope: 'event-driven',
    sessionUsageProvider: null,
    mobileKeyProfile: RUNNER_MOBILE_KEY_PROFILES.grok,
  },
  pi: {
    reviewResumeEnvironment: () => ['PI_CODING_AGENT_DIR'],
    usesObservabilityBundle: true,
    reviewObservabilityDir: (taskDir) => path.posix.join(taskDir, '.observability'),
    id: 'pi',
    harnessProfile: {
      id: 'pi-stock',
      runner: 'pi',
      label: 'Pi (Stock)',
      capabilities: {
        subagents: false,
        planMode: false,
        compactionGuard: false,
        structuredTools: true,
        mcp: false,
        nativeChat: true,
      },
    },
    debriefModelRoute: piDebriefRoute,
    debriefText: projectPiDebriefText,
    blindModelEnvironment: (model, environment) => {
      const selected = resolvePiModel(model);
      return [
        ...new Set([
          ...blindProviderEnvironment(selected),
          ...piProviderEnvironment(selected, environment),
        ]),
      ];
    },
    sessionContinuation: {
      native: true,
      terminal: {
        // `--session <path|id>`: the saved file when we have it. pi's session
        // identity is the file stem, which it cannot resolve as either form.
        args: (sessionId, sessionPath) => ['--session', sessionPath ?? sessionId],
        sessionReference: 'path',
        workspace: 'retained',
      },
    },
    requiresInitialPromptAck: true,
    nativeTransport: 'pi-rpc',
    // Native sessions name Pi's own provider-qualified model IDs. No seed: each
    // execution node lists its own models (modelCatalog below).
    nativeChoices: {
      models: [],
      defaultModel: resolvePiModel(DEFAULT_PI_MODEL),
      modes: ['default'],
    },
    authCheck: (vars, model) =>
      buildPiAuthCheckCommand(vars, resolvePiBinary(vars.piPath), resolvePiModel(model)),
    defaultLaunchMode: 'interactive',
    headlessPrintExecutables: ['pi'],
    headlessPrintFlags: ['-p', '--print'],
    headlessPrintPath: 'piPath',
    headlessPrintEntrypoints: [
      '@mariozechner/pi-coding-agent/dist/cli.js',
      '@earendil-works/pi-coding-agent/dist/cli.js',
    ],
    processMatchers: ['(^|/)pi($| )', 'pi-coding-agent'],
    supportsInteractivePrompt: true,
    needsPostLaunchPrompt: false,
    resolvesPreTaskLaunchBlockers: false,
    supportsTmuxNudges: true,
    interruptKeys: ['C-c'],
    continueCommand: null,
    contextResetCommand: null,
    persistsSessionFiles: true,
    sessionArchive: 'jsonl',
    sessionPortability: 'workspace',
    gracefulExit: null,
    // Pi receives each task through its startup extension. Reuse the guarded
    // relaunch contract rather than typing into an unobservable TUI composer.
    retainedSessionHandoff: 'argv-relaunch',
    supportsExactSessionDelivery: true,
    requiresBusyComposerPoll: false,
    promptSubmitKey: 'Enter',
    // PI has no sandbox CLI flags yet. `--approve` is project trust only, set in
    // buildPiLaunch. Add a sandboxed flag here when PI exposes one.
    flagsByTier: { sandboxed: [], 'full-auto': [], dangerous: [] },
    defaultSafetyTier: 'sandboxed',
    defaultModel: DEFAULT_PI_MODEL,
    modelCatalog: {
      nodeCommand: 'pi',
      slotPathKey: 'piPath',
      args: ['--list-models'],
      parse: parsePiModelCatalog,
      resolveModel: resolvePiModel,
      buildCommand: buildPiModelCatalogCommand,
    },
    acceptsEffort: (_model, effort) => isPiThinkingLevel(effort.trim().toLowerCase()),
    acceptsModel: (model) => model === 'unknown' || (model?.trim().length ?? 0) > 0,
    observabilityScope: 'event-driven',
    sessionUsageProvider: runnerSessionUsageProviders.get('pi') ?? null,
    mobileKeyProfile: RUNNER_MOBILE_KEY_PROFILES.pi,
  },
  opencode: {
    reviewResumeEnvironment: () => [
      'OPENCODE_CONFIG',
      'OPENCODE_CONFIG_DIR',
      'OPENCODE_CONFIG_CONTENT',
      'OPENCODE_AUTH_CONTENT',
      'XDG_CONFIG_HOME',
      'XDG_DATA_HOME',
      'XDG_CACHE_HOME',
      'XDG_STATE_HOME',
    ],
    id: 'opencode',
    harnessProfile: {
      id: 'opencode-official',
      runner: 'opencode',
      label: 'OpenCode',
      capabilities: {
        subagents: true,
        planMode: false,
        compactionGuard: true,
        structuredTools: true,
        mcp: true,
        nativeChat: true,
      },
    },
    blindModelEnvironment: (model) => blindProviderEnvironment(model ?? ''),
    sessionContinuation: { native: true, terminal: null },
    nativeTransport: 'opencode-acp',
    // No seed: a new session uses the model OpenCode is configured with.
    nativeChoices: { models: [], modes: ['default'] },
    modelCatalog: {
      nodeCommand: 'opencode',
      slotPathKey: 'opencodePath',
      args: ['models'],
      parse: parseOpenCodeModelList,
    },
    defaultLaunchMode: 'exec',
    processMatchers: ['opencode'],
    supportsInteractivePrompt: false,
    needsPostLaunchPrompt: false,
    resolvesPreTaskLaunchBlockers: false,
    supportsTmuxNudges: false,
    interruptKeys: [],
    continueCommand: null,
    contextResetCommand: null,
    persistsSessionFiles: false,
    sessionArchive: 'none',
    // No persisted session reload at all.
    sessionPortability: 'workspace',
    gracefulExit: null,
    retainedSessionHandoff: 'unsupported',
    supportsExactSessionDelivery: false,
    requiresBusyComposerPoll: false,
    promptSubmitKey: 'Enter',
    flagsByTier: { sandboxed: [], 'full-auto': [], dangerous: [] },
    defaultSafetyTier: 'sandboxed',
    defaultModel: null,
    acceptsModel: () => true,
    observabilityScope: 'none',
    sessionUsageProvider: null,
    mobileKeyProfile: null,
  },
  none: {
    id: 'none',
    harnessProfile: {
      id: 'none',
      runner: 'none',
      label: 'None',
      capabilities: {
        subagents: false,
        planMode: false,
        compactionGuard: false,
        structuredTools: false,
        mcp: false,
        nativeChat: false,
      },
    },
    sessionContinuation: { native: false, terminal: null },
    defaultLaunchMode: 'exec',
    processMatchers: [],
    supportsInteractivePrompt: false,
    needsPostLaunchPrompt: false,
    resolvesPreTaskLaunchBlockers: false,
    supportsTmuxNudges: false,
    interruptKeys: [],
    continueCommand: null,
    contextResetCommand: null,
    persistsSessionFiles: false,
    sessionArchive: 'none',
    // No runner process, so nothing to carry.
    sessionPortability: 'workspace',
    gracefulExit: null,
    retainedSessionHandoff: 'unsupported',
    supportsExactSessionDelivery: false,
    requiresBusyComposerPoll: false,
    promptSubmitKey: 'Enter',
    flagsByTier: { sandboxed: [], 'full-auto': [], dangerous: [] },
    defaultSafetyTier: 'sandboxed',
    defaultModel: null,
    acceptsModel: () => true,
    observabilityScope: 'none',
    sessionUsageProvider: null,
    mobileKeyProfile: null,
  },
  scripted: {
    id: 'scripted',
    harnessProfile: {
      id: 'scripted',
      runner: 'scripted',
      label: 'Scripted',
      capabilities: {
        subagents: false,
        planMode: false,
        compactionGuard: false,
        structuredTools: false,
        mcp: false,
        nativeChat: false,
      },
    },
    sessionContinuation: { native: false, terminal: null },
    deliverPrompt: async (options) =>
      (await import('./scripted-session.js')).deliverScriptedPrompt(options),
    teardownSettleMs: 0,
    roleWindowStartupSettleMs: 0,
    // Receipt IO must not preload resource-control consumers during registry initialization.
    taskProgress: async (input) =>
      (await import('./scripted-progress.js')).readScriptedCommandProgress(input),
    defaultLaunchMode: 'exec',
    processMatchers: ['farmslot scripted-runner', 'scripted-runner'],
    supportsInteractivePrompt: false,
    needsPostLaunchPrompt: false,
    resolvesPreTaskLaunchBlockers: false,
    supportsTmuxNudges: false,
    interruptKeys: [],
    continueCommand: null,
    contextResetCommand: null,
    persistsSessionFiles: false,
    sessionArchive: 'none',
    // The scripted harness persists no session files.
    sessionPortability: 'workspace',
    gracefulExit: null,
    retainedSessionHandoff: 'unsupported',
    supportsExactSessionDelivery: false,
    requiresBusyComposerPoll: false,
    promptSubmitKey: 'Enter',
    flagsByTier: { sandboxed: [], 'full-auto': [], dangerous: [] },
    defaultSafetyTier: 'sandboxed',
    defaultModel: null,
    acceptsModel: () => true,
    observabilityScope: 'none',
    sessionUsageProvider: null,
    mobileKeyProfile: null,
  },
};

KNOWN_RUNNERS['claude-acp'] = {
  // Terminal capabilities fail closed; the native adapter owns conversation recovery.
  ...KNOWN_RUNNERS.none,
  defaultModel: DEFAULT_CLAUDE_MODEL,
  acceptsModel: KNOWN_RUNNERS.claude.acceptsModel,
  sessionUsageProvider: KNOWN_RUNNERS.claude.sessionUsageProvider,
  sessionContinuation: { native: true, terminal: null },
  id: 'claude-acp',
  harnessProfile: {
    id: 'claude-acp',
    runner: 'claude-acp',
    label: 'Claude ACP',
    capabilities: {
      subagents: true,
      planMode: true,
      compactionGuard: true,
      structuredTools: true,
      mcp: true,
      nativeChat: true,
    },
  },
  nativeTransport: 'acp',
  nativeOnly: true,
  nativeChoices: {
    models: ['sonnet', 'opus', 'haiku'],
    modes: ['default', 'plan'],
    efforts: [...CLAUDE_ACP_EFFORTS],
    defaultEffort: null,
  },
  supportsInteractivePrompt: false,
  supportsTmuxNudges: false,
  resolvesPreTaskLaunchBlockers: false,
  processMatchers: ['claude-agent-acp'],
  requiresExplicitTerminationIdentity: true,
  flagsByTier: { sandboxed: [], 'full-auto': [], dangerous: [] },
  acceptsEffort: (_model, effort) => CLAUDE_ACP_EFFORTS.includes(effort),
};

KNOWN_RUNNERS.antigravity = {
  // Terminal capabilities fail closed; the native ACP adapter owns launch, progress, cancellation, and resume.
  ...KNOWN_RUNNERS.none,
  id: 'antigravity',
  harnessProfile: {
    id: 'antigravity-official',
    runner: 'antigravity',
    label: 'Antigravity',
    capabilities: {
      subagents: true,
      planMode: true,
      compactionGuard: true,
      structuredTools: true,
      mcp: true,
      nativeChat: true,
    },
  },
  // The native journal is the transcript: the ACP adapter records each turn's usage there.
  sessionUsageProvider: runnerSessionUsageProviders.get('antigravity') ?? null,
  reviewResumeEnvironment: () => ['HOME', 'FARMSLOT_AGY_EXECUTABLE'],
  sessionContinuation: { native: true, terminal: null },
  nativeTransport: 'acp',
  nativeOnly: true,
  nativeChoices: {
    models: [],
    modes: ['default', 'plan'],
  },
  modelCatalog: {
    nodeCommand: 'agy',
    slotPathKey: 'antigravityPath',
    args: ['models'],
    parse: parseAntigravityModelCatalog,
    flatCatalog: true,
    strictAccountCatalog: true,
  },
  processMatchers: ['(^|/)agy($| )'],
  flagsByTier: { sandboxed: [], 'full-auto': [], dangerous: [] },
  defaultModel: null,
  acceptsModel: (model) => model === 'unknown' || (model?.trim().length ?? 0) > 0,
};

// Kept lazy as before; the background-work module imports the registry back.
const loadClaudePendingQuestion = lazyImport(() => import('./claude-pending-question.js'));
const loadClaudeBackgroundWork = lazyImport(() => import('./claude-background-work.js'));

const KNOWN_RUNNER_OBSERVABILITY: Record<string, RunnerObservability> = {
  claude: {
    ...claudeHookObservability,
    supportsMidTurnPrompt: true,
    getPendingQuestion: async (vars, target) =>
      (await loadClaudePendingQuestion()).readClaudePendingQuestion(vars, target),
    getBackgroundWorkState: async (vars, target) =>
      (await loadClaudeBackgroundWork()).readClaudeBackgroundWorkState(vars, target),
  },
  codex: codexSessionObservability,
  cursor: createCursorLogObservability(),
  grok: grokLogObservability,
  pi: createPiHookObservability(),
  scripted: {
    getActivity: async (vars, target) =>
      (await import('./scripted-session.js')).scriptedActivity(vars, target),
    getTurnState: async (vars, target) =>
      (await import('./scripted-session.js')).scriptedTurn(vars, target),
    getContextPct: async () => null,
    activeTool: async () => null,
    lastTurnCompletedAt: async () => null,
    promptAccepted: async () => null,
    getSessionDeliveryState: async (vars, target) =>
      (await import('./scripted-session.js')).scriptedTurn(vars, target),
  },
};

export function getRunnerObservability(runnerId?: string | null): RunnerObservability | null {
  if (!runnerId) return null;
  return KNOWN_RUNNER_OBSERVABILITY[normalizeRunner(runnerId)] ?? null;
}

export async function readRunnerTaskProgress(input: RunnerTaskProgressInput) {
  const runner = normalizeRunner(input.context?.runner ?? input.run.metrics.runner);
  return (await getRunnerDefinition(runner).taskProgress?.(input)) ?? null;
}

/** Bounded transcript accounting is a static runner capability. */
export function getRunnerSessionUsageProvider(
  runnerId?: string | null,
): RunnerSessionUsageProvider | null {
  if (!runnerId) return null;
  return KNOWN_RUNNERS[normalizeRunner(runnerId)]?.sessionUsageProvider ?? null;
}

export async function readRunnerTurnState(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runnerId?: string | null,
  expectedTurnToken?: string,
): Promise<ObservabilityReading<RunnerSessionDeliveryState> | null> {
  const observability = getRunnerObservability(runnerId);
  if (!observability?.getTurnState) return null;
  try {
    return await observability.getTurnState(vars, target, expectedTurnToken);
  } catch (error) {
    console.warn(
      `[runner-observability] turn-state read failed for ${vars.slotId}: ${(error as Error).message}`,
    );
    return null;
  }
}

export async function captureRunnerPromptAcceptanceBaseline(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runnerId: string,
  fallbackMs = Date.now(),
): Promise<number | null> {
  const observability = getRunnerObservability(runnerId);
  if (!observability?.capturePromptAcceptanceBaseline) return fallbackMs;
  try {
    return await observability.capturePromptAcceptanceBaseline(vars, target);
  } catch (error) {
    // Native acceptance must use the provider's timebase. Falling back to the
    // gateway clock would reintroduce cross-node skew and false delivery proof.
    console.warn(
      `[runner-observability] prompt acceptance baseline failed for ${vars.slotId}: ${(error as Error).message}`,
    );
    return null;
  }
}

export {
  RUNNER_HOOK_SAFE_SEND_TIMEOUT_MS,
  RUNNER_PANE_SAFE_SEND_TIMEOUT_MS,
} from './observability-send-decision.js';

/**
 * ADR-032 Phase 3: is the pane retired for this runner's send/idle/pending decisions?
 *
 * Hook-only send decisions require an intrinsic capability profile, not a flag: the runner must be
 * `event-driven` with a hook observability provider AND not require the busy-composer pane poll.
 * Claude fits (hooks + `requiresBusyComposerPoll: false`) so its decisions are hook-only and the
 * pane predicates are never consulted for them. Codex keeps `requiresBusyComposerPoll: true` — its
 * TUI buffers input and must poll the pane before sending — so it stays on the pane-fallback path.
 * Grok has native prompt signals but still requires the live-composer pane poll, so it is not
 * retired. Pane-only Cursor and runners without observability are never retired either.
 */
export function isRunnerPaneRetired(runnerId?: string | null): boolean {
  if (!runnerId) return false;
  const def = getRunnerDefinition(runnerId);
  if (def.observabilityScope !== 'event-driven' || !getRunnerObservability(runnerId)) return false;
  return def.requiresBusyComposerPoll !== true;
}

export function runnerSupportsInitialPromptArg(runnerId: string): boolean {
  return isKnownRunner(runnerId) && getRunnerDefinition(runnerId).supportsInitialPromptArg === true;
}

export function resolveSafeSendTimeoutMs(runnerId: string): number {
  const def = getRunnerDefinition(runnerId);
  if (def.observabilityScope === 'event-driven' && getRunnerObservability(runnerId)) {
    return RUNNER_HOOK_SAFE_SEND_TIMEOUT_MS;
  }
  return RUNNER_PANE_SAFE_SEND_TIMEOUT_MS;
}

/**
 * Runner's fallback safety tier (ADR-023). Consulted only when neither the
 * Run nor the project config specified one. The tier lives on each
 * `RunnerDefinition.defaultSafetyTier`, so this helper is a thin registry
 * reader — unknown runners default to sandboxed.
 */
export function runnerDefaultSafetyTier(runnerId?: string | null): SafetyTier {
  if (!isKnownRunner(runnerId)) return 'sandboxed';
  return getRunnerDefinition(runnerId).defaultSafetyTier;
}

export function runnerDefaultModel(runnerId?: string | null): string | null {
  if (!isKnownRunner(runnerId)) return null;
  return getRunnerDefinition(runnerId).defaultModel;
}

export interface ResolveHarnessProfileOptions {
  /** Explicit override indicating an active `@farmslot/pi-extension` (`pi-farmslot-v1`) loaded by the launcher. */
  piExtensionActive?: boolean;
  /** Explicit version string for the active `@farmslot/pi-extension`. */
  piExtensionVersion?: string;
  /** Optional explicit harness profile id (`pi-farmslot-v1` or `pi-stock`) supplied by the launch adapter. */
  harnessProfileId?: string;
  /** Optional capability overrides declared by an active extension/adapter. */
  capabilities?: Partial<HarnessProfile['capabilities']>;
}

function readWorkspacePiExtensionVersion(): string {
  try {
    const raw = readFileSync(
      new URL('../../../../packages/pi-extension/package.json', import.meta.url),
      'utf8',
    );
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      typeof (parsed as Record<string, unknown>).version === 'string' &&
      ((parsed as Record<string, unknown>).version as string).trim().length > 0
    ) {
      return ((parsed as Record<string, unknown>).version as string).trim();
    }
  } catch {
    // Fall back when the workspace package manifest cannot be read.
  }
  return '0.1.0';
}

export const PI_FARMSLOT_EXTENSION_VERSION: string = readWorkspacePiExtensionVersion();

function cloneHarnessProfile(
  profile: HarnessProfile,
  definition?: RunnerDefinition,
): HarnessProfile {
  const builtInDescription = findBuiltInHarnessProfile(profile.id)?.description;
  const description = profile.description ?? builtInDescription;
  return {
    id: profile.id,
    runner: profile.runner,
    label: profile.label,
    ...(description !== undefined ? { description } : {}),
    ...(profile.extensionVersion !== undefined
      ? { extensionVersion: profile.extensionVersion }
      : {}),
    capabilities: {
      ...profile.capabilities,
      ...(definition ? { nativeChat: Boolean(definition.nativeTransport) } : {}),
    },
  };
}

function isPiFarmslotExtensionActive(opts: ResolveHarnessProfileOptions | undefined): boolean {
  const requestedId = normalizeHarnessProfileId(opts?.harnessProfileId);
  if (requestedId === PI_STOCK_HARNESS_PROFILE_ID) return false;
  if (isPiFarmslotHarnessProfileId(requestedId)) return true;
  return opts?.piExtensionActive === true;
}

/**
 * Resolve the deterministic harness capability snapshot for a runner from the
 * registry definition and any active launch-adapter extension state.
 * Never infers unwired capabilities from ambient environment variables.
 */
export function resolveHarnessProfile(
  runner: string | null | undefined,
  opts?: ResolveHarnessProfileOptions,
): HarnessProfile {
  const normalized = normalizeRunner(runner);
  const definition = isKnownRunner(normalized) ? getRunnerDefinition(normalized) : undefined;
  if (normalized === 'pi' && isPiFarmslotExtensionActive(opts)) {
    const profileId = PI_FARMSLOT_V1_HARNESS_PROFILE_ID;
    const builtIn = findBuiltInHarnessProfile(profileId);
    const version = opts?.piExtensionVersion?.trim() || PI_FARMSLOT_EXTENSION_VERSION;
    const supportsPlanMode = definition?.nativeChoices?.modes.includes('plan') ?? false;
    return {
      id: profileId,
      runner: 'pi',
      label: builtIn?.label ?? 'Pi (Farmslot v1)',
      ...(builtIn?.description ? { description: builtIn.description } : {}),
      extensionVersion: version,
      capabilities: {
        subagents: false,
        planMode: supportsPlanMode,
        compactionGuard: true,
        structuredTools: true,
        mcp: false,
        nativeChat: Boolean(definition?.nativeTransport),
        ...opts?.capabilities,
      },
    };
  }
  if (definition?.harnessProfile) {
    const cloned = cloneHarnessProfile(definition.harnessProfile, definition);
    return opts?.capabilities
      ? { ...cloned, capabilities: { ...cloned.capabilities, ...opts.capabilities } }
      : cloned;
  }
  return {
    id: `${normalized}-custom`,
    runner: normalized,
    label: normalized,
    capabilities: {
      subagents: false,
      planMode: false,
      compactionGuard: false,
      structuredTools: false,
      mcp: false,
      nativeChat: Boolean(definition?.nativeTransport),
      ...opts?.capabilities,
    },
  };
}

/** List built-in harness profiles for a specific runner (or across all runners when omitted). */
export function listHarnessProfiles(runner?: string | null): HarnessProfile[] {
  const profiles = runner?.trim()
    ? builtInHarnessProfilesForRunner(runner)
    : [...BUILT_IN_HARNESS_PROFILES];
  return profiles.map((profile) =>
    resolveHarnessProfile(profile.runner, { harnessProfileId: profile.id }),
  );
}

/**
 * Validate and resolve an explicit `harnessProfile` id requested by `run.create` or a session.
 * Rejects unknown profile ids and runner/profile mismatches fail-closed.
 */
export function resolveRequestedHarnessProfile(
  runner: string | null | undefined,
  requestedProfileId: string | null | undefined,
): { runner: string; profile: HarnessProfile } | undefined {
  if (requestedProfileId === undefined || requestedProfileId === null) return undefined;
  if (typeof requestedProfileId !== 'string' || !requestedProfileId.trim()) {
    throw new Error('harnessProfile must be a non-empty built-in harness profile id');
  }
  const builtIn = findBuiltInHarnessProfile(requestedProfileId);
  if (!builtIn) {
    const allowed = BUILT_IN_HARNESS_PROFILES.map((profile) => profile.id).join(', ');
    throw new Error(
      `Unknown harnessProfile '${requestedProfileId.trim()}'. Known profiles: ${allowed}`,
    );
  }
  const explicitRunner = runner?.trim() ? normalizeRunner(runner) : null;
  if (explicitRunner && explicitRunner !== builtIn.runner) {
    throw new Error(
      `harnessProfile '${builtIn.id}' requires runner '${builtIn.runner}', got '${explicitRunner}'`,
    );
  }
  return {
    runner: builtIn.runner,
    profile: resolveHarnessProfile(builtIn.runner, { harnessProfileId: builtIn.id }),
  };
}

/**
 * Runners with a strict per-account catalog and no static default model (such as Antigravity)
 * must resolve a concrete model for the selected account rather than falling back to another runner's default.
 */
export function runnerRequiresAccountResolvedModel(runnerId?: string | null): boolean {
  if (!isKnownRunner(runnerId)) return false;
  const def = getRunnerDefinition(runnerId);
  return (
    def.defaultModel === null &&
    Boolean(
      def.modelCatalog &&
      'nodeCommand' in def.modelCatalog &&
      def.modelCatalog.strictAccountCatalog,
    )
  );
}

export function runnerAppliesOwnSandbox(runnerId: string, tier?: SafetyTier): boolean {
  if (!isKnownRunner(runnerId)) return false;
  const def = getRunnerDefinition(runnerId);
  return def.ownSandboxTiers?.includes(tier ?? def.defaultSafetyTier) ?? false;
}

/**
 * Resolve the CLI flags a runner should launch with for a given tier. Falls
 * back to the runner's default tier when `tier` is omitted. Unknown runners
 * emit no flags — safer default than borrowing Claude's `--dangerously-*`.
 */
export function runnerFlagsForTier(runnerId: string, tier?: SafetyTier): string[] {
  if (!isKnownRunner(runnerId)) return [];
  const def = getRunnerDefinition(runnerId);
  const effective = tier ?? runnerDefaultSafetyTier(runnerId);
  return def.flagsByTier[effective] ?? [];
}

/**
 * Cross-runner compat check. Codex on a ChatGPT account rejects Anthropic
 * model names with HTTP 400, so `runCreate` calls this to fail fast on
 * obvious mismatches before slot allocation. `'unknown'` passes through —
 * it's a placeholder, not a real model name.
 */
export function runnerSupportsModel(
  runnerId: string | null | undefined,
  model: string | null | undefined,
): boolean {
  if (!model) return true;
  // A leading `-` or whitespace-only value is never a usable CLI argument, no
  // matter how permissive the runner's own `acceptsModel` is.
  if (!runnerArgumentValueIsSafe(model)) return false;
  return getRunnerDefinition(runnerId).acceptsModel(model);
}

/**
 * Why a slot on `machine` cannot run `model`: a per-node catalog lists the model
 * on other nodes but a fresh listing excludes it here. Stale or missing listings
 * cannot refuse execution.
 */
export function runnerModelNodeBlocker(
  runnerId: string,
  model: string,
  machine: string,
  transport: 'tmux' | 'native' = 'tmux',
): string | null {
  const definition = getRunnerDefinition(runnerId);
  const source = definition.modelCatalog;
  if (!source || !('nodeCommand' in source) || !model.trim() || model === 'unknown') return null;
  return nodeModelCatalogs.blocker(
    definition.id,
    source.resolveModel?.(model) ?? model,
    machine,
    transport,
  );
}

/** Placement hint from the last successful listing, including stale listings. */
export function runnerModelNodePreference(
  runnerId: string,
  model: string,
  machine: string,
): boolean {
  const definition = getRunnerDefinition(runnerId);
  const source = definition.modelCatalog;
  if (!source || !('nodeCommand' in source) || !model.trim() || model === 'unknown') return false;
  return (
    nodeModelCatalogs
      .listing(definition.id, machine)
      ?.includes(source.resolveModel?.(model) ?? model) ?? false
  );
}

export function runnerSupportsEffort(runnerId: string, model: string, effort?: string): boolean {
  if (effort === undefined || effort === 'auto') return true;
  return (
    runnerArgumentValueIsSafe(effort) &&
    (getRunnerDefinition(runnerId).acceptsEffort?.(model, effort) ?? false)
  );
}

/**
 * A model or effort value reaches the runner CLI as its own argv entry. Every
 * runner CLI parses a leading `-` as an option, so such a value silently
 * becomes a different flag, and an empty value makes the CLI consume whatever
 * follows as the model. Shell quoting stops the shell, not argv parsing, so
 * these have to be refused at the acceptance boundary instead.
 */
export class UnsafeRunnerArgumentError extends Error {
  override name = 'UnsafeRunnerArgumentError';
}

export function runnerArgumentValueIsSafe(value: string | null | undefined): boolean {
  if (value == null) return true;
  const trimmed = value.trim();
  return trimmed.length > 0 && !trimmed.startsWith('-');
}

export function assertSafeRunnerArgumentValue(
  kind: 'model' | 'effort' | 'sessionId' | 'sessionPath',
  value: string | null | undefined,
): void {
  if (runnerArgumentValueIsSafe(value)) return;
  throw new UnsafeRunnerArgumentError(
    `runner ${kind} ${JSON.stringify(value)} cannot be passed to a runner CLI: ` +
      `it must be non-empty and must not start with '-'`,
  );
}

export function isKnownRunner(runnerId?: string | null): boolean {
  if (!runnerId) return false;
  return Object.prototype.hasOwnProperty.call(KNOWN_RUNNERS, normalizeRunner(runnerId));
}

const SCRIPTED_INTERACTIVE_RUNNER: RunnerDefinition = {
  ...KNOWN_RUNNERS.scripted!,
  supportsInteractivePrompt: true,
  observabilityScope: 'event-driven',
  feedbackTiming: {
    launchMs: 50,
    inactivityMs: 5000,
    pollMs: 10,
    retryMs: 10,
    retryWindowMs: 5000,
  },
};

export function getRunnerDefinition(
  runnerId?: string | null,
  scripted?: ScriptedRunnerConfig,
): RunnerDefinition {
  const normalized = normalizeRunner(runnerId);
  if (
    normalized === 'scripted' &&
    scripted?.mode === 'scenario' &&
    scripted.scenario === 'late-ack'
  )
    return SCRIPTED_INTERACTIVE_RUNNER;
  const def = KNOWN_RUNNERS[normalized] ?? KNOWN_RUNNERS[DEFAULT_RUNNER];
  if (!def) throw new Error(`Unknown runner: ${runnerId}`);
  return def;
}

export function runnerSupportsInteractivePrompt(
  runnerId?: string | null,
  scripted?: ScriptedRunnerConfig,
): boolean {
  if (!isKnownRunner(runnerId)) return false;
  return getRunnerDefinition(runnerId, scripted).supportsInteractivePrompt;
}

export function runnerSupportsTmuxNudges(runnerId?: string | null): boolean {
  if (!isKnownRunner(runnerId)) return false;
  return getRunnerDefinition(runnerId).supportsTmuxNudges;
}

/** True when this runner declares native-only execution and cannot launch in tmux. */
export function runnerRequiresNativeTransport(runnerId?: string | null): boolean {
  if (!runnerId) return false;
  const normalized = normalizeRunner(runnerId);
  return isKnownRunner(normalized) && getRunnerDefinition(normalized).nativeOnly === true;
}

/** Native chat and farm workers launch through the runner's native adapter. */
export function assertRunnerTransport(runner: string, transport: 'tmux' | 'native'): void {
  if (transport === 'native') assertNativeRunner(runner);
  else if (getRunnerDefinition(runner).nativeOnly)
    throw new Error('This agent requires native transport');
}

export function assertNativeRunner(runner: string): void {
  if (!KNOWN_RUNNERS[runner]?.nativeTransport)
    throw new Error(`Runner has no native transport: ${runner}`);
}

export function runnerSupportsNativeTaskReuse(runnerId?: string | null): boolean {
  return (
    isKnownRunner(runnerId) &&
    Boolean(getRunnerDefinition(runnerId).nativeTransport) &&
    getRunnerDefinition(runnerId).sessionContinuation.native
  );
}

/** Support is declared once; runtime ownership and exact session checks still apply. */
export function runnerSupportsSessionContinuation(
  runnerId: string | null | undefined,
  transport: 'tmux' | 'native',
): boolean {
  if (!isKnownRunner(runnerId)) return false;
  const capability = getRunnerDefinition(runnerId).sessionContinuation;
  return transport === 'native' ? capability.native : capability.terminal !== null;
}

/** Interrupt an active turn using only the registered runner capability. */
export async function interruptRunnerTurn(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runnerId?: string | null,
): Promise<boolean> {
  if (!isKnownRunner(runnerId)) return false;
  const keys = getRunnerDefinition(runnerId).interruptKeys;
  if (keys.length === 0) return false;
  await execOnSlot(
    vars,
    tmuxShellSnippet(
      `send-keys -t ${shellQuote(target)} ${keys.map((key) => shellQuote(key)).join(' ')}`,
    ),
    { timeout: 5000 },
  );
  return true;
}

type HeadlessPrintMode = 'interactive' | 'headless' | 'unknown';
const UNRESOLVED_LAUNCH_VARIABLE = '\u0000';
type RunnerLaunchPaths = Partial<
  Pick<
    Awaited<ReturnType<typeof loadSlotVars>>,
    'claudePath' | 'cursorPath' | 'grokPath' | 'piPath'
  >
>;

function runnerArgvForShellSegment(
  runner: string,
  words: string[],
  vars?: RunnerLaunchPaths,
): string[] | null {
  const definition = getRunnerDefinition(runner);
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
    mode = argv
      .slice(0, argv.indexOf('--') < 0 ? undefined : argv.indexOf('--'))
      .some((arg) =>
        getRunnerDefinition(runner).headlessPrintFlags?.some(
          (flag) =>
            arg === flag ||
            (flag.startsWith('--') && arg.startsWith(`${flag}=`)) ||
            (flag.length === 2 && /^-[A-Za-z]{2,}$/u.test(arg) && arg.slice(1).includes(flag[1])),
        ),
      )
      ? 'headless'
      : 'interactive';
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
    } else if ('op' in token && ['>', '>>', '<', '>&', '<&', '<<<'].includes(token.op)) {
      redirectTarget = true;
    } else if (
      'op' in token &&
      ['&&', '||', ';', ';;', '|', '|&', '&', '(', ')'].includes(token.op)
    ) {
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

export function runnerNeedsPostLaunchPrompt(runnerId?: string | null): boolean {
  if (!isKnownRunner(runnerId)) return false;
  return getRunnerDefinition(runnerId).needsPostLaunchPrompt;
}

export function runnerResolvesPreTaskLaunchBlockers(runnerId?: string | null): boolean {
  if (!isKnownRunner(runnerId)) return false;
  return getRunnerDefinition(runnerId).resolvesPreTaskLaunchBlockers;
}

export function runnerContinueCommand(runnerId?: string | null): string | null {
  if (!isKnownRunner(runnerId)) return null;
  return getRunnerDefinition(runnerId).continueCommand;
}

export function runnerContextResetCommand(runnerId?: string | null): string | null {
  if (!isKnownRunner(runnerId)) return null;
  return getRunnerDefinition(runnerId).contextResetCommand;
}

export interface RetainedReviewerDeliveryPlan {
  kind: 'in-place' | 'cold-relaunch';
  resetContext: boolean;
}

/** COLD always replaces the process with a fresh session. WARM cannot reset or relaunch cold. */
export function retainedReviewerDeliveryPlan(
  runnerId: string,
  mode: 'warm' | 'cold',
  _loopNumber: number,
): RetainedReviewerDeliveryPlan {
  if (mode === 'cold') return { kind: 'cold-relaunch', resetContext: false };
  if (!runnerSupportsSessionContinuation(runnerId, 'tmux'))
    return { kind: 'cold-relaunch', resetContext: false };
  return { kind: 'in-place', resetContext: false };
}

export function runnerPersistsSessionFiles(runnerId?: string | null): boolean {
  // Unknown/custom runners are treated as non-session-backed by default so
  // dispatch does not scan ~/.claude|~/.codex for them or attach an unrelated
  // runnerSessionPath to the run. Known built-ins carry their registry flag.
  if (!isKnownRunner(runnerId)) return false;
  return getRunnerDefinition(runnerId).persistsSessionFiles;
}

export function runnerSessionArchiveKind(runnerId?: string | null): SessionArchiveCapability {
  if (!isKnownRunner(runnerId)) return 'none';
  return getRunnerDefinition(runnerId).sessionArchive;
}

export function runnerRetainedSessionHandoff(runnerId?: string | null): RetainedSessionHandoff {
  if (!isKnownRunner(runnerId)) return 'unsupported';
  return getRunnerDefinition(runnerId).retainedSessionHandoff;
}

export function runnerSessionReloadCapability(runnerId?: string | null): SessionReloadCapability {
  return runnerSupportsSessionContinuation(runnerId, 'tmux') ? 'with-prompt' : 'none';
}

/**
 * Whether this runner's persisted session resolves outside the working
 * directory it was recorded in. Fails closed: an unregistered runner is
 * `workspace`, so nothing carries a session on a capability nobody declared.
 */
export function runnerSessionPortability(runnerId?: string | null): SessionPortability {
  if (!isKnownRunner(runnerId)) return 'workspace';
  return getRunnerDefinition(runnerId).sessionPortability;
}

export function runnerProcessPattern(runnerId?: string | null): RegExp {
  if (!isKnownRunner(runnerId)) {
    const normalized = normalizeRunner(runnerId);
    return normalized ? new RegExp(normalized) : /^$/;
  }
  const matchers = getRunnerDefinition(runnerId).processMatchers;
  if (matchers.length === 0) return /^$/;
  return new RegExp(matchers.join('|'));
}

export function runnerProcessPatternSource(runnerId?: string | null): string {
  const normalized = normalizeRunner(runnerId);
  if (runnerId == null || runnerId === '') {
    // Broad fallback for unknown/legacy slots — callers should prefer an explicit runner
    // whenever available to avoid matching unrelated panes on mixed-runner machines.
    return [
      ...new Set(
        Object.values(KNOWN_RUNNERS)
          .flatMap((definition) => definition.processMatchers)
          .filter((matcher) => !UNSAFE_BROAD_PROCESS_MATCHERS.has(matcher.trim())),
      ),
    ].join('|');
  }
  if (!isKnownRunner(runnerId)) return normalized;
  const matchers = getRunnerDefinition(runnerId).processMatchers;
  return matchers.length > 0 ? matchers.join('|') : normalized;
}

export function runnerIdsSafeForUnattributedTermination(): string[] {
  return Object.values(KNOWN_RUNNERS)
    .filter(
      (definition) =>
        !definition.requiresExplicitTerminationIdentity && definition.processMatchers.length > 0,
    )
    .map((definition) => definition.id);
}

export function runnerIdsRequiringExplicitTerminationIdentity(): string[] {
  return Object.values(KNOWN_RUNNERS)
    .filter((definition) => definition.requiresExplicitTerminationIdentity)
    .map((definition) => definition.id);
}

/**
 * Runners whose process matchers hit a pane's foreground command. Only runners
 * that can be attributed without a recorded identity qualify, so a generic
 * `agent` binary never names Cursor. Callers treat more than one id as ambiguous.
 */
export function runnerIdsMatchingPaneCommand(command?: string | null): string[] {
  const value = command?.trim();
  if (!value) return [];
  return runnerIdsSafeForUnattributedTermination().filter((runnerId) =>
    runnerProcessPattern(runnerId).test(value),
  );
}

export function runnerLineLooksWaiting(line: string, runnerId?: string | null): boolean {
  const runner = normalizeRunner(runnerId);
  const value = line.trim();
  if (!value) return false;
  if (runner === 'claude') {
    return (
      value === '❯' ||
      value.startsWith('⏵⏵') ||
      value.endsWith('❯') ||
      (value.includes('Allow') && value.includes('?')) ||
      /^\d+\.\s/.test(value) ||
      /press enter to continue/i.test(value) ||
      /waiting for input/i.test(value)
    );
  }
  if (runner === 'codex' || runner === 'opencode') {
    return (
      value === '›' || value.startsWith('› ') || /continue|resume|waiting|press enter/i.test(value)
    );
  }
  if (runner === 'cursor') {
    return /continue|resume|waiting|press enter|send a message|type a message|plan, search, build anything/i.test(
      value,
    );
  }
  if (runner === 'grok') {
    if (/continue|resume|waiting|press enter|send a message|type a message/i.test(value)) {
      return true;
    }
    // Empty composer only. Grok echoes submitted task text after ❯ while still working;
    // treating that as "waiting for input" causes false monitor violations.
    const composerCore = value.replace(/[│┃]/g, '').trim();
    if (composerCore === '❯' || /^❯\s*$/.test(composerCore)) return true;
    if (/^❯\s+\S/.test(composerCore)) return false;
    return /(^|\s)❯\s*$/.test(composerCore);
  }
  return false;
}

export function grokPaneShowsColdStartSession(pane: string, runnerId?: string | null): boolean {
  if (normalizeRunner(runnerId) !== 'grok') return false;
  return readPaneStateFromCapture(pane, runnerId).launchBlocker === 'cold-start';
}

export function runnerPaneHasDeferredLaunchBlocker(
  pane: string,
  runnerId?: string | null,
  blocker: RunnerLaunchBlocker | null = detectRunnerLaunchBlocker(pane, runnerId),
): boolean {
  return blocker?.defer === true;
}

export function runnerPaneLooksIdle(lines: string[], runnerId?: string | null): boolean {
  // Cursor/Claude/Codex can render an input box with several trailing blank or
  // border lines after the actual placeholder. Inspect the last meaningful
  // content lines, not the last raw terminal rows, or post-launch prompt
  // delivery can miss a ready TUI and fail as "not stable".
  const fullPane = lines.join('\n');
  // Launch blockers (MCP init, session warmup, etc.) can live outside the composer tail.
  if (runnerPaneHasDeferredLaunchBlocker(fullPane, runnerId)) return false;
  const tail = lines
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-8);
  return tail.some((line) => runnerLineLooksWaiting(line, runnerId));
}

export function runnerPaneShowsWorkspaceTrustPrompt(
  pane: string,
  runnerId?: string | null,
): boolean {
  const runner = normalizeRunner(runnerId);
  const value = normalizeInstructionText(pane).toLowerCase();
  if (runner === 'cursor') {
    return (
      value.includes('[a] trust this workspace') &&
      value.includes('[q] quit') &&
      value.includes('use arrow keys to navigate')
    );
  }
  if (runner === 'claude') {
    return (
      value.includes('accessing workspace:') &&
      value.includes('is this a project you created or one you trust?') &&
      value.includes('no, exit') &&
      value.includes('yes, i trust this folder') &&
      value.includes('enter to confirm')
    );
  }
  return false;
}

function runnerPaneShowsGrokProjectDirectoryPrompt(
  pane: string,
  runnerId?: string | null,
): boolean {
  if (normalizeRunner(runnerId) !== 'grok') return false;
  const value = normalizeInstructionText(pane).toLowerCase();
  return (
    value.includes('run grok build in a project directory') &&
    value.includes('(current)') &&
    value.includes('enter:submit')
  );
}

export interface RunnerLaunchBlocker {
  kind:
    | 'workspace-trust'
    | 'project-directory'
    | 'hooks-review'
    | 'update-available'
    | 'auth-required'
    | 'mcp-init'
    | 'cold-start'
    | 'usage-limit';
  summary: string;
  autoAction:
    | 'cursor-trust-workspace'
    | 'claude-trust-workspace'
    | 'grok-select-current-project'
    | 'codex-refresh-hooks-and-trust'
    | 'codex-skip-update'
    | null;
  /** Wait for the blocker to clear instead of failing prompt delivery. */
  defer?: boolean;
}

/** The prompt was sent, but Farmslot could not prove whether the runner accepted it. */
export class PromptDeliveryUncertainError extends Error {
  override name = 'PromptDeliveryUncertainError';
}

export function runnerLaunchBlockerAutoActionKey(
  autoAction: RunnerLaunchBlocker['autoAction'],
  pane = '',
): string | null {
  if (autoAction === 'cursor-trust-workspace') return 'a';
  if (autoAction === 'claude-trust-workspace') return 'Down';
  if (autoAction === 'grok-select-current-project') return 'Enter';
  if (autoAction === 'codex-skip-update') return '2';
  if (autoAction === 'codex-refresh-hooks-and-trust') {
    for (const line of pane.split('\n')) {
      const match = normalizeInstructionText(line).match(/\b(\d+)\.\s*Trust all and continue\b/i);
      if (match) return match[1];
    }
  }
  return null;
}

/**
 * Authorize and deliver a trust-prompt confirmation from FRESH evidence only.
 * Captures the pane untruncated (a `tail -80` window is what hid the prompt
 * from the deterministic detector in the first place) and sends the keystroke
 * the detector derives from that capture — never a key inferred from an older
 * pane, which could confirm the wrong UI after a pane transition. `exec` runs a
 * tmux subcommand on the slot; injected so tests can pin target, key, and the
 * no-evidence-no-send rule.
 */
type LaunchBlockerCommand = (
  command: string,
) => Promise<{ exitCode: number; stdout: string; stderr?: string | undefined }>;

export async function resolveLaunchBlockerWithFreshEvidence(opts: {
  runnerId: string | null | undefined;
  target: string;
  logPrefix: string;
  exec: LaunchBlockerCommand;
  sendKeys: LaunchBlockerCommand;
  refreshCodexHooks?: () => Promise<void>;
  logNoFreshEvidence?: boolean;
}): Promise<{ outcome: 'sent'; key: string } | { outcome: 'no-fresh-evidence' }> {
  const fresh = await opts.exec(`capture-pane -p -t ${shellQuote(opts.target)} 2>/dev/null`);
  const runner = normalizeRunner(opts.runnerId);
  const blocker = detectRunnerLaunchBlocker(fresh.stdout, runner);
  const key = runnerLaunchBlockerAutoActionKey(blocker?.autoAction ?? null, fresh.stdout);
  if (!key) {
    if (opts.logNoFreshEvidence !== false) {
      console.log(
        `[${opts.logPrefix}] the fresh capture of ${opts.target} shows no actionable launch blocker; not sending`,
      );
    }
    return { outcome: 'no-fresh-evidence' };
  }
  if (blocker?.autoAction === 'codex-refresh-hooks-and-trust') {
    if (!opts.refreshCodexHooks) {
      console.log(
        `[${opts.logPrefix}] fresh Codex hooks-review prompt found in ${opts.target}, but no trusted hook refresh is available; not sending`,
      );
      return { outcome: 'no-fresh-evidence' };
    }
    await opts.refreshCodexHooks();
  }
  const keySequence =
    blocker?.autoAction === 'codex-refresh-hooks-and-trust' ||
    blocker?.autoAction === 'codex-skip-update' ||
    blocker?.autoAction === 'claude-trust-workspace'
      ? `${shellQuote(key)} ${shellQuote('Enter')}`
      : shellQuote(key);
  const sent = await opts.sendKeys(keySequence);
  if (sent.exitCode !== 0) {
    throw new Error(
      `Failed to apply trust confirmation ${key} in ${opts.target}: ${
        sent.stderr || sent.stdout || `exit ${sent.exitCode}`
      }`,
    );
  }
  console.log(
    `[${opts.logPrefix}] confirmed ${blocker?.kind ?? 'trust'} prompt in ${opts.target} with ${key} from fresh pane evidence`,
  );
  return { outcome: 'sent', key };
}

/** Capture the runner's pane and classify the launch blocker on it, if any. */
export async function readRunnerLaunchBlocker(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runnerId?: string | null,
): Promise<{ pane: string; blocker: RunnerLaunchBlocker | null }> {
  const pane = (
    await execOnSlot(vars, tmuxShellSnippet(`capture-pane -p -t ${shellQuote(target)} 2>/dev/null`))
  ).stdout;
  return { pane, blocker: detectRunnerLaunchBlocker(pane, runnerId) };
}

export function detectRunnerLaunchBlocker(
  pane: string,
  runnerId?: string | null,
): RunnerLaunchBlocker | null {
  const paneState = readPaneStateFromCapture(pane, runnerId);
  const runner = normalizeRunner(runnerId);
  switch (paneState.launchBlocker) {
    case 'workspace-trust':
      return {
        kind: 'workspace-trust',
        summary: `${runner === 'claude' ? 'Claude' : 'Cursor'} is waiting for workspace trust confirmation before the chat input is available.`,
        autoAction: runner === 'claude' ? 'claude-trust-workspace' : 'cursor-trust-workspace',
      };
    case 'project-directory':
      return {
        kind: 'project-directory',
        summary:
          'Grok is waiting for project-directory selection before the chat input is available.',
        autoAction: 'grok-select-current-project',
      };
    case 'hooks-review':
      return {
        kind: 'hooks-review',
        summary: 'Codex is waiting for repository hook review before the chat input is available.',
        autoAction: 'codex-refresh-hooks-and-trust',
      };
    case 'update-available':
      return {
        kind: 'update-available',
        summary: 'Codex is waiting for an update choice before the chat input is available.',
        autoAction: 'codex-skip-update',
      };
    case 'mcp-init':
      return {
        kind: 'mcp-init',
        summary: 'Runner is still initializing MCP integrations before the composer accepts input.',
        autoAction: null,
        defer: true,
      };
    case 'cold-start':
      return {
        kind: 'cold-start',
        summary: 'Runner session is still warming up before the composer accepts input.',
        autoAction: null,
        defer: true,
      };
    case 'usage-limit':
      return {
        kind: 'usage-limit',
        summary: `${runner} hit a usage/rate limit — the composer will not accept prompts until the limit resets.`,
        autoAction: null,
      };
    case 'auth-required':
      return {
        kind: 'auth-required',
        summary: `${runner} requires login/authentication before Farmslot can deliver the task prompt.`,
        autoAction: null,
      };
    default:
      break;
  }

  // Fallback when pane-state.sh is unavailable in unit tests or minimal captures.
  if (runnerPaneShowsWorkspaceTrustPrompt(pane, runnerId)) {
    return {
      kind: 'workspace-trust',
      summary: `${runner === 'claude' ? 'Claude' : 'Cursor'} is waiting for workspace trust confirmation before the chat input is available.`,
      autoAction: runner === 'claude' ? 'claude-trust-workspace' : 'cursor-trust-workspace',
    };
  }
  if (runnerPaneShowsGrokProjectDirectoryPrompt(pane, runnerId)) {
    return {
      kind: 'project-directory',
      summary:
        'Grok is waiting for project-directory selection before the chat input is available.',
      autoAction: 'grok-select-current-project',
    };
  }
  const lines = pane
    .split('\n')
    .map((line) => normalizeInstructionText(line).toLowerCase())
    .filter(Boolean);
  if (lines.some((line) => runnerLineShowsAuthBlocker(line))) {
    return {
      kind: 'auth-required',
      summary: `${runner} requires login/authentication before Farmslot can deliver the task prompt.`,
      autoAction: null,
    };
  }

  return null;
}

function runnerLineShowsAuthBlocker(line: string): boolean {
  // Optional MCP integrations can print warnings like
  // "The sentry MCP server is not logged in. Run codex mcp login sentry" while
  // the runner TUI itself is ready. Treat auth blockers line-by-line and ignore
  // MCP warnings so an unrelated "MCP failed" line elsewhere in the pane cannot
  // combine with an optional "mcp login" hint into a false runner-auth failure.
  if (/\bmcp\b/.test(line)) return false;
  return lineHasAuthBlockerPhrase(line);
}

async function writeRunnerLaunchBlockerSnapshot(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  relativePath: string,
  content: string,
): Promise<void> {
  const targetPath = path.posix.isAbsolute(relativePath)
    ? relativePath
    : `${vars.remoteRepo}/${relativePath}`;
  const payload = Buffer.from(content, 'utf-8').toString('base64');
  const script = [
    "python3 - <<'PY'",
    'from pathlib import Path',
    'import base64',
    `target = Path(${JSON.stringify(targetPath)})`,
    `target.parent.mkdir(parents=True, exist_ok=True)`,
    `target.write_bytes(base64.b64decode(${JSON.stringify(payload)}))`,
    'PY',
  ].join('\n');
  const result = await execOnSlot(vars, script);
  if (result.exitCode !== 0) {
    throw new Error(
      `Failed to write runner blocker snapshot ${targetPath}: ${result.stderr || result.stdout || `exit ${result.exitCode}`}`,
    );
  }
}

export function paneShowsBusyComposer(pane: string): boolean {
  return (
    /tab to queue message/i.test(pane) ||
    /Working \(/i.test(pane) ||
    /background terminal running/i.test(pane) ||
    // Claude mid-turn spinner — added 2026-05-21 after the mm-3 regression where the new
    // `· Composing…` marker (first appeared in the operator's most recent Claude version
    // upgrade) was not in the busy set, causing nudge send-keys to land while the runner was
    // still composing and Enter to be buffered. Matches spinner-prefixed forms across glyphs.
    /[·*•✶]\s*Composing[…\.]/i.test(pane)
  );
}

/**
 * ADR-032 Phase 3A: three-state read of the live composer. Only the LAST prompt-marker line (the
 * live composer) is inspected; transcript-history echoes above it are ignored. The hook-only send
 * loop uses this as a pre-send safety confirmation — never a send decision.
 *
 * - `'draft'`   — the composer holds text (busy/queued marker via {@link paneShowsBusyComposer}, or
 *                 a non-empty prompt line): a fresh type would concatenate onto it.
 * - `'empty'`   — a bare prompt (optionally trailed by a `ctx:N%` status Claude renders): safe to
 *                 type fresh.
 * - `'unknown'` — no prompt marker found at all: the composer state cannot be POSITIVELY
 *                 determined, so callers MUST hold rather than fresh-type into an unseen buffer
 *                 (fail-closed — a missing marker is not proof of an empty composer).
 */
export type ComposerDraftState = 'draft' | 'empty' | 'unknown';

function readPiComposer(pane: string): string | null {
  // Pi draws an unlabeled editor above its directory and context footer.
  // The cursor cell confirms which blank frame is live when scrollback also has rails.
  const rawLines = pane.trimEnd().split('\n');
  const lines = runnerPaneWithoutPromptSuggestion(pane).trimEnd().split('\n');
  const footer = lines.map((line) => /^\s*~?\//.test(line)).lastIndexOf(true);
  if (footer < 3 || !/(?:^|\s)(?:\d+(?:\.\d+)?%|\?)\/\d/.test(lines[footer + 1] ?? '')) return null;
  const bottom = lines[footer - 1]?.trimEnd();
  if (!bottom || !/^─{8,}$/.test(bottom)) return null;
  const candidates = lines
    .slice(0, footer - 1)
    .flatMap((line, index) => (line.trimEnd() === bottom ? [index] : []));
  const top = candidates.at(-1);
  if (top === undefined || top >= footer - 2) return null;
  const input = lines.slice(top + 1, footer - 1);
  if (candidates.length > 1 && !input.some((line) => line.trim().length > 0)) {
    // A shell command can draw the same rails in the preceding transcript.
    // Pi indents and wraps editor input. An unindented full-width rail cannot
    // be a draft row. Require the reverse-video caret in the nearest blank
    // frame before permitting input when earlier rails are ambiguous.
    const caret = rawLines[top + 1] ?? '';
    if (input.length !== 1 || !/^\s*\x1b\[(?:0;)?7m \x1b\[0m\s*$/.test(caret)) return null;
  }
  return input.join('\n').trim();
}

export function runnerPaneComposerDraftState(
  pane: string,
  runnerId?: string | null,
): ComposerDraftState {
  const composerPane = runnerPaneWithoutPromptSuggestion(pane);
  if (paneShowsBusyComposer(composerPane)) return 'draft';
  if (normalizeRunner(runnerId) === 'pi') {
    const input = readPiComposer(pane);
    return input === null ? 'unknown' : input ? 'draft' : 'empty';
  }
  const markers = normalizeRunner(runnerId) === 'codex' ? ['›', '❯'] : ['❯', '›'];
  const lines = composerPane
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!.trimStart();
    const marker = markers.find((m) => line.startsWith(m));
    if (!marker) continue;
    const rest = line.slice(marker.length).trim();
    // Strip only a TRAILING/standalone `ctx:N%` status (the suffix Claude renders on the composer
    // line). A bare prompt — nothing left after the strip — is empty. A draft that merely BEGINS
    // `ctx:N%` (e.g. an operator note) keeps its text and reads as a draft, not empty.
    const withoutStatus = rest.replace(/\s*ctx:\d+%\s*$/i, '').trim();
    return withoutStatus ? 'draft' : 'empty';
  }
  return 'unknown';
}

export function runnerPaneHasProgressAfterInstruction(pane: string, message: string): boolean {
  const needle = instructionNeedle(message);
  if (!needle) return false;
  const compactPane = normalizeInstructionText(pane);
  const idx = compactPane.lastIndexOf(needle);
  if (idx === -1) return false;
  const after = compactPane.slice(idx + needle.length);
  return (
    /\b(Working|Running|Reading|Explored|Edited|Editing|Ran|Starting session|Thinking|Thought|Turn completed|UserPromptSubmit hook|SessionStart hook|Effecting|Pollinating)\b/i.test(
      after,
    ) || /[•✔✖]\s/.test(after)
  );
}

function claudePaneShowsSubmittedInstruction(pane: string, message: string): boolean {
  const needle = instructionNeedle(message);
  if (!needle) return false;
  const compactPane = normalizeInstructionText(pane);
  const idx = compactPane.lastIndexOf(needle);
  if (idx === -1) return false;
  const after = compactPane.slice(idx + needle.length);

  // Claude terminal output is cosmetic and changes often. Do not parse spinner
  // labels as correctness signals. The only terminal distinction we need here is
  // whether the instruction left the live composer and entered transcript
  // history; completion is proven later by signal files/artifacts.
  return /(?:^|\s)❯(?:\s|$)/.test(after) || /\bctx:\d+%\b/i.test(after);
}

function grokComposerTail(pane: string): string {
  const lines = pane.split('\n');
  let start = 0;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*#\d+\s/.test(lines[i] ?? '')) {
      start = i + 1;
    }
  }
  return lines.slice(start).join('\n');
}

function grokPaneShowsSubmittedInstruction(pane: string, message: string): boolean {
  const needle = instructionNeedle(message);
  if (!needle) return false;
  if (runnerPaneHasDeferredLaunchBlocker(pane, 'grok')) return false;
  const compactPane = normalizeInstructionText(pane);
  if (
    !new RegExp(`#\\d+\\s+${needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i').test(compactPane)
  ) {
    return false;
  }
  if (runnerPaneHasProgressAfterInstruction(pane, message)) return true;
  return !runnerPaneHasPendingInstruction(grokComposerTail(pane), message, 'grok');
}

export function runnerPaneShowsSubmittedInstruction(
  pane: string,
  message: string,
  runnerId?: string | null,
): boolean {
  switch (normalizeRunner(runnerId)) {
    case 'claude':
      return claudePaneShowsSubmittedInstruction(pane, message);
    case 'grok':
      return grokPaneShowsSubmittedInstruction(pane, message);
    default:
      return false;
  }
}

/**
 * A busy Codex turn keeps its progress on screen while the prompt sits unsent in
 * the live composer, so progress with the prompt visible proves nothing there.
 */
function runnerPaneHoldsUnsentCodexPrompt(
  pane: string,
  message: string,
  runnerId?: string | null,
): boolean {
  return (
    normalizeRunner(runnerId) === 'codex' &&
    !runnerPaneHasQueuedInstruction(pane, message) &&
    runnerPaneHasBufferedInstruction(pane, message, runnerId)
  );
}

/** Pre-send duplicate guard — stricter than post-send acceptance for Grok MCP races. */
export function runnerPaneShowsPreSendDuplicateInstruction(
  pane: string,
  message: string,
  runnerId?: string | null,
): boolean {
  if (runnerPaneHoldsUnsentCodexPrompt(pane, message, runnerId)) return false;
  const runner = normalizeRunner(runnerId);
  if (runner === 'grok') {
    if (
      runnerPaneShowsCurrentInteractiveProgress(pane, runner) &&
      runnerPaneContainsInstruction(pane, message)
    ) {
      return true;
    }
    return false;
  }
  return (
    runnerPaneShowsCurrentInteractiveProgress(pane, runner) &&
    runnerPaneContainsInstruction(pane, message)
  );
}

function paneLineLooksShellPrompt(line: string): boolean {
  return /^[^\s@]+@[^\s]+\s+\S+\s+[%$#]\s*$/.test(line.trim());
}

export function runnerPaneShowsCurrentInteractiveProgress(
  pane: string,
  runnerId?: string | null,
): boolean {
  const runner = normalizeRunner(runnerId);
  if (runner !== 'cursor' && runner !== 'grok' && runner !== 'claude' && runner !== 'codex')
    return false;
  const tail = pane
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-12);
  let progressIndex = -1;
  for (let i = tail.length - 1; i >= 0; i--) {
    if (
      // Codex renders bullet-prefixed progress (`• Working (2m 02s • esc to interrupt)`,
      // `• Explored`, `• Ran …`) with an animated timer rather than the braille spinner,
      // so it shares claude's matcher. Without this, codex progress is never recognized as
      // "task already running" and the readiness gate falsely times out against the timer.
      (runner === 'claude' || runner === 'codex'
        ? /(?:[✻✢✽✶✷✸✹✺✼✣*•]\s*)?(Spinning|Running|Working|Reading|Thinking|Composing|Editing|Explored|Effecting|Pollinating)[…\.]?/i.test(
            tail[i] ?? '',
          ) ||
          (runner === 'claude' && /(?:[✻✢✽✶✷✸✹✺✼✣*•]\s*)?Churning[…\.]?/i.test(tail[i] ?? '')) ||
          /running in the background|esc to interrupt/i.test(tail[i] ?? '')
        : /[⠁-⣿⠀]+\s*(Reading|Composing|Working|Editing|Running|Starting session)\b(?:\s+\d+\s+tokens)?/i.test(
            tail[i] ?? '',
          )) ||
      /\b(Thinking|Thought)\b/i.test(tail[i] ?? '')
    ) {
      progressIndex = i;
      break;
    }
  }
  if (progressIndex === -1) return false;
  const afterProgress = tail.slice(progressIndex + 1);
  if (afterProgress.some((line) => paneLineLooksShellPrompt(line))) return false;
  const laterTuiPrompt =
    (runner === 'claude' || runner === 'codex') &&
    afterProgress.some((line) => runnerLineLooksWaiting(line, runner));
  if (laterTuiPrompt) {
    const progressLine = tail[progressIndex] ?? '';
    const hasLiveActivityMarker =
      /…|\.\.\.|esc to interrupt|running in the background|\(\s*\d+[smh]\b/i.test(progressLine);
    if (!hasLiveActivityMarker) return false;
  }
  return true;
}

export function runnerPaneShowsTaskAlreadyRunning(
  pane: string,
  message: string,
  marker: string,
  runnerId?: string | null,
): boolean {
  if (!runnerPaneShowsCurrentInteractiveProgress(pane, runnerId)) return false;
  if (runnerPaneHoldsUnsentCodexPrompt(pane, message, runnerId)) return false;
  const tail = paneTailText(pane, 80);
  return runnerPaneContainsInstruction(tail, message) || Boolean(marker && tail.includes(marker));
}

export function runnerPaneShowsPromptAccepted(
  pane: string,
  previousPane: string,
  message: string,
  marker: string,
  runnerId?: string | null,
): boolean {
  if (pane === previousPane) return false;
  if (
    !runnerPaneHoldsUnsentCodexPrompt(pane, message, runnerId) &&
    runnerPaneShowsCurrentInteractiveProgress(pane, runnerId) &&
    (runnerPaneContainsInstruction(pane, message) ||
      (marker && paneTailText(pane, 16).includes(marker)))
  ) {
    return true;
  }
  // Seeing the marker alone is not proof that the runner accepted the prompt:
  // Codex can echo the full instruction (including REVIEW.md/TASK.md) in
  // the live composer while the final Enter was swallowed. Treat that as not
  // accepted so sendRunnerPostLaunchPrompt sends a bare Enter and verifies
  // actual progress instead of leaving the run stuck at an idle prompt.
  if (runnerPaneHasQueuedInstruction(pane, message)) return true;
  if (runnerPaneHasBufferedInstruction(pane, message, runnerId)) return false;
  if (runnerPaneShowsSubmittedInstruction(pane, message, runnerId)) return true;
  if (runnerPaneHasProgressAfterInstruction(pane, message)) return true;
  if (marker && pane.includes(marker)) return !runnerPaneLooksIdle(pane.split('\n'), runnerId);
  return !runnerPaneLooksIdle(pane.split('\n'), runnerId);
}

export function runnerPaneHasPendingInstruction(
  pane: string,
  message: string,
  runnerId?: string | null,
): boolean {
  const needle = instructionNeedle(message);
  if (!needle) return false;
  const lines = pane
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const tail = lines.slice(-12).join(' ');
  const compactTail = normalizeInstructionText(tail);
  const idx = compactTail.lastIndexOf(needle);
  if (idx === -1) return false;
  const runner = normalizeRunner(runnerId);

  // Common model-driver failure: the instruction is visible at the live composer prompt,
  // but no response/progress marker appears after it. A later bare Enter submits it.
  if (runnerPaneHasProgressAfterInstruction(tail, message)) return false;

  if (runner === 'codex') {
    return /(^|\s)›\s/.test(compactTail) && /\bContext\s+\d+%|\bgpt-[\w.-]+\b/i.test(compactTail);
  }
  if (runner === 'cursor' || runner === 'grok') {
    if (runner === 'cursor') {
      return (
        /plan, search, build anything|composer\s+\d/i.test(compactTail) &&
        compactTail.includes(needle)
      );
    }
    return compactTail.includes(needle) && /(^|\s|[│┃])❯(?:\s|[│┃]|$)/.test(compactTail);
  }
  if (runner === 'claude') {
    if (claudePaneShowsSubmittedInstruction(pane, message)) return false;
    return (
      compactTail.includes(needle) && (compactTail.includes('❯') || /ctx:\d+%/i.test(compactTail))
    );
  }
  return false;
}

export function runnerPaneHasBufferedInstruction(
  pane: string,
  message: string,
  runnerId?: string | null,
): boolean {
  if (normalizeRunner(runnerId) === 'pi') {
    const input = readPiComposer(pane);
    return !!input && normalizeInstructionText(input) === normalizeInstructionText(message);
  }
  if (runnerPaneShowsSubmittedInstruction(pane, message, runnerId)) return false;
  if (runnerPaneHasPendingInstruction(pane, message, runnerId)) return true;
  if (normalizeRunner(runnerId) === 'claude') return false;
  return (
    runnerPaneContainsInstruction(pane, message) &&
    !runnerPaneHasProgressAfterInstruction(pane, message)
  );
}

export function runnerPromptSubmitKey(runnerId?: string | null): 'Enter' | 'C-m' {
  return getRunnerDefinition(runnerId).promptSubmitKey;
}

function paneTailText(pane: string, lines = 12): string {
  return pane.split('\n').slice(-lines).join('\n');
}

export function runnerPaneShouldSubmitExistingInstruction(
  pane: string,
  message: string,
  marker: string,
  runnerId?: string | null,
  options: { allowMarkerOnly?: boolean } = {},
): boolean {
  if (runnerPaneHasBufferedInstruction(pane, message, runnerId)) return true;
  if (
    options.allowMarkerOnly !== true ||
    !marker ||
    !paneTailText(pane).includes(marker) ||
    runnerPaneHasProgressAfterInstruction(pane, message)
  ) {
    return false;
  }
  return true;
}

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

type HookPendingDecision =
  | { kind: 'delivered' }
  | { kind: 'hook' }
  | { kind: 'native-deferred' }
  | { kind: 'fallback' };

async function resolvePendingInstructionObsFirst(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runner: string,
  message: string,
  sinceMs: number | null,
): Promise<HookPendingDecision> {
  const observability = getRunnerObservability(runner);
  if (!observability) return { kind: 'fallback' };
  if (sinceMs == null) return { kind: 'fallback' };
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
    // Hook acceptance can be stale relative to a live composer, so it still needs pane proof.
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

type HookBusyDecision = { kind: 'hook'; busy: boolean } | { kind: 'fallback' };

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
  const hasPending =
    delivery.kind === 'hook'
      ? runnerPaneHasPendingInstruction(pane, message, runner)
      : runnerPaneHasPendingInstruction(pane, message, runner);
  if (hasPending) {
    const submitted = await submitRunnerInstruction(
      vars,
      target,
      runner,
      message,
      logPrefix,
      'submit-existing',
    );
    if (submitted === 'ok') return true;
    // A stuck buffer must NOT be retyped over — the text would concatenate.
    if (submitted === 'stuck') return false;
    // Pending evidence was stale — nothing is actually buffered; type it below.
  } else if (runnerPaneContainsInstruction(pane, message)) {
    if (!runnerPaneHasProgressAfterInstruction(pane, message)) {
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
    // Transcript text is not delivery evidence for this send generation. Fix
    // passes intentionally reuse the same task path with new file contents;
    // treating an earlier turn as current acceptance strands the new feedback.
    // Exact runner-native evidence above may deduplicate. Otherwise retype.
  }
  await recordRunnerObservabilityAgreement(vars, target, runner, pane, logPrefix);
  return (await submitRunnerInstruction(vars, target, runner, message, logPrefix, 'send')) === 'ok';
}

async function runnerLooksIdleObsFirst(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runner: string,
  pane: string,
): Promise<boolean> {
  const paneIdle = runnerPaneLooksIdle(pane.split('\n'), runner);
  const reading = await readRunnerActivityFromObservability(vars, target, runner);
  return selectIdleFromObservabilityAndPane(reading, paneIdle).idle;
}

async function waitForRunnerPromptSendReady(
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
  if (
    promptAcceptedSinceMs != null &&
    opts.retainedSession &&
    observability?.promptAcceptedInSession
  ) {
    try {
      const nativeReading = await observability.promptAcceptedInSession(
        vars,
        target,
        opts.retainedSession.sessionId,
        opts.retainedSession.sessionPath,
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
  }
  const paneId = usesNativePromptAcceptance ? null : await resolveTmuxPaneId(vars, target);
  const handoff = await probeRunnerHandoffAck(vars, target, message, sinceMs, {
    paneId,
    launchAckSignalPath: opts.launchAckSignalPath,
    launchAckBaseline: opts.launchAckBaseline,
    requirePromptDigest: opts.requirePromptDigest,
    acceptExistingLaunchAck: opts.acceptExistingLaunchAck,
    preferHooks: !usesNativePromptAcceptance,
  });
  if (handoff.accepted) {
    return handoff;
  }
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
    if (!isObservabilityReadingAuthoritative(reading) || reading.value !== true) {
      return { accepted: false, reason: 'runner prompt acceptance not observed' };
    }
    const exactPromptAccepted =
      reading.exactPromptMatch === true &&
      reading.confidence === 'high' &&
      (reading.source === 'signal' || reading.source === 'hook');
    if (opts.requirePromptDigest && !exactPromptAccepted) {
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
      // Native providers can fall back to an exact hook digest for delivery,
      // but hook timestamps are not native turn ids and cannot lease work.
      ...(reading.turnToken && (!usesNativePromptAcceptance || nativeSignal)
        ? { turnToken: reading.turnToken }
        : {}),
    };
  } catch (error) {
    console.warn(
      `[runner-observability] promptAccepted read failed for ${vars.slotId}: ${(error as Error).message}`,
    );
    return { accepted: false, reason: 'runner prompt acceptance probe failed' };
  }
}

/**
 * Slack applied to a delivery-acceptance cutoff so evidence a runner recorded a
 * moment before we sampled the clock still counts for that send. Applied within
 * one timebase at a time: the gateway clock for `sentAtMs`, the provider clock
 * for a native `promptAcceptanceBaselineMs`. Never mix the two — the provider
 * baseline can come from the slot's clock, and lowering it with a gateway
 * timestamp lets cross-node skew admit an older identical prompt as proof.
 */
const PROMPT_ACCEPTANCE_CLOCK_TOLERANCE_MS = 500;

async function runnerShowsPromptDeliveryAccepted(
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
  // The provider baseline is sampled just before the send, so a runner that
  // records turn start a few ms earlier would have its exact native evidence
  // rejected as "too old". Relax the cutoff inside the provider's own timebase.
  const promptAcceptanceBaselineMs =
    opts.promptAcceptanceBaselineMs == null
      ? opts.promptAcceptanceBaselineMs
      : opts.promptAcceptanceBaselineMs - PROMPT_ACCEPTANCE_CLOCK_TOLERANCE_MS;
  const handoff = await runnerHasDurablePromptHandoff(vars, target, runner, message, sinceMs, {
    ...opts,
    promptAcceptanceBaselineMs,
  });
  if (handoff.accepted) {
    return true;
  }
  // Digest-required callers (review/fix delivery) explicitly opted into the
  // runner capability contract. Cosmetic pane output is not acceptance: an
  // unsubmitted Claude composer can contain both the full prompt and a later
  // `❯` status line. Keep pane fallback only for callers that did not request
  // exact runner acknowledgement.
  if (opts.requirePromptDigest) return false;
  return runnerPaneShowsPromptAccepted(postPane, previousPane, message, marker, runner);
}

async function resolveBusyComposerObsFirst(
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

async function recordRunnerObservabilityAgreement(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runner: string,
  pane: string,
  logPrefix: string,
): Promise<void> {
  const def = getRunnerDefinition(runner);
  if (def.observabilityScope !== 'event-driven') return;
  const observability = getRunnerObservability(runner);
  if (!observability) return;
  const paneBusy = paneShowsBusyComposer(pane);
  let reading: ObservabilityReading<RunnerActivity> | null = null;
  try {
    reading = await observability.getActivity(vars, target);
  } catch (error) {
    console.warn(
      `[runner-observability] activity read failed for ${vars.slotId}: ${(error as Error).message}`,
    );
  }
  logRunnerObservabilityAgreement(
    buildRunnerObservabilityAgreementEntry({
      slotId: vars.slotId,
      runner,
      target,
      logPrefix,
      paneBusy,
      reading,
      // Flag-off telemetry: this path is only reached by the pane-fallback (Phase 2) loop.
      paneRetired: false,
      timestamp: Date.now(),
    }),
  );
}

/**
 * Run context that lets a degraded hold reach the ADR-031 intelligence-action audit. `emit` is
 * optional: the audit record is persisted to disk regardless — `emit` only broadcasts the
 * degraded-audit flag flip to the UI, so background callers without an event channel still get the
 * persisted audit (the finding's requirement) by passing `runId` alone.
 */
export interface RunnerSendRecoveryContext {
  runId: string;
  emit?: (event: string, payload: unknown) => void;
}

/**
 * ADR-032 Phase 3A per-decision degraded record. Under the pane-retirement flag, every time the
 * hook-only loop resolves a degraded (unknown/absent/stale) decision, capture the pane ONCE for
 * the inverted agreement log (counterfactual: what the pane predicate would have said) using the
 * reading already in hand — do NOT re-read the signals, or a recovered/later-successful send would
 * lose the original degraded event. The pane read here is shadow logging, not a decision input.
 *
 * `degraded` names which signal actually lapsed: an `activity` read (busy/idle) or the `pending`
 * read (composer digest). The pending case logs the PROMPT reading — logging the healthy activity
 * read instead would resolve a non-null `hookBusy` and drop the `wouldConsultPane` soak count.
 */
async function recordObservabilityDegradedDecision(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runner: string,
  degraded:
    | { signal: 'activity'; reading: ObservabilityReading<RunnerActivity> | null }
    | { signal: 'pending'; reading: ObservabilityReading<boolean> | null },
  logPrefix: string,
): Promise<void> {
  const def = getRunnerDefinition(runner);
  if (def.observabilityScope !== 'event-driven') return;
  const pane = await captureTmuxPane(vars, target);
  const paneBusy = paneShowsBusyComposer(pane);
  logRunnerObservabilityAgreement(
    degraded.signal === 'pending'
      ? buildPendingDegradedAgreementEntry({
          slotId: vars.slotId,
          runner,
          target,
          logPrefix,
          paneBusy,
          promptReading: degraded.reading,
          timestamp: Date.now(),
        })
      : buildRunnerObservabilityAgreementEntry({
          slotId: vars.slotId,
          runner,
          target,
          logPrefix,
          paneBusy,
          reading: degraded.reading,
          paneRetired: true,
          timestamp: Date.now(),
        }),
  );
}

/**
 * ADR-032 Phase 3A terminal degraded record. When the hook-only send holds through its whole
 * window, emit the ADR-031 deterministic-recovery "hold-send" action. It is always logged for the
 * human trace and, when a run context is available, persisted through the intelligence-action
 * audit so the soak review and the run timeline both see the hold (not just `console.warn`).
 */
async function emitObservabilityDegradedRecovery(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runner: string,
  logPrefix: string,
  recovery?: RunnerSendRecoveryContext,
  cause: 'hook-lapse' | 'composer-draft' = 'hook-lapse',
): Promise<void> {
  const now = Date.now();
  // A composer-draft hold is a HEALTHY-hook hold (foreign/unverifiable composer text), not a hook
  // lapse — give it its own reason + audit patternId so the soak review does not miscount it as a
  // hook degradation (Finding #5).
  const composerDraft = cause === 'composer-draft';
  const action = buildObservabilityDegradedRecovery({
    slotId: vars.slotId,
    runner,
    target,
    now,
    ...(composerDraft
      ? {
          reason:
            'composer-draft-detected: live composer holds foreign/unverifiable draft text under pane-retired flag; holding send to avoid concatenation',
        }
      : {}),
  });
  logObservabilityDegradedRecovery(action, logPrefix);
  if (recovery) {
    // writeAuditRecord swallows its own IO errors and flips the run's degraded-audit flag, so a
    // failed write does not throw here and does not block the send loop's completion.
    await writeAuditRecord(
      buildObservabilityDegradedIntelligenceAction({
        runId: recovery.runId,
        now,
        runner,
        target,
        reason: action.reason,
        patternId: composerDraft ? 'composer-draft-hold' : 'observability-degraded-hold',
      }),
      { runId: recovery.runId, emit: recovery.emit ?? (() => undefined), now: new Date(now) },
    );
  }
}

async function captureTmuxPane(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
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

type SubmitInstructionOutcome = 'ok' | 'not-buffered' | 'stuck';

/**
 * Per-send record of whether the composer was actually touched.
 *
 * Callers cannot infer this from a `false` return: the sender also returns false when it
 * holds the whole window without typing (hook lapse, foreign composer draft, runner
 * busy), and a caller that counts those as delivery attempts exhausts its retry budget
 * without the worker ever seeing the message.
 *
 * This is AsyncLocalStorage rather than a module-level flag because the gateway sends to
 * many slots concurrently: a shared variable would let a touch on one slot mark another
 * slot's send as delivered, and the misattribution runs both ways. Callers that do not
 * go through sendRunnerInstructionWithOutcome have no store, so marking is a no-op for
 * them rather than corrupting someone else's record.
 *
 * Scope: this reports typing done by submitRunnerInstruction in 'send' mode, which is
 * every typing path reachable from sendRunnerInstructionSafely. It is not a general
 * "composer was touched" signal — sendRunnerPostLaunchPrompt types directly and does not
 * report here, and 'submit-existing' deliberately does not mark, since pressing submit on
 * already-buffered text adds no copy.
 */
const composerTouchStore = new AsyncLocalStorage<{ touched: boolean }>();
const PROMPT_TYPE_FAILURE_EXIT_CODE = 85;
export type RunnerPromptMutation = () => void | Promise<void>;

const promptMutationStore = new AsyncLocalStorage<{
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
  exec: typeof execOnSlot = execOnSlot,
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
    await import('./session-process.js');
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
  // Only the caller may retry, by entering this guard again.
  const hostGuard = buildRunnerInputHostGuardCommand(
    paneId!,
    panePid!,
    runner,
    PROMPT_TYPE_FAILURE_EXIT_CODE,
  );
  return exec(vars, `${hostGuard}\n${await command(paneId!)}`, { noRetry: true });
}

function runnerKeysCommand(paneId: string, keys: string): string {
  return tmuxShellSnippet(`send-keys -t ${shellQuote(paneId)} ${keys} 2>/dev/null`);
}

export function execRunnerKeys(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runner: string,
  keys: string,
  exec: typeof execOnSlot = execOnSlot,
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
async function pasteRunnerPromptInput(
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
        // These callbacks run inside the resolved pane's existing paste queue. Another send
        // must not take its clock boundary or type while this receipt is still pending.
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
          confirmed = await sendRunnerInstructionSafely(
            vars,
            target,
            runner,
            message,
            'runner-submission',
            options.timeoutMs ?? 2000,
            { observeOnly: true, acceptanceSinceMs: sinceMs, retainedSession },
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

async function submitRunnerInstruction(
  vars: SlotVars,
  target: string,
  runner: string,
  message: string,
  logPrefix: string,
  mode: 'send' | 'submit-existing',
  retainedSession?: { sessionId: string; sessionPath: string },
): Promise<SubmitInstructionOutcome> {
  if (mode === 'submit-existing') {
    const pane = await captureTmuxPane(vars, target);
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

/**
 * ADR-032 Phase 3 hook-only send loop. Reached only when {@link isRunnerPaneRetired} is true.
 * The decision to send/hold uses hook readings ONLY — the pane predicates
 * (`paneShowsBusyComposer` / `runnerPaneHasPendingInstruction` / `runnerPaneLooksIdle`) are
 * never consulted for the decision. Degraded readings (hook `unknown`/absent/stale) resolve to
 * busy: the send holds, and on timeout an ADR-031 deterministic recovery + attention is emitted
 * instead of falling back to the pane. Post-send delivery verification inside
 * {@link submitRunnerInstruction} still reads the pane, which is confirmation, not a decision.
 */
async function sendRunnerInstructionHookOnly(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runner: string,
  message: string,
  logPrefix: string,
  effectiveTimeoutMs: number,
  loopStartMs: number,
  promptAcceptedSinceMs: number,
  recovery?: RunnerSendRecoveryContext,
  retainedSession?: { sessionId: string; sessionPath: string },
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
    // Idempotent re-nudge: a high-confidence digest match means this exact message already
    // landed — don't duplicate the send.
    let promptReading: ObservabilityReading<boolean> | null = null;
    try {
      promptReading = await observability.promptAccepted(
        vars,
        target,
        runnerPromptDigest(message),
        promptAcceptedSinceMs,
        // Pane-retired path: absent hooks must resolve non-authoritative (degrade/hold), not a
        // fabricated medium-`false` that would fresh-send into a blind composer.
        true,
        message,
      );
    } catch (error) {
      console.warn(
        `[runner-observability] promptAccepted read failed for ${vars.slotId}: ${(error as Error).message}`,
      );
    }
    if (promptReading?.value === true && promptReading.confidence === 'high') {
      if (!retainedSession || runner !== 'pi') return true;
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
      )
        return true;
      // A hook in a different session is not evidence about this instruction.
      promptReading = null;
    }

    let activity = await readRunnerActivityFromObservability(vars, target, runner);
    if (
      retainedSession &&
      (!activity ||
        activity.value === 'unknown' ||
        activity.sessionId !== retainedSession.sessionId)
    ) {
      const sessionState = await observability.getSessionDeliveryState(
        vars,
        target,
        retainedSession.sessionId,
        retainedSession.sessionPath,
      );
      activity =
        sessionState?.confidence === 'high' && sessionState.value !== 'unknown'
          ? {
              value: sessionState.value === 'idle' ? 'idle' : 'tool-running',
              source: sessionState.source,
              confidence: sessionState.confidence,
              observedAt: sessionState.observedAt,
              sessionId: retainedSession.sessionId,
            }
          : null;
    }
    const idleDecision = selectIdleFromObservabilityAndPane(activity, false, true);
    if (idleDecision.degraded) {
      sawHookDegraded = true;
      await recordObservabilityDegradedDecision(
        vars,
        target,
        runner,
        { signal: 'activity', reading: activity },
        logPrefix,
      );
      await new Promise((resolve) => setTimeout(resolve, 1500));
      continue;
    }
    if (!idleDecision.idle) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      continue;
    }

    // Hook-authoritative idle. Before fresh-typing, consult the pending selector: an
    // authoritative not-accepted reading means the digest may already sit buffered in the
    // composer, so a fresh type would concatenate. A degraded pending reading has no proof the
    // composer is empty either — hold rather than risk a blind concat.
    const pendingDecision = selectPendingFromObservabilityAndPane(promptReading, false, true);
    if (pendingDecision.degraded) {
      sawHookDegraded = true;
      // Log the PENDING reading that lapsed — not the healthy activity read — or the soak metric
      // resolves a non-null hookBusy off the activity and drops this decision's wouldConsultPane.
      await recordObservabilityDegradedDecision(
        vars,
        target,
        runner,
        { signal: 'pending', reading: promptReading },
        logPrefix,
      );
      await new Promise((resolve) => setTimeout(resolve, 1500));
      continue;
    }
    if (pendingDecision.pending) {
      // Try to submit the buffered instruction first. submitRunnerInstruction verifies the
      // composer buffer INTERNALLY (confirmation, not a decision): it returns 'not-buffered'
      // when the composer is actually empty — proving it is safe to type fresh — and refuses
      // to retype over a 'stuck' buffer.
      const submitted = await submitRunnerInstruction(
        vars,
        target,
        runner,
        message,
        logPrefix,
        'submit-existing',
        runner === 'pi' ? retainedSession : undefined,
      );
      if (submitted === 'ok') return true;
      if (submitted === 'stuck') return false;
      // 'not-buffered' → OUR message is not buffered → fall through to the foreign-draft guard.
    }
    // Reaching here means our instruction is NOT buffered (submit-existing proved 'not-buffered',
    // or the hook read authoritative-accepted so nothing of ours is pending). Before typing fresh,
    // confirm the live composer is EMPTY: foreign draft text — an operator keystroke, another
    // instruction — that the hook signal cannot see would otherwise concatenate with the typed
    // message. This pane read is a pre-send safety confirmation, not a send decision; hold and let
    // the degraded window own it rather than risk a blind concat.
    const preSendPane = await captureTmuxPane(vars, target, 40, true);
    const composerState = runnerPaneComposerDraftState(preSendPane, runner);
    if (composerState !== 'empty') {
      // 'draft' → foreign text a fresh type would concatenate onto. 'unknown' → no prompt marker,
      // so the composer state cannot be POSITIVELY confirmed empty — fail-closed and hold rather
      // than fresh-type into an unseen buffer. This is a healthy-hook composer hold, NOT a hook
      // lapse, so it records its own audit cause (Finding #5).
      sawComposerHold = true;
      console.warn(
        `[${logPrefix}] hook-only send held: live composer state '${composerState}' in ${target}; not typing to avoid concatenation`,
      );
      await new Promise((resolve) => setTimeout(resolve, 1500));
      continue;
    }
    // Composer proven empty (or nothing was pending) → type fresh.
    return (
      (await submitRunnerInstruction(
        vars,
        target,
        runner,
        message,
        logPrefix,
        'send',
        retainedSession,
      )) === 'ok'
    );
  }
  if (sawHookDegraded) {
    // Hook lapse held the window: emit the ADR-031 deterministic recovery + audit as a hook lapse.
    await emitObservabilityDegradedRecovery(
      vars,
      target,
      runner,
      logPrefix,
      recovery,
      'hook-lapse',
    );
  } else if (sawComposerHold) {
    // Healthy hook, but a foreign/unverifiable composer draft held the send the whole window.
    // Record it as a composer-draft hold — distinct evidence from a hook lapse (Finding #5).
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

/**
 * Outcome of one instruction send, distinguishing a hold that never reached the composer
 * from text that landed but was never confirmed submitted.
 */
export type RunnerInstructionOutcome = 'sent' | 'typed-unconfirmed' | 'held-untouched';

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
    retainedSession?: { sessionId: string; sessionPath: string };
  } = {},
): Promise<boolean> {
  if (!opts.observeOnly) await ensureWorkerContinuationReady(vars.slotId);
  const runner = normalizeRunner(runnerId);
  const def = getRunnerDefinition(runner);
  const effectiveTimeoutMs = timeoutMs ?? resolveSafeSendTimeoutMs(runner);
  const loopStartMs = Date.now();
  if (opts.observeOnly) {
    if (!Number.isSafeInteger(opts.acceptanceSinceMs) || opts.acceptanceSinceMs! < 0)
      throw new Error('Launch observation requires a prompt acceptance boundary');
    const observability = getRunnerObservability(runner);
    if (!observability) return false;
    do {
      const reading = await readRunnerPromptAcceptance(
        observability,
        vars,
        target,
        message,
        opts.acceptanceSinceMs!,
        opts.retainedSession,
      );
      if (
        reading?.value === true &&
        (reading.source === 'hook' || reading.source === 'signal') &&
        reading.confidence === 'high' &&
        reading.exactPromptMatch === true &&
        reading.observedAt >= opts.acceptanceSinceMs!
      )
        return true;
      const remaining = loopStartMs + effectiveTimeoutMs - Date.now();
      if (remaining <= 0) break;
      await new Promise((resolve) => setTimeout(resolve, Math.min(500, remaining)));
    } while (Date.now() < loopStartMs + effectiveTimeoutMs);
    return false;
  }
  // Hook digests are correlation-safe across a bounded retry window. Native
  // exact-text history is not: an identical operator nudge may be intentional,
  // so only a native acceptance from this send call can suppress it.
  const hookPromptAcceptedSinceMs =
    opts.acceptanceSinceMs ?? computePromptAcceptedSinceMs(loopStartMs, effectiveTimeoutMs);
  const promptAcceptedSinceMs = await captureRunnerPromptAcceptanceBaseline(
    vars,
    target,
    runner,
    hookPromptAcceptedSinceMs,
  );
  let retainedSession = opts.retainedSession;
  if (retainedSession && def.supportsExactSessionDelivery) {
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
        return false;
      }
    }
  }
  if (retainedSession && def.supportsExactSessionDelivery && !isRunnerPaneRetired(runner)) {
    const observability = getRunnerObservability(runner);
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
      return false;
    }
  }
  // ADR-032 Phase 3: hook-capable runners that don't need the busy-composer poll (Claude) resolve
  // the decision from hooks only. Runners that require the poll (Codex) take the pane-fallback path
  // below.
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
      retainedSession,
    );
  }
  // Skip the busy-composer poll iff the runner doesn't require it AND the caller didn't opt
  // in. Most call sites send into an idle prompt where the registry default (Claude: false,
  // codex: true) is correct. The branch-affinity nudge flow targets a Claude session that may
  // be mid-tool-use, where send-keys gets queued or eaten unless we wait for the busy marker
  // to clear — it passes `forceBusyPoll: true` to override the per-runner default.
  if (!def.requiresBusyComposerPoll && !opts.forceBusyPoll) {
    const pendingObs = await resolvePendingInstructionObsFirst(
      vars,
      target,
      runner,
      message,
      promptAcceptedSinceMs,
    );
    if (pendingObs.kind === 'delivered') return true;
    if (pendingObs.kind === 'hook') {
      // An authoritative not-accepted reading only means the runner never saw
      // the digest — it does NOT prove text is buffered in the composer. An
      // Enter on an empty composer reports success while the instruction was
      // never typed, so require pane evidence before submit-existing.
      const pane = await captureTmuxPane(vars, target);
      if (runnerPaneHasPendingInstruction(pane, message, runner)) {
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
    if (pendingObs.kind === 'fallback') {
      const pane = await captureTmuxPane(vars, target);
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
  }
  const deadline = loopStartMs + effectiveTimeoutMs;
  // Native history providers can scan bounded log files. Probe once while
  // the composer remains busy; sendRunnerInstructionWhenPaneClear performs
  // the required final native recheck immediately before any fresh send.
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
      if (pane == null) pane = await captureTmuxPane(vars, target);
      return pane;
    };

    if (pendingObs.kind === 'hook') {
      // Same pane-evidence rule as the fast path; with nothing buffered, fall
      // through to the busy-aware delivery below instead of a blind Enter.
      const captured = await ensurePane();
      if (runnerPaneHasPendingInstruction(captured, message, runner)) {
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
    } else if (pendingObs.kind === 'fallback') {
      const captured = await ensurePane();
      const hasPending = runnerPaneHasPendingInstruction(captured, message, runner);
      if (hasPending) {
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
    }

    const busyObs = await resolveBusyComposerObsFirst(vars, target, runner);
    if (busyObs.kind === 'hook') {
      if (!busyObs.busy) {
        const captured = await ensurePane();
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
  const timeoutPane = await captureTmuxPane(vars, target);
  await recordRunnerObservabilityAgreement(vars, target, runner, timeoutPane, logPrefix);
  console.warn(
    `[${logPrefix}] runner ${runner} stayed busy; skipped sending duplicate/queued prompt to ${target}`,
  );
  return false;
}

const DISPATCH_PROMPT_FILE = 'DISPATCH-PROMPT.md';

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
 * acknowledgements against it. Only dispatch materializes a file-backed prompt's file: recovery
 * derives the same text and changes nothing on the slot.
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

export async function sendRunnerPostLaunchPrompt(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runnerId: string,
  message: string,
  marker: string,
  logPrefix: string,
  opts: {
    readyTimeoutMs?: number;
    stabilityPolls?: number;
    pollIntervalMs?: number;
    verifyWaitMs?: number;
    maxAttempts?: number;
    blockerSnapshotPath?: string;
    signalPath?: string;
    launchAckSignalPath?: string;
    launchAckBaseline?: LaunchAckSignalSnapshot | null;
    promptAcceptanceBaselineMs?: number | null;
    requirePromptDigest?: boolean;
    acceptExistingLaunchAck?: boolean;
    softAcceptOnHandoffAck?: boolean;
    handoffAckSinceMs?: number;
    /** Bound provider subscription label for typed usage-limit errors. */
    providerAccountLabel?: string | null;
    /** Project runtime dir used to rebuild Codex's isolated trusted hook config. */
    runtimeDir?: string;
  } = {},
): Promise<void> {
  await ensureWorkerContinuationReady(vars.slotId);
  const runner = normalizeRunner(runnerId);
  const readyTimeoutMs = opts.readyTimeoutMs ?? 30_000;
  const stabilityPolls = opts.stabilityPolls ?? 3;
  const pollIntervalMs = opts.pollIntervalMs ?? 1500;
  const verifyWaitMs = opts.verifyWaitMs ?? 2000;
  const maxAttempts = opts.maxAttempts ?? 3;
  const softAcceptOnHandoffAck = opts.softAcceptOnHandoffAck !== false;
  const handoffAckSinceMs = opts.handoffAckSinceMs ?? Date.now();
  const promptAcceptanceBaselineMs =
    opts.promptAcceptanceBaselineMs !== undefined
      ? opts.promptAcceptanceBaselineMs
      : await captureRunnerPromptAcceptanceBaseline(vars, target, runner, handoffAckSinceMs);
  const requirePromptDigest =
    opts.requirePromptDigest === true ||
    getRunnerObservability(runner)?.promptAcceptanceMode !== undefined;
  const launchAckBaseline =
    opts.launchAckBaseline !== undefined
      ? opts.launchAckBaseline
      : opts.launchAckSignalPath
        ? await readLaunchAckSignalSnapshot(vars, opts.launchAckSignalPath)
        : null;
  const structuredTaskAccepted = requirePromptDigest
    ? async (): Promise<boolean> => {
        const handoff = await runnerHasDurablePromptHandoff(
          vars,
          target,
          runner,
          message,
          handoffAckSinceMs,
          {
            launchAckSignalPath: opts.launchAckSignalPath,
            launchAckBaseline,
            requirePromptDigest: true,
            acceptExistingLaunchAck: opts.acceptExistingLaunchAck,
            promptAcceptanceBaselineMs,
          },
        );
        if (handoff.accepted) {
          console.log(
            `[${logPrefix}] prompt handoff accepted via ${handoff.source}: ${handoff.reason}`,
          );
        }
        return handoff.accepted;
      }
    : undefined;

  const readyStart = Date.now();
  let readyDeadline = readyStart + readyTimeoutMs;
  let deadlineExtended = false;
  let blockerResolveDeadlineExtended = false;
  const extendDeadlineAfterBlockerResolve = (reason: string): void => {
    if (blockerResolveDeadlineExtended) return;
    blockerResolveDeadlineExtended = true;
    const bumpMs = Math.round(readyTimeoutMs / 2);
    readyDeadline = Math.max(readyDeadline, Date.now()) + bumpMs;
    console.log(
      `[${logPrefix}] extended readiness deadline by ${Math.round(bumpMs / 1000)}s after ${reason} in ${target}`,
    );
  };
  let lastCapturedPane = '';
  let lastPaneActivityAt = readyStart;
  let lastPane = '';
  let stableCount = 0;
  let ready = false;
  let workspaceTrustAttempts = 0;
  let grokProjectAttempts = 0;
  let codexHooksReviewAttempts = 0;
  let codexUpdatePromptAttempts = 0;
  const maxBlockerAutoAttempts = 2;
  const snapshottedBlockers = new Set<string>();
  // At each deadline, deterministic evidence alone may still hand the runner to delivery:
  // - an authoritative idle hook reading (a pane with a ticking status line never stabilises),
  //   but only over an empty composer or one holding exactly this instruction, never a draft;
  // - with no authoritative reading, the exact instruction in the live composer, which delivery
  //   also reads as buffered and submits through its own prompt record.
  // A launch blocker, an open question or a busy or awaiting-input hook reading hands over
  // nothing. The first deadline without a handover gets one more readiness window; no model is
  // asked.
  let extraWindowGiven = false;
  const actAtDeadline = async (): Promise<boolean> => {
    // The full visible pane, as the loop's blocker detector reads it: a tail can cut off a
    // top-anchored prompt.
    const pane = (
      await execOnSlot(
        vars,
        tmuxShellSnippet(`capture-pane -p -e -t ${shellQuote(target)} 2>/dev/null`),
      )
    ).stdout;
    const hook = await readRunnerActivityFromObservability(vars, target, runner);
    const hookActivity =
      isObservabilityReadingAuthoritative(hook) && hook.value !== 'unknown' ? hook.value : null;
    const plainPane = pane.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
    // The live composer decides, on the ANSI pane: it recognises suggestions, placeholders and
    // multi-row drafts. A bordered grok composer (`│ ❯ … │`) is not recognised, so it is never
    // handed over: grok gets the extra window and fails closed, whatever the reading.
    const composerState = liveComposerState(pane);
    const composerHoldsInstruction = liveComposerHoldsInstruction(pane, message);
    // Delivery submits whatever it reads as a buffered instruction. Hand over only when that is
    // this instruction in the live composer: it never types it again, and never presses submit
    // on a draft or an empty composer below a scrollback copy.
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
    if (handover) {
      console.log(
        `[${logPrefix}] ${target} handed to delivery at the readiness deadline: ${
          hookActivity
            ? `activity reports ${hookActivity}`
            : 'the instruction is in the live composer'
        }`,
      );
      ready = true;
      lastPane = plainPane;
      return false;
    }
    if (extraWindowGiven) return false;
    extraWindowGiven = true;
    readyDeadline = Date.now() + readyTimeoutMs;
    console.warn(
      `[${logPrefix}] ${target} not ready at the readiness deadline; waiting ${Math.round(readyTimeoutMs / 1000)}s more for a stable ready pane`,
    );
    return true;
  };
  while (Date.now() < readyDeadline || (await actAtDeadline())) {
    await new Promise((r) => setTimeout(r, pollIntervalMs));
    const pane = (
      await execOnSlot(
        vars,
        tmuxShellSnippet(`capture-pane -p -t ${shellQuote(target)} 2>/dev/null`),
      )
    ).stdout;
    if (pane !== lastCapturedPane) {
      lastCapturedPane = pane;
      lastPaneActivityAt = Date.now();
    }
    // A cold-starting runner can still be painting its boot output when the
    // deadline expires. Extend once by half the budget while activity is
    // recent instead of failing a launch that is visibly still progressing.
    if (
      !deadlineExtended &&
      readyDeadline - Date.now() <= pollIntervalMs &&
      Date.now() - lastPaneActivityAt <= 3 * pollIntervalMs
    ) {
      deadlineExtended = true;
      readyDeadline += Math.round(readyTimeoutMs / 2);
      console.log(
        `[${logPrefix}] runner in ${target} still starting at the readiness deadline — extending once by ${Math.round(readyTimeoutMs / 2000)}s`,
      );
    }
    const blocker = detectRunnerLaunchBlocker(pane, runner);
    if (blocker && opts.blockerSnapshotPath && !snapshottedBlockers.has(blocker.kind)) {
      await writeRunnerLaunchBlockerSnapshot(
        vars,
        opts.blockerSnapshotPath,
        [
          `runner=${runner}`,
          `target=${target}`,
          `repo=${vars.remoteRepo}`,
          `kind=${blocker.kind}`,
          `summary=${blocker.summary}`,
          `capturedAt=${new Date().toISOString()}`,
          '',
          pane,
        ].join('\n'),
      );
      snapshottedBlockers.add(blocker.kind);
    }
    const autoActionKey = runnerLaunchBlockerAutoActionKey(blocker?.autoAction ?? null, pane);
    if (
      (blocker?.autoAction === 'cursor-trust-workspace' ||
        blocker?.autoAction === 'claude-trust-workspace') &&
      autoActionKey &&
      workspaceTrustAttempts < maxBlockerAutoAttempts
    ) {
      const trustKeySequence =
        blocker.autoAction === 'claude-trust-workspace'
          ? `${shellQuote(autoActionKey)} ${shellQuote('Enter')}`
          : shellQuote(autoActionKey);
      const trustResult = await execRunnerKeys(vars, target, runner, trustKeySequence);
      if (trustResult.exitCode !== 0) {
        throw new Error(
          `Failed to accept ${runner} workspace trust prompt in ${target}: ${
            trustResult.stderr || trustResult.stdout || `exit ${trustResult.exitCode}`
          }`,
        );
      }
      workspaceTrustAttempts += 1;
      console.log(
        `[${logPrefix}] accepted ${runner} workspace trust prompt for ${target} (${vars.remoteRepo})`,
      );
      extendDeadlineAfterBlockerResolve('auto-resolving workspace-trust');
      stableCount = 0;
      lastPane = '';
      continue;
    }
    if (
      blocker?.autoAction === 'codex-skip-update' &&
      autoActionKey &&
      codexUpdatePromptAttempts < maxBlockerAutoAttempts
    ) {
      const skipResult = await execRunnerKeys(
        vars,
        target,
        runner,
        `${shellQuote(autoActionKey)} ${shellQuote('Enter')}`,
      );
      if (skipResult.exitCode !== 0) {
        throw new Error(
          `Failed to skip the Codex update prompt in ${target}: ${
            skipResult.stderr || skipResult.stdout || `exit ${skipResult.exitCode}`
          }`,
        );
      }
      codexUpdatePromptAttempts += 1;
      console.log(`[${logPrefix}] skipped Codex update prompt for ${target}`);
      extendDeadlineAfterBlockerResolve('auto-resolving update-available');
      stableCount = 0;
      lastPane = '';
      continue;
    }
    if (
      blocker?.autoAction === 'grok-select-current-project' &&
      autoActionKey &&
      grokProjectAttempts < maxBlockerAutoAttempts
    ) {
      const selectResult = await execRunnerKeys(vars, target, runner, shellQuote(autoActionKey));
      if (selectResult.exitCode !== 0) {
        throw new Error(
          `Failed to select current Grok project directory in ${target}: ${
            selectResult.stderr || selectResult.stdout || `exit ${selectResult.exitCode}`
          }`,
        );
      }
      grokProjectAttempts += 1;
      console.log(
        `[${logPrefix}] selected current Grok project directory for ${target} (${vars.remoteRepo})`,
      );
      extendDeadlineAfterBlockerResolve('auto-resolving project-directory');
      stableCount = 0;
      lastPane = '';
      continue;
    }
    if (
      blocker?.autoAction === 'codex-refresh-hooks-and-trust' &&
      autoActionKey &&
      codexHooksReviewAttempts < maxBlockerAutoAttempts
    ) {
      const refreshResult = await execOnSlot(
        vars,
        buildRunnerObservabilityInstallCommand(vars, runner, vars.remoteRepo, opts.runtimeDir, {
          accountLabel: opts.providerAccountLabel,
        }),
      );
      if (refreshResult.exitCode !== 0) {
        throw new Error(
          `Failed to refresh trusted Codex hooks for ${target}: ${
            refreshResult.stderr || refreshResult.stdout || `exit ${refreshResult.exitCode}`
          }`,
        );
      }
      const trustResult = await execRunnerKeys(
        vars,
        target,
        runner,
        `${shellQuote(autoActionKey)} ${shellQuote('Enter')}`,
      );
      if (trustResult.exitCode !== 0) {
        throw new Error(
          `Failed to trust refreshed Codex repository hooks in ${target}: ${
            trustResult.stderr || trustResult.stdout || `exit ${trustResult.exitCode}`
          }`,
        );
      }
      codexHooksReviewAttempts += 1;
      console.log(
        `[${logPrefix}] refreshed and trusted Codex repository hooks for ${target} (${vars.remoteRepo})`,
      );
      extendDeadlineAfterBlockerResolve('auto-resolving hooks-review');
      stableCount = 0;
      lastPane = '';
      continue;
    }
    if (runnerPaneHasDeferredLaunchBlocker(pane, runner)) {
      stableCount = 0;
      lastPane = '';
      continue;
    }
    if (blocker) {
      if (blocker.kind === 'usage-limit') {
        const { createProviderUsageLimitError } = await import('./usage-limit-error.js');
        throw createProviderUsageLimitError({
          accountLabel: opts.providerAccountLabel?.trim() || 'ambient',
          provider: runner === 'codex' ? 'codex' : runner,
          summary:
            `${blocker.summary} Provider account '${opts.providerAccountLabel?.trim() || 'ambient'}' hit a usage limit. ` +
            `Snapshot: ${opts.blockerSnapshotPath ?? 'not configured'}.`,
        });
      }
      throw new Error(
        `${blocker.summary} Snapshot: ${opts.blockerSnapshotPath ?? 'not configured'}. ` +
          `Prompt delivery aborted before the ${readyTimeoutMs / 1000}s readiness timeout.`,
      );
    }
    if (structuredTaskAccepted && (await structuredTaskAccepted())) return;
    const paneClaimsTaskActive = runnerPaneShowsTaskAlreadyRunning(pane, message, marker, runner);
    if (!structuredTaskAccepted && paneClaimsTaskActive) {
      console.log(
        `[${logPrefix}] prompt already executing in ${target}; skipping duplicate post-launch send`,
      );
      return;
    }
    if (structuredTaskAccepted && paneClaimsTaskActive) {
      stableCount = 0;
      lastPane = '';
      continue;
    }
    if (!(await runnerLooksIdleObsFirst(vars, target, runner, pane))) {
      stableCount = 0;
      lastPane = '';
      continue;
    }
    if (pane === lastPane) {
      stableCount++;
      if (stableCount >= stabilityPolls) {
        ready = true;
        break;
      }
    } else {
      stableCount = 1;
      lastPane = pane;
    }
  }

  if (!ready) {
    const timeoutPane = (
      await execOnSlot(
        vars,
        tmuxShellSnippet(`capture-pane -p -t ${shellQuote(target)} 2>/dev/null | tail -80`),
      )
    ).stdout;
    let snapshotNote = '';
    if (opts.blockerSnapshotPath) {
      try {
        await writeRunnerLaunchBlockerSnapshot(
          vars,
          opts.blockerSnapshotPath,
          [
            `runner=${runner}`,
            `target=${target}`,
            `repo=${vars.remoteRepo}`,
            'kind=ready-timeout',
            `summary=runner launch did not reach a stable ready state before prompt delivery timed out.`,
            `capturedAt=${new Date().toISOString()}`,
            '',
            timeoutPane,
          ].join('\n'),
        );
        snapshotNote = ` Snapshot: ${opts.blockerSnapshotPath}.`;
      } catch (err) {
        snapshotNote = ` Snapshot write failed: ${(err as Error).message}`;
      }
    }
    throw new Error(
      `Runner launch (${runner}) did not reach a stable ready state within ${readyTimeoutMs / 1000}s` +
        `${extraWindowGiven ? ` (and ${readyTimeoutMs / 1000}s more after the deadline)` : ''} in tmux target ${target}. ` +
        `Prompt delivery aborted to avoid sending into a half-booted runner TUI.${snapshotNote}\n` +
        `Last pane content:\n${timeoutPane}`,
    );
  }

  let attempt = 1;
  let sentAttempts = 0;
  const deliveryDeadline = Date.now() + readyTimeoutMs;
  while (attempt <= maxAttempts && Date.now() < deliveryDeadline) {
    const immediatePane = (
      await execOnSlot(
        vars,
        tmuxShellSnippet(`capture-pane -p -t ${shellQuote(target)} 2>/dev/null`),
      )
    ).stdout;
    const immediateHandoff = await runnerHasDurablePromptHandoff(
      vars,
      target,
      runner,
      message,
      handoffAckSinceMs,
      {
        launchAckSignalPath: opts.launchAckSignalPath,
        launchAckBaseline,
        requirePromptDigest,
        acceptExistingLaunchAck: opts.acceptExistingLaunchAck,
        promptAcceptanceBaselineMs,
      },
    );
    if (immediateHandoff.accepted) {
      console.log(
        `[${logPrefix}] prompt handoff accepted via ${immediateHandoff.source}: ${immediateHandoff.reason} before attempt ${attempt}/${maxAttempts}`,
      );
      return;
    }
    // Once this call has sent the prompt, a runner at work is working on it. Codex
    // scrolls the echoed prompt out of the tail and only names files it read, so
    // waiting for the instruction text to show would resend into its queue.
    const immediatePaneClaimsTaskActive =
      runnerPaneShowsPreSendDuplicateInstruction(immediatePane, message, runner) ||
      runnerPaneShowsTaskAlreadyRunning(immediatePane, message, marker, runner) ||
      (sentAttempts > 0 &&
        runnerPaneShowsCurrentInteractiveProgress(immediatePane, runner) &&
        !runnerPaneHoldsUnsentCodexPrompt(immediatePane, message, runner));
    if (immediatePaneClaimsTaskActive) {
      if (requirePromptDigest) {
        await new Promise((resolve) =>
          setTimeout(resolve, Math.max(0, Math.min(pollIntervalMs, deliveryDeadline - Date.now()))),
        );
        continue;
      }
      console.log(
        `[${logPrefix}] task already visible with runner progress in ${target}; skipping duplicate send (attempt ${attempt}/${maxAttempts})`,
      );
      return;
    }
    // A prior send can leave the exact instruction in the live composer when
    // the runner drops Enter. Submit that buffer before waiting for an empty
    // prompt: a buffered composer cannot satisfy the ready-state wait, so doing
    // this check afterwards turns the recovery attempt into a guaranteed
    // timeout.
    let preSendPane = immediatePane;
    let shouldSubmitOnly = runnerPaneShouldSubmitExistingInstruction(
      preSendPane,
      message,
      marker,
      runner,
      { allowMarkerOnly: attempt > 1 },
    );
    if (!shouldSubmitOnly) {
      preSendPane = await waitForRunnerPromptSendReady(vars, target, runner, logPrefix, {
        deadlineMs: Date.now() + Math.min(60_000, readyTimeoutMs),
        pollIntervalMs,
        structuredTaskAccepted,
      });
      const preSendHandoff = await runnerHasDurablePromptHandoff(
        vars,
        target,
        runner,
        message,
        handoffAckSinceMs,
        {
          launchAckSignalPath: opts.launchAckSignalPath,
          launchAckBaseline,
          requirePromptDigest,
          acceptExistingLaunchAck: opts.acceptExistingLaunchAck,
          promptAcceptanceBaselineMs,
        },
      );
      if (preSendHandoff.accepted) {
        console.log(
          `[${logPrefix}] prompt handoff accepted via ${preSendHandoff.source}: ${preSendHandoff.reason} before attempt ${attempt}/${maxAttempts}`,
        );
        return;
      }
      const preSendPaneClaimsTaskActive =
        runnerPaneShowsPreSendDuplicateInstruction(preSendPane, message, runner) ||
        runnerPaneShowsTaskAlreadyRunning(preSendPane, message, marker, runner) ||
        (sentAttempts > 0 &&
          runnerPaneShowsCurrentInteractiveProgress(preSendPane, runner) &&
          !runnerPaneHoldsUnsentCodexPrompt(preSendPane, message, runner));
      // The previous attempt's prompt may have been accepted just after its verify
      // window closed. Pane progress prevents a duplicate transport send, but an
      // exact-ack caller must keep waiting for structured evidence.
      if (preSendPaneClaimsTaskActive) {
        if (requirePromptDigest) {
          await new Promise((resolve) =>
            setTimeout(
              resolve,
              Math.max(0, Math.min(pollIntervalMs, deliveryDeadline - Date.now())),
            ),
          );
          continue;
        }
        console.log(
          `[${logPrefix}] task already visible with runner progress in ${target}; skipping duplicate send (attempt ${attempt}/${maxAttempts})`,
        );
        return;
      }
      shouldSubmitOnly = runnerPaneShouldSubmitExistingInstruction(
        preSendPane,
        message,
        marker,
        runner,
        { allowMarkerOnly: attempt > 1 },
      );
    }
    let sendCommand: (paneId: string) => string;
    if (shouldSubmitOnly) {
      console.log(
        `[${logPrefix}] recovering buffered instruction in ${target} with submit-only delivery`,
      );
      sendCommand = (paneId) => runnerKeysCommand(paneId, runnerPromptSubmitKey(runner));
    } else {
      try {
        await writeRunnerPromptSentinel(vars, message);
      } catch (error) {
        console.warn(`[${logPrefix}] failed to write prompt sentinel: ${(error as Error).message}`);
      }
      sendCommand = (paneId) =>
        tmuxSendTextCommand(paneId, message, {
          enter: true,
          submitKey: runnerPromptSubmitKey(runner),
          ...(promptMutationStore.getStore()
            ? { typeFailureExitCode: PROMPT_TYPE_FAILURE_EXIT_CODE }
            : {}),
        });
    }
    const sentAtMs = Date.now();
    let promptResult: ExecResult;
    if (
      !shouldSubmitOnly &&
      getRunnerDefinition(runner).postLaunchPromptTransport === 'bracketed-paste'
    ) {
      console.log(`[${logPrefix}] using bracketed paste for post-launch prompt in ${target}`);
      promptResult = await pasteRunnerPromptInput(vars, target, runner, message);
    } else {
      promptResult = await execRunnerInput(vars, target, runner, async (paneId) => {
        await promptMutationStore.getStore()?.started();
        return sendCommand(paneId);
      });
    }
    if (promptResult.exitCode !== 0) {
      if (shouldSubmitOnly || promptResult.exitCode === PROMPT_TYPE_FAILURE_EXIT_CODE) {
        await promptMutationStore.getStore()?.confirmedUntouched?.();
      }
      throw new Error(
        `Failed to send prompt to ${target}: ${promptResult.stderr || promptResult.stdout || `exit ${promptResult.exitCode}`}`,
      );
    }
    sentAttempts += 1;
    await new Promise((r) => setTimeout(r, verifyWaitMs));
    const postPane = (
      await execOnSlot(
        vars,
        tmuxShellSnippet(`capture-pane -p -t ${shellQuote(target)} 2>/dev/null`),
      )
    ).stdout;
    const promptAcceptedSinceMs = sentAtMs - PROMPT_ACCEPTANCE_CLOCK_TOLERANCE_MS;
    if (
      await runnerShowsPromptDeliveryAccepted(
        vars,
        target,
        runner,
        message,
        promptAcceptedSinceMs,
        postPane,
        lastPane,
        marker,
        {
          launchAckSignalPath: opts.launchAckSignalPath,
          launchAckBaseline,
          requirePromptDigest,
          acceptExistingLaunchAck: opts.acceptExistingLaunchAck,
          promptAcceptanceBaselineMs,
        },
      )
    ) {
      console.log(
        `[${logPrefix}] prompt delivered to ${target} (attempt ${attempt}/${maxAttempts})`,
      );
      return;
    }
    if (!requirePromptDigest && runnerPaneHasQueuedInstruction(postPane, message)) {
      console.log(`[${logPrefix}] prompt queued in ${target} (attempt ${attempt}/${maxAttempts})`);
      return;
    }
    if (runnerPaneHasBufferedInstruction(postPane, message, runner)) {
      console.log(
        `[${logPrefix}] prompt appears buffered after attempt ${attempt}/${maxAttempts}; retrying with submit key`,
      );
      lastPane = postPane;
      attempt += 1;
      continue;
    }
    console.log(
      `[${logPrefix}] prompt not echoed after attempt ${attempt}/${maxAttempts}, retrying`,
    );
    lastPane = postPane;
    attempt += 1;
  }

  const failurePane = (
    await execOnSlot(
      vars,
      tmuxShellSnippet(`capture-pane -p -t ${shellQuote(target)} 2>/dev/null | tail -80`),
    )
  ).stdout;
  if (!requirePromptDigest && runnerPaneHasQueuedInstruction(failurePane, message)) {
    console.log(
      `[${logPrefix}] prompt delivery verifier found queued instruction in ${target}; accepting delayed submit`,
    );
    return;
  }
  if (!requirePromptDigest && opts.signalPath) {
    const signalResult = await execOnSlot(
      vars,
      `cat ${shellQuote(opts.signalPath)} 2>/dev/null`,
      vars.remoteRepo,
    );
    if (signalResult.exitCode === 0 && runnerSignalShowsCompletion(signalResult.stdout)) {
      console.log(
        `[${logPrefix}] prompt delivery verifier missed completed task; accepting ${opts.signalPath}`,
      );
      return;
    }
  }
  if (softAcceptOnHandoffAck) {
    const finalHandoff = await runnerHasDurablePromptHandoff(
      vars,
      target,
      runner,
      message,
      handoffAckSinceMs,
      {
        launchAckSignalPath: opts.launchAckSignalPath,
        launchAckBaseline,
        requirePromptDigest,
        acceptExistingLaunchAck: opts.acceptExistingLaunchAck,
        promptAcceptanceBaselineMs,
      },
    );
    if (finalHandoff.accepted) {
      console.warn(
        `[${logPrefix}] prompt delivery pane verifier failed but handoff evidence accepted via ${finalHandoff.source}: ${finalHandoff.reason}`,
      );
      return;
    }
  }
  let snapshotNote = '';
  if (opts.blockerSnapshotPath) {
    try {
      await writeRunnerLaunchBlockerSnapshot(
        vars,
        opts.blockerSnapshotPath,
        [
          `runner=${runner}`,
          `target=${target}`,
          `repo=${vars.remoteRepo}`,
          'kind=prompt-delivery-failed',
          `summary=Prompt sent ${sentAttempts} time(s) but exact delivery acknowledgement did not arrive.`,
          `capturedAt=${new Date().toISOString()}`,
          '',
          failurePane,
        ].join('\n'),
      );
      snapshotNote = ` Snapshot: ${opts.blockerSnapshotPath}.`;
    } catch (err) {
      snapshotNote = ` Snapshot write failed: ${(err as Error).message}`;
    }
  }
  const verificationDetail = requirePromptDigest
    ? 'Exact prompt acknowledgement did not arrive. Pane output cannot replace the required runner acknowledgement.'
    : `The pane did not change, echo "${marker}", or show runner progress, meaning the runner input handler was not live.`;
  const failureMessage =
    `Prompt delivery failed after ${sentAttempts} send attempt(s) in tmux target ${target}. ` +
    `${verificationDetail}${snapshotNote}\n` +
    `Last pane content:\n${failurePane}`;
  if (sentAttempts > 0) throw new PromptDeliveryUncertainError(failureMessage);
  throw new Error(failureMessage);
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
  const result = await execOnSlot(
    vars,
    tmuxShellSnippet(
      `list-windows -t ${shellQuote(`=${session}`)} -F '${tmuxFieldFormat(
        '#{window_index}',
        '#{window_name}',
      )}' 2>/dev/null`,
    ),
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

/** Workflow policy consumes adapter capability, independently of the producing worker transport. */
export function runnerNativeResultSchemas(runner: string): readonly NativeResultSchema[] {
  return nativeRunnerDefinitions[runner]?.adapter.capabilities.structuredResultSchemas ?? [];
}

/** The same runner capability selects credentials at launch and binds reviewer reuse. */
export function reviewerLaunchEnvironmentKeys(
  runner: string,
  model: string,
  environment: NodeJS.ProcessEnv,
): string[] {
  const definition = getRunnerDefinition(runner);
  return [
    ...new Set([
      'HOME',
      ...(definition.reviewResumeEnvironment?.(environment) ?? []),
      ...(definition.blindModelEnvironment?.(model, environment) ?? []),
    ]),
  ].sort();
}
