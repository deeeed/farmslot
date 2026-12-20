import { readFileSync } from 'node:fs';

import {
  type HarnessProfile,
  type RunnerMobileKeyProfile,
  type SafetyTier,
} from '@farmslot/protocol';

import type { loadSlotVars } from '../../core/config.js';
import type { DebriefModelRoute, projectPiDebriefText } from '../debrief-context.js';
import type { RunnerModelCatalogSource } from '../model-catalog.js';
import type {
  ObservabilityScope,
  RunnerTaskProgressReader,
  SlotVars,
} from '../observability-types.js';
import type { RunnerSessionUsageProvider } from '../session-usage-provider.js';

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
  new URL('../../../../../scripts/lib/worker-env-prefix.sh', import.meta.url),
  'utf8',
).trim();

/** Names the run whose launch started a worker. Only that launch's own shell exports it. */
export const WORKER_RUN_ENV = 'FARMSLOT_WORKER_RUN_ID';

/** Operator Co-Pilot policy default; launch mechanics still come from RunnerDefinition. */
export const DEFAULT_COPILOT_RUNNER = 'codex';

export const UNSAFE_BROAD_PROCESS_MATCHERS = new Set(['.', '.*', 'node', 'bash', 'sh', 'zsh']);

// Anthropic-family model names (claude). Codex on a ChatGPT account rejects
// these at the API layer ("'opus' is not supported with ChatGPT account"),
// so the cross-runner compat check below uses this prefix set as the deny
// list for codex and the allow set for claude.
export const CLAUDE_MODEL_PREFIXES = /^(claude|opus|sonnet|haiku|fable)\b/i;

export const CLAUDE_CLOUD_RESUME_ENVIRONMENT: Record<string, readonly string[]> = {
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
 * worktree either fails or silently starts a FRESH conversation.
 *
 * `machine` — the session resolves from anywhere on the host, so a restore may
 * reload it in a different slot's workspace.
 */
export type SessionPortability = 'machine' | 'workspace';

/**
 * Whether Farmslot copies the runner transcript at recycle for later History
 * projection. `jsonl` is the only snapshot unit today. `none` is fail-closed.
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
    /** Resume argv ending with the exact saved session reference. */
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

export type RunnerLaunchPaths = Partial<
  Pick<
    Awaited<ReturnType<typeof loadSlotVars>>,
    'claudePath' | 'cursorPath' | 'grokPath' | 'piPath' | 'antigravityPath'
  >
>;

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
  /**
   * Node-side check before a sandboxed blind launch, and the admitted names of which one must
   * carry the login: the sandbox denies the runner's own credential store. Without an `action`
   * only a native host checks the login.
   */
  blindReadiness?: { action?: 'claude-ready'; authEnvironment: readonly string[] };
  /** Hook destination for a read-only terminal review, shared by launch and observation. */
  reviewObservabilityDir?: (taskDir: string) => string;
  /** Tmux launches install and verify the copied runner observability bundle. */
  usesObservabilityBundle?: boolean;
  /** Stop only structured, slot-isolated managed processes after the workers are stopped. */
  cleanupSlotRuntime?: (
    vars: SlotVars,
    options: RunnerSlotRuntimeCleanupOptions,
  ) => Promise<string | null>;
  /**
   * This runner's login is one personal subscription, whatever model it runs. `vendor` names the
   * subscription; `offered` lists its seats as provider fallback targets.
   */
  personalSeat?: { vendor: string; offered: boolean };
  /** Structured provider authentication check before a worker process is launched. */
  authCheck?: (vars: SlotVars, model?: string | null) => string;
  /** Structured execution receipts for finite project-owned tasks. */
  taskProgress?: RunnerTaskProgressReader;
  /** Structured session input; null falls back to the ordinary delivery contract. */
  deliverPrompt?: (
    options: import('../session-reactivation.js').RunnerSessionReactivationOptions,
  ) => Promise<import('../session-reactivation.js').RetainedSessionDeliveryResult | null>;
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
  /** Structured model catalog. Absent means this runner does not report one. */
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
  /** Opaque recycle snapshot of the runner transcript. */
  sessionArchive: SessionArchiveCapability;
  /** Whether a persisted session resolves outside its recorded working directory. */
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
  /** Per-tier CLI flags appended to the runner binary (ADR-023). */
  flagsByTier: Record<SafetyTier, string[]>;
  /** Tiers in which the runner applies its own macOS sandbox, which cannot start inside another. */
  ownSandboxTiers?: SafetyTier[];
  /** Runner's fallback safety tier (ADR-023). */
  defaultSafetyTier: SafetyTier;
  /** Default model used when the operator/project did not provide one. */
  defaultModel: string | null;
  /** Predicate invoked by `runCreate` to reject incompatible runner+model combos at entry. */
  acceptsModel(model: string): boolean;
  /** Explicit reasoning effort support. Absent means the adapter has no effort control. */
  acceptsEffort?: (model: string, effort: string) => boolean;
  /** How runner activity and composer liveness are observed. */
  observabilityScope: ObservabilityScope;
  /** Post-send hook heartbeat window for degraded-mode detection (ADR-032). Null skips check. */
  observabilityHeartbeatMs?: number | null;
  /** Bounded transcript accounting for the soft run budget, or explicit unsupported. */
  sessionUsageProvider: RunnerSessionUsageProvider | null;
  /** Extra phone terminal keys from the runner's documented bindings. Null: no runner row. */
  mobileKeyProfile: RunnerMobileKeyProfile | null;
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

export interface RetainedReviewerDeliveryPlan {
  kind: 'in-place' | 'cold-relaunch';
  resetContext: boolean;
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

export type ComposerDraftState = 'draft' | 'empty' | 'unknown';

export interface RunnerSendRecoveryContext {
  runId: string;
  emit?: (event: string, payload: unknown) => void;
}

export type RunnerPromptMutation = () => void | Promise<void>;

/**
 * Outcome of one instruction send, distinguishing a hold that never reached the composer
 * from text that landed but was never confirmed submitted.
 */
export type RunnerInstructionOutcome = 'sent' | 'typed-unconfirmed' | 'held-untouched';

export class UnsafeRunnerArgumentError extends Error {
  override name = 'UnsafeRunnerArgumentError';
}

export function assertSupportedRunnerSpelling(runnerId?: string | null): void {
  if ((runnerId ?? '').trim().toLowerCase() === 'fake') {
    throw new Error("runner 'fake' is no longer supported; use runner 'scripted'");
  }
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

/** Only the selected model provider's explicit API variables cross a blind launch. */
export function blindProviderEnvironment(model: string): readonly string[] {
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
