import type { NativeProfileReference, NativeProfileScope } from '../rpc/native-profile.js';

import type { PrivacyTier } from './privacy-tier.js';
import type { RunnerReasoningReceipt } from './runner-reasoning.js';
import type { RunnerSessionUsage, RunStatus } from './runs.js';

export type SlotAgent = 'idle' | 'working' | 'no-tmux';

/** Execution transport is independent of the selected runner and model. */
export type WorkerTransport = 'tmux' | 'native';

export interface NativeWorkerSessionBinding {
  /** Reserved before launch, then used by native.session.ensure on every retry. */
  sessionId: string;
  executionNodeId: string;
  ownerPrincipalId: string;
  /** Absent until initial creation is reconciled with the native host. */
  generation?: string;
  /** Changes when an idle retained session is transferred to another task. */
  leaseId: string;
  /** Persisted before sending the current task prompt. Reused after uncertain delivery. */
  commandId: string;
  resultSchema?: import('../recipe/pipeline-visual-judgments.js').NativeResultSchema;
  /** Confirmed native acceptance of this task's initial command. */
  acceptedAt?: string;
  /** Private launch settings are represented by a digest, never environment values. */
  launchDigest?: string;
  accountLabel?: string;
  /** At launch the label meant the host's own login; an account can also be named `ambient`. */
  hostLogin?: boolean;
  /** Captured before launch and retained across parking, recovery and task handoff. */
  profile?: import('../rpc/native-profile.js').NativeProfileReference;
  /** Execution-host-owned state outside recyclable slot worktrees. Absent for legacy workers. */
  stateDirectory?: string;
  effort?: string;
  safetyTier?: SafetyTier;
  /** Durable intent recorded before the initial native launch request. */
  launchRequestedAt?: string;
  /** A confirmed close allows the slot to be reused by another transport or owner. */
  closedAt?: string;
  /** Advances when an explicit close abandons an uncertain recovery instruction. */
  recoveryEpoch?: number;
  /** The retained process continues under a successor task's lease. */
  releasedAt?: string;
  /** Durable source of an idle-session transfer, retained until reconciliation completes. */
  handoffFrom?: { runId: string; contextId: string; leaseId: string };
  handoffCompletedAt?: string;
  /** Recorded after cancellation finishes releasing the source handoff lease so retries converge. */
  handoffSourceReleasedAt?: string;
  /** Recorded when a reviewer stop could not be confirmed; cleared only once cancellation settles. */
  stopUnconfirmedAt?: string;
  /** Correlates an explicit stopped-worker resume across a lost host reply. */
  recovery?: {
    fromGeneration: string;
    commandId: string;
    requestedAt?: string;
    /** Fix recovery continues the active subtask; an idle recovery waits for fresh findings. */
    contextId?: string;
    text?: string;
    resumeOnly?: boolean;
    /** Continue an operator-held terminal finding without replacing its live process. */
    continueLive?: boolean;
    /** Move the saved conversation to this profile; committed to the binding once resumed. */
    accountSwitch?: NativeWorkerAccountSwitch;
  };
}

/** An automatic move to another account, fixed to the scope and tier it was allowed under. */
export interface NativeWorkerAccountSwitch {
  profile: NativeProfileReference;
  scope: NativeProfileScope;
  privacyTier: PrivacyTier;
  /** The run's fallback receipt this switch settles, whatever the operator answered meanwhile. */
  receiptId: string;
}

/** A pending recovery can own a new process even while the last recorded generation is closed. */
export function nativeWorkerBindingIsHeld(
  binding: NativeWorkerSessionBinding | undefined,
): boolean {
  return Boolean(binding && !binding.releasedAt && (!binding.closedAt || binding.recovery));
}

export const AGENT_ROLES = [
  'primary',
  'dev',
  'fix-bug',
  'review',
  'review-fix',
  'ci-fix',
  // A child checklist unit under `subtasks/` (ADR-060). Farmslot materializes
  // its files and reads its signal; it never spawns or owns a session, so it is
  // not a NestedLoopAgentRole and has no checklist-target entry.
  'subtask',
] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];
export type AgentContextStatus =
  | 'launching'
  | 'working'
  | 'waiting'
  | 'complete'
  | 'failed'
  | 'blocked'
  | 'idle';

export interface AgentContextTarget {
  session: string;
  window?: string | null;
  pane?: string | null;
  /** Stable tmux pane identity (`%N`); required by destructive runner lifecycle operations. */
  paneId?: string | null;
  target: string;
}

/** Recycle snapshot of a runner-owned transcript. Bytes live next to `.runs/`, not in this object. */
export type RunnerSessionArchiveKind = 'jsonl';
export type RunnerSessionArchiveStatus = 'captured' | 'missing' | 'unsupported';

export interface RunnerSessionArchiveRef {
  status: RunnerSessionArchiveStatus;
  kind?: RunnerSessionArchiveKind;
  runner?: string;
  originalPath?: string;
  /**
   * Path under the gateway `.runs/` directory: `session-archives/<runId>/<contextId>/<sessionKey>`,
   * or `session-archives/<runId>/<contextId>` for an archive captured before per-session keys.
   */
  relativeDir?: string;
  /**
   * Runner session id, or the attempt index when the runner has none (ADR-039 Amendment 10).
   * Absent on a legacy archive, which lives directly under the context directory.
   */
  sessionKey?: string;
  /** Source file size and mtime at capture: an unchanged source is not copied again. */
  sourceSize?: number;
  sourceMtimeMs?: number;
  /** For a review-fix session, the review round it answers. */
  answersRound?: number;
  /**
   * The review round this capture belongs to. A warm reviewer or a native fix keeps one runner
   * session across rounds, so the round keeps each round's snapshot apart.
   */
  round?: number;
  sha256?: string;
  sizeBytes?: number;
  capturedAt?: string;
  reason?: string;
  /** When a `missing` capture was last retried; `reason` keeps the first failure. */
  lastAttemptAt?: string;
}

export interface AgentExecutionLocation {
  machine: string;
  checkoutPath: string;
}

export interface AgentContext {
  id: string;
  role: AgentRole;
  label: string;
  status: AgentContextStatus;
  /** Concise execution failure, independent of the runner transcript. */
  error?: string;
  slotId: string | null;
  runId: string;
  /** Launch placement retained independently of later slot reuse. Absent on older contexts. */
  executionLocation?: AgentExecutionLocation;
  taskFile?: string | null;
  signalFile?: string | null;
  /** Machine-readable reviewer verdict/issues artifact required for this reviewer attempt. */
  reviewResultFile?: string | null;
  /** Artifact directory scope owned by this reviewer attempt (for restart recovery). */
  artifactScope?: string | null;
  /** Review loop that owns the persisted launch snapshot. */
  /** Durable reviewer lineage, supplied by the review runtime. */
  reviewId?: string;
  reviewLoopNumber?: number | null;
  /** Frozen review launch policy; absent on retained sessions created before depth capture. */
  reviewValidationDepth?: import('./runs.js').ReviewValidationDepth;
  /** Why this reviewer runs a delta-scoped COLD in a fresh session; a reattach reports it again. */
  reviewFallback?: import('./runs.js').ReviewSessionFallback;
  /** Gateway validation completed for the structured reviewer result and archived artifacts. */
  reviewResultValidatedAt?: string;
  pipelineVisualReviewInput?: import('../recipe/pipeline-visual-judgments.js').PipelineReviewInput;
  pipelineVisualReviewResult?: import('../recipe/pipeline-visual-judgments.js').PipelineVisualReviewResult;
  runner?: string | null;
  /** Effective question-tool setting captured at terminal worker launch; absent on older runs. */
  modelQuestions?: 'on' | 'off';
  model?: string | null;
  /** Reasoning / thinking level for this reviewer or worker attempt. */
  effort?: string | null;
  /** Adapter-owned request decision, captured on this attempt's saved conversation. */
  reasoningReceipt?: RunnerReasoningReceipt;
  target?: AgentContextTarget | null;
  /**
   * Earlier runs whose launch may have started this tmux worker, when this run took it over live.
   * What the worker started carries the id of the run that launched it.
   */
  workerLaunchRunIds?: string[];
  /** Native sessions have no tmux target. */
  nativeSession?: NativeWorkerSessionBinding;
  /** Subtask sharing a same-run worker. Session and lease prevent adoption after task replay. */
  nativeSessionOwner?: { contextId: string; sessionId: string; leaseId: string };
  /** Durable instruction identity for a subtask in a shared native conversation. */
  nativeCommandId?: string;
  /** Exact materialized subtask prompt, retained for duplicate-safe delivery recovery. */
  nativeCommandText?: string;
  /** Confirmed closed/released attempts retained when this context is explicitly restarted. */
  nativeSessionHistory?: NativeWorkerSessionBinding[];
  /** Supporting session-total accounting, independent of review verdict and lifecycle. */
  usage?: RunnerSessionUsage;
  runnerSessionId?: string | null;
  runnerSessionPath?: string | null;
  /**
   * When the runner-layer session hook last bound this role to the id/path pair
   * above. Written only alongside a complete binding, so it also dates the
   * evidence an operator reopens the session from.
   */
  runnerSessionCapturedAt?: string;
  /** Verified external recovery; the gateway did not create this tmux session. */
  adoptedAt?: string;
  /**
   * This context's latest captured runner transcript (see `runnerSessionArchives` for every
   * session). History and usage read this single ref.
   */
  runnerSessionArchive?: RunnerSessionArchiveRef;
  /** One ref per runner session of this context, in capture order (ADR-039 Amendment 10). */
  runnerSessionArchives?: RunnerSessionArchiveRef[];
  nudgeCount?: number;
  /** Runner context-window usage percentage (0-100). See {@link AgentContextSummary.ctxPct}. */
  ctxPct?: number | null;
  startedAt?: string;
  /**
   * Launch time of the CURRENT attempt/pass. startedAt survives context reuse
   * (warm reviewer loops keep loop 1's value) and updatedAt is rewritten by
   * startup reconciliation — neither can anchor "did this signal come from the
   * current attempt", which restart recovery needs.
   */
  attemptStartedAt?: string;
  /** Fix handoff number owning this context; retained when the same fix is recovered. */
  reviewFixAttempt?: number;
  /** Durable boundary recorded immediately before a task prompt may mutate the runner. */
  promptDeliveryStartedAt?: string;
  /** The same boundary on the node's clock, which stamps prompt evidence. Absent: never read. */
  promptDeliveryNodeClockMs?: number;
  /** Exact CI fix prompt for duplicate-safe delivery recovery across gateway restarts. */
  ciFixPrompt?: string;
  /** Exact prompt acceptance from the runner's native protocol, not a model-written mark. */
  promptAcceptance?: RunnerPromptAcceptance;
  /** Optional source ref captured with the delivery boundary, such as the pre-fix HEAD. */
  deliveryBaselineRef?: string;
  /** Tmux pane PID captured before a destructive delivery, used to prove whether respawn occurred. */
  deliveryBaselinePanePid?: string;
  /** Attempt identity last observed from the worker signal contract. */
  signalAttemptId?: string;
  updatedAt?: string;
  completedAt?: string;
  lastSignalAt?: string;
}

export interface RunnerPromptAcceptance {
  runner: string;
  deliveryStartedAt: string;
  sessionId: string;
  sessionPath: string;
  observedAt: number;
  turnToken?: string;
}

export interface AgentContextSummary {
  id: string;
  role: AgentRole;
  label: string;
  status: AgentContextStatus;
  runId?: string | null;
  taskFile?: string | null;
  /** Run-relative task identity derived by the gateway, independent of the configured task root. */
  taskIdentity?: string | null;
  signalFile?: string | null;
  runner?: string | null;
  model?: string | null;
  target?: AgentContextTarget | null;
  nativeSession?: NativeWorkerSessionBinding;
  nativeSessionOwner?: AgentContext['nativeSessionOwner'];
  nativeCommandId?: string;
  nudgeCount?: number;
  lastSignalAt?: string;
  /** When present, used to pick the latest reviewer among multiple same-run tabs. */
  updatedAt?: string;
  /** Runner context-window usage percentage (0-100). Runner-agnostic — each runner's node-side
   * adapter is responsible for parsing its own status surface (Claude's `ctx:N%` status line,
   * codex's session metadata, etc.). Null when the runner has not exposed a value or the parse
   * failed. Surfaced for branch-affinity nudge decisions so operators see whether a nudge will
   * trigger a context compact mid-task. */
  ctxPct?: number | null;
}

export interface AgentContextSelector {
  role?: AgentRole;
  contextId?: string;
  target?: string;
}

export type SafetyTier = 'sandboxed' | 'full-auto' | 'dangerous';

export type ScriptedRunnerScenario =
  | 'success'
  | 'failure'
  | 'timeout'
  | 'silent'
  | 'late-ack'
  | 'commit-out-of-band'
  | 'edit-forbidden-file';

export type ScriptedRunnerConfig =
  | {
      mode: 'scenario';
      scenario: ScriptedRunnerScenario;
      stepDelayMs?: number;
      promptScenario?: 'success' | 'edit-forbidden-file';
    }
  | {
      mode: 'command';
      commandRef: string;
      timeoutMs?: number;
    };

export interface ExecutorRef {
  runner: string;
  model?: string | null;
  scripted?: ScriptedRunnerConfig;
  safetyTier?: SafetyTier;
}

export interface ExecutorPolicy {
  worker?: ExecutorRef;
  review?: ExecutorRef;
  ciRepair?: ExecutorRef;
  validation?: ExecutorRef;
}

/** One status projection for stored and synthesized worker contexts. */
export function agentContextStatusFromRunStatus(status: RunStatus): AgentContextStatus {
  if (status === 'done') return 'complete';
  if (status === 'failed' || status === 'cancelled') return 'failed';
  if (status === 'blocked') return 'blocked';
  if (['paused', 'human-gating', 'review-failed', 'reconciling'].includes(status)) return 'waiting';
  return 'working';
}
