import type { HarnessProfile } from '../contracts/harness-profile.js';
import type { NativeSeatQuota } from '../contracts/provider-usage-windows.js';
import type { LiveSessionUsage } from '../contracts/runs/session-usage.js';
import type { NativeSessionPlanCardClaim } from '../contracts/work-graph-cards.js';
import type {
  NativeResultSchema,
  NativeStructuredResult,
} from '../recipe/pipeline-visual-judgments.js';

import type {
  NativeAttachmentKind,
  NativeChatAttachmentInput,
  NativeChatAttachmentRef,
} from './native-attachment.js';
import type { NativeCommandReceipt, NativeCommandState } from './native-command-receipt.js';
import type { NativeSessionExecutionNode } from './native-node-dir.js';
import type {
  NativeSessionAnalyticsAccumulator,
  NativeSessionInstructions,
  NativeSessionOpeningPrompt,
  NativeSessionSubagentEvent,
  NativeTurnUsage,
} from './native-session-analytics.js';
import type { NativeSessionAdvertisedCommand } from './native-session-commands.js';
import type {
  NativeSessionAttributionClaim,
  NativeSessionHierarchy,
  NativeSessionLinkProjection,
  NativeSessionWorkLinksInput,
} from './native-session-links.js';
import type { NativeSessionObservableWorkRequest } from './native-session-observable-work.js';
import type { NativeSessionHostReport } from './native-session-summary.js';
import type {
  NativeSessionCompactionEvent,
  NativeSessionWorktree,
  NativeTurnChanges,
} from './native-session-turn-changes.js';
export type { NativeCommandReceipt, NativeCommandState } from './native-command-receipt.js';
export type {
  NativeNodeListDirEntry,
  NativeNodeListDirParams,
  NativeNodeListDirResult,
  NativeSessionExecutionNode,
} from './native-node-dir.js';
export {
  NATIVE_QUEUED_EDIT_MAX_BYTES,
  type NativeSessionEditQueuedParams,
  type NativeSessionEditQueuedResult,
  type NativeSessionSteerAllQueuedParams,
  type NativeSessionSteerAllQueuedResult,
} from './native-queued.js';
export type {
  NativeSessionAnalyticsAccumulator,
  NativeSessionEvictedSubagentSnapshot,
  NativeSessionEvictedSubagentTotals,
  NativeSessionInstructions,
  NativeSessionOpeningPrompt,
  NativeSessionSubagentEvent,
  NativeSessionSubagentMetric,
  NativeSessionSubagentUsage,
  NativeTurnTokens,
  NativeTurnUsage,
} from './native-session-analytics.js';
export { nativeTurnTokens } from './native-session-analytics.js';
export type * from './native-session-turn-changes.js';
export type { NativeSessionAdvertisedCommand };
export type { NativeSessionCommandSource } from './native-session-commands.js';
export * from './native-session-env.js';
export * from './native-session-links.js';
export * from './native-session-list.js';
export {
  NATIVE_SESSION_NAME_MAX_LENGTH,
  normalizeNativeSessionName,
} from './native-session-name.js';
export * from './native-session-quota.js';
export * from './native-session-summary.js';
import type {
  NativeProcessExitEvidence,
  NativeSessionWaiting,
} from './native-session-supervision.js';
export * from './native-session-supervision.js';

/** Server-derived audit metadata; never accepted as public launch parameters. */
export interface NativeSessionRequester {
  principalId: string;
  principalGeneration: number;
}

export type NativeApprovalMode = 'ask' | 'bypass';

/** Maintenance of an exact retained conversation, independent of task commands/verdicts. */
export interface NativeContextCompactionRequest {
  operationId: string;
  lineageId: string;
  packetDigest: string;
  nativeSessionId: string;
  focus: string;
}

export interface NativeContextCompactionEvidence {
  nativeSessionId: string;
  boundaryId: string;
  completedAt: string;
  preTokens?: number;
  postTokens?: number;
  durationMs?: number;
}

export interface NativeContextCompactionRecord {
  operationId: string;
  lineageId: string;
  packetDigest: string;
  nativeSessionId: string;
  focusSha256: string;
  status: 'pending' | 'confirmed' | 'unsupported' | 'unconfirmed';
  requestedAt: string;
  reason?: string;
  evidence?: NativeContextCompactionEvidence;
}

/** Native sessions are opt-in. Authentication and agent execution remain runner-owned. */
export interface NativeSessionCapabilities {
  modes: Array<'default' | 'plan'>;
  /** Separate from planning. Absent on hosts predating per-session tool policy. */
  approvalModes?: NativeApprovalMode[];
  streaming: boolean;
  tools: boolean;
  approvals: boolean;
  questions: boolean;
  interrupt: boolean;
  resume: boolean;
  /** Absent/false is unsupported; compaction never implies a new conversation. */
  contextCompaction?: boolean;
  /** Saved conversation may resume in a sibling worktree on the same execution host. */
  resumeAcrossWorkspaces?: boolean;
  resumeUnavailableReason?: string;
  /** Schemas accepted and validated through provider-native constrained results. */
  structuredResultSchemas?: NativeResultSchema[];
  /** Set by the host: `native.session.cancel` removes a queued message. Absent on older hosts. */
  cancelQueued?: boolean;
  /** Set by the host: `native.session.editQueued` updates a queued message in place. Absent on older hosts. */
  editQueued?: boolean;
  /** Set by the host: `native.session.steerAllQueued` coalesces and steers all queued messages. Absent on older hosts. */
  steerAllQueued?: boolean;
  /** Set by the adapter: a send with `delivery: 'steer'` can join the running turn. */
  steer?: boolean;
  /** Set by the adapter/host: attachment kinds accepted on `native.session.send`. */
  attachments?: NativeAttachmentKind[];
}

export interface NativeSessionCreateParams extends NativeSessionObservableWorkRequest {
  /** Omitted or local selects the gateway host; otherwise an authenticated execution node. */
  executionNodeId?: string;
  /** Named native account profile on this execution node; omitted preserves ambient behavior. */
  profileId?: string;
  /** Required with profileId; guards a selection made before a profile was replaced. */
  accountContextId?: string;
  runner: string;
  cwd: string;
  model?: string;
  effort?: string;
  mode?: 'default' | 'plan';
  /** Standalone sessions only. Omitted means bypass, or the saved mode when resuming. */
  approvalMode?: NativeApprovalMode;
  /** Pipeline reviewers bind this schema before their first command. */
  resultSchema?: NativeResultSchema;
  /** Exact native identity, never a live TUI takeover. */
  resumeSessionId?: string;
  /** Optional operator-assigned friendly alias for this standalone session. */
  name?: string;
  /** Optional operator-provided process environment overrides for standalone sessions. */
  env?: Record<string, string>;
  /** ADR-079 parent link; an unknown or cross-principal parent rejects the launch. */
  hierarchy?: NativeSessionHierarchy;
  /** ADR-079 initial manual work links, validated against per-session caps. */
  workLinks?: NativeSessionWorkLinksInput;
  /** Starts in a new worktree of the repository around `cwd`, not in `cwd` itself. */
  workspace?: NativeSessionWorktree;
}

export interface NativeSessionRenameParams extends NativeSessionTargetParams {
  /** Trimmed single-line friendly alias, or null / empty string to clear. */
  name: string | null;
}

export interface NativeSessionRenameResult {
  session: NativeSessionInfo;
}
export interface NativeSessionTargetParams {
  sessionId: string;
  executionNodeId?: string;
  /** Pin a worker view to its run, rather than adopting a successor's refreshed lease. */
  worker?: NativeWorkerControlTarget;
}

export interface NativeWorkerControlTarget {
  runId: string;
  contextId: string;
  generation: string;
  leaseId: string;
}

/** Explicit idle-session tool policy change. Worker launch settings remain authoritative. */
export interface NativeSessionSetApprovalModeParams extends NativeSessionTargetParams {
  approvalMode: NativeApprovalMode;
}

/** Idempotent initial creation. Older runtimes reject this operation without launching. */
export interface NativeSessionEnsureParams extends Omit<
  NativeSessionCreateParams,
  'resumeSessionId' | 'workspace'
> {
  /** Lowercase UUID prevents journal aliases on case-insensitive filesystems. */
  sessionId: string;
  /** Host-trusted directories readable without interactive prompts in sandboxed ask mode. */
  safeReadRoots?: string[];
  /** The chat this one continues on another target: the gateway checks its privacy tier. */
  continuesSessionId?: string;
}

/**
 * Run retention's request to a node that declares supportsSessionArchive, inside the gateway's
 * `native.session` envelope. Never a public gateway method.
 */
export const NATIVE_SESSION_ARCHIVE = 'native.session.archive';
export const NATIVE_SESSION_ARCHIVE_LIMIT = 50;
export type NativeSessionArchiveReceipt =
  | { sessionId: string; outcome: 'archived' | 'already-archived' | 'missing' }
  | { sessionId: string; outcome: 'kept'; reason: string };
export interface NativeNodeSessionEnvelope {
  owner: string;
  method: string;
  params: Record<string, unknown>;
  requester?: NativeSessionRequester;
  executable?: string;
  executables?: Record<string, string>;
  observe?: true;
  /** Sessions a launch may stop to refresh a host on another runtime. */
  hostRelease?: string[];
}
export interface NativeSessionReadParams extends NativeSessionTargetParams {
  after?: number;
  /** Standalone turn window. Replaces limit. Continue with the absolute after cursor. */
  lastTurns?: number;
  /** 1..500 events per page, default 200. */
  limit?: number;
}
export interface NativeSessionSendParams extends NativeSessionTargetParams {
  commandId: string;
  text: string;
  /** `steer`: join the running turn when supported; older hosts refuse rather than queue. */
  delivery?: 'steer';
  /**
   * Refuse the message with `NATIVE_SESSION_COMMAND_SUPERSEDED` unless this is still the chat's
   * newest command. The session host decides it together with the send. Not with `steer`.
   */
  expectedLastCommandId?: string;
  /** Staged attachments uploaded via `native.session.attachment.upload` for this session. */
  attachments?: NativeChatAttachmentInput[];
  /** Advisory sender session claim (ADR-079) when sent from inside another native session. */
  nativeSession?: NativeSessionAttributionClaim;
  /** Gateway admission fence verifying a Plan Lead card reply claim is still live before sending. */
  planCardClaim?: NativeSessionPlanCardClaim;
}
export interface NativeSessionSendResult {
  commandId: string;
  /** Durably queued for the next turn boundary; not submitted or accepted yet. */
  queued?: boolean;
  /** Submission was attempted or may have occurred; this is not native acceptance. */
  submitted: boolean;
  state: NativeCommandState;
  /** True only after native protocol evidence confirms acceptance. */
  accepted: boolean;
  /** Added to the running turn; it completes with that turn. */
  steered?: true;
}
/** Removes a message still queued for the next turn. A submitted message is refused: stop the turn. */
export interface NativeSessionCancelParams extends NativeSessionTargetParams {
  commandId: string;
}
export interface NativeSessionCancelResult {
  /** Failed, never submitted, with outcome `cancelled`. A repeated call returns the same receipt. */
  receipt: NativeCommandReceipt;
}
/** Passive command metadata, without a transcript page or prompt text. */
export interface NativeCommandObservation {
  session: NativeSessionInfo;
  receipt?: NativeCommandReceipt;
}

export interface NativeSessionResponse {
  decision?: 'approve' | 'deny';
  answers?: Record<string, string[]>;
}
export interface NativeSessionRespondParams
  extends NativeSessionTargetParams, NativeSessionResponse {
  requestId: string;
}
export interface NativeSessionInfo
  extends
    Partial<NativeProcessExitEvidence>,
    NativeSessionWaiting,
    NativeSessionHostReport,
    NativeSessionLinkProjection {
  /** Host-journal-confirmed reviewer identity. Absent on legacy hosts or uncertain writes. */
  workerLaunchDigest?: string;
  /** Durable maintenance receipts. Pending operations are reconciled, never replayed. */
  contextCompactions?: NativeContextCompactionRecord[];
  id: string;
  /** Operator-assigned friendly session alias (trimmed, single-line, unique among active sessions). */
  name?: string;
  /** Host generation, distinct from the native conversation identity. */
  generation: string;
  hostPid: number;
  /** Process group leader. Retained as historical evidence after cleanup. */
  processPid?: number;
  /** Non-secret argv marker for verifying process ownership before delayed cleanup. */
  processIdentity?: string;
  /** Wrapper group and observed descendants stopped; not exhaustive OS containment. */
  processStopped?: boolean;
  processStopReason?: 'process-exit' | 'process-missing' | 'process-missing-attested';
  error?: string;
  errorCode?: string;
  errorUserAction?: string;
  recovery?: string;
  /** Its host's stop cut it off and it has not run since: once ended, the next message resumes it. */
  resumesOnInput?: true;
  runner: string;
  nativeSessionId: string;
  /** Runner-reported saved transcript, when its transport exposes one. */
  nativeSessionPath?: string;
  /** False only for a fresh thread with no input submission; absent on older hosts.
   * Set true durably before the first runner write, including uncertain delivery. */
  nativeSessionHasInput?: boolean;
  ownerPrincipalId: string;
  requestedByPrincipalId?: string;
  requestedByPrincipalGeneration?: number;
  executionNodeId: string;
  accountContextId: string;
  profileId?: string;
  cwd: string;
  executable: string;
  version: string;
  /** Original requested model configuration; kept stable for idempotent retries. */
  model?: string;
  /** Effective model confirmed by the runner (e.g. ACP default when model was omitted). */
  observedModel?: string;
  mode: 'default' | 'plan';
  accountMode: 'native';
  /** Absent on older journals, whose policy is ask. Workers keep their launch policy. */
  approvalMode?: NativeApprovalMode;
  /** Host-trusted directories readable without prompts in ask mode; persisted across resume/rehydrate. */
  safeReadRoots?: string[];
  /** A timed-out native setter blocks input until the setting is explicitly confirmed. */
  approvalModePending?: NativeApprovalMode;
  resultSchema?: NativeResultSchema;
  effort?: string;
  /** Recovery must rebuild the trusted worker launch configuration through run controls. */
  workerManaged?: boolean;
  /** Current worker task's input lease; independent of process generation and command IDs. */
  workerLeaseId?: string;
  /** Effective question-tool setting of this worker process; absent on older hosts. */
  workerModelQuestions?: 'on' | 'off';
  capabilities: NativeSessionCapabilities;
  /** Slash commands and skills advertised by the runner or discovered in the session workspace. */
  availableCommands?: NativeSessionAdvertisedCommand[];
  /** Optional bounded system prompt and/or detected workspace instruction files. */
  instructions?: NativeSessionInstructions;
  /** Set when the session's running host is on an older runtime and will refresh on idle. */
  hostUpdatePending?: boolean;
  /** Provisional cumulative live session usage and cost summary, when observed by the host. */
  liveUsage?: LiveSessionUsage;
  /** Latest runner-reported seat quota windows emitted during this session (e.g. Claude rate_limit_event). */
  latestQuota?: NativeSeatQuota;
  state: 'starting' | 'idle' | 'waiting' | 'running' | 'closing' | 'closed' | 'failed';
  closedAt?: string; // When `state` became `closed`; absent on sessions older hosts closed.
}
export const NativeSessionEventTypes = {
  SESSION_STARTED: 'session.started',
  COMMAND_SUBMITTED: 'command.submitted',
  COMMAND_ACCEPTED: 'command.accepted',
  TURN_STARTED: 'turn.started',
  TEXT_DELTA: 'text.delta',
  THINKING_DELTA: 'thinking.delta',
  TOOL_STARTED: 'tool.started',
  TOOL_OUTPUT_DELTA: 'tool.output.delta',
  TOOL_COMPLETED: 'tool.completed',
  SUBAGENT_STARTED: 'subagent.started',
  SUBAGENT_UPDATED: 'subagent.updated',
  SUBAGENT_COMPLETED: 'subagent.completed',
  SUBAGENT_FAILED: 'subagent.failed',
  APPROVAL_REQUESTED: 'approval.requested',
  APPROVAL_RESOLVED: 'approval.resolved',
  QUESTION_REQUESTED: 'question.requested',
  PLAN_UPDATED: 'plan.updated',
  TURN_USAGE: 'turn.usage',
  QUOTA_UPDATED: 'quota.updated',
  ACCOUNT_SWITCHED: 'account.switched',
  MODEL_SWITCHED: 'model.switched',
  TURN_COMPLETED: 'turn.completed',
  TURN_CHANGES: 'turn.changes',
  FILES_RESTORED: 'files.restored',
  CONTEXT_COMPACTED: 'context.compacted',
  SESSION_CLOSED: 'session.closed',
  ERROR: 'error',
} as const;

/** What a tool call does, normalized by the runner adapter. Absent: an older host, or unknown. */
export type NativeToolKind = 'command' | 'file-edit' | 'file-read' | 'search' | 'web' | 'other';
/** Generic file-edit content, normalized by the adapter rather than either renderer. */
export interface NativeToolDiff {
  path: string;
  /** Null means the tool created the file. */
  oldText: string | null;
  newText: string;
}

export interface NativeSessionTool {
  /** The runner's own tool name, such as Bash or commandExecution. */
  name: string;
  /** Concise human-readable title summarizing the tool call, when provided by the adapter. */
  title?: string;
  input?: unknown;
  output?: unknown;
  diffs?: NativeToolDiff[];
  status?: string;
  kind?: NativeToolKind;
  /** The command line a `command` tool runs. */
  command?: string;
  /** Files the tool reads, edits or searches. */
  paths?: string[];
}

export interface NativePlanStep {
  text: string;
  status: 'pending' | 'in-progress' | 'completed';
}
/**
 * A runner's plan, normalized by its adapter. Each `plan.updated` carries the whole plan and
 * replaces the earlier plan of the same kind in that turn.
 */
export type NativeSessionPlan =
  /** The runner's working steps, with an optional note. */
  | { kind: 'checklist'; steps: NativePlanStep[]; text?: string }
  /** A plan proposed before acting, as markdown. */
  | { kind: 'proposal'; text: string };
export interface NativeSessionEvent {
  sessionId: string;
  sequence: number;
  generation: string;
  at: string;
  type: (typeof NativeSessionEventTypes)[keyof typeof NativeSessionEventTypes];
  commandId?: string;
  turnId?: string;
  nativeId?: string;
  text?: string;
  /** Optional elapsed reasoning duration in ms on `thinking.delta`. */
  durationMs?: number;
  /** Incremental live output chunk on `tool.output.delta`. */
  chunk?: string;
  /** Output stream label on `tool.output.delta`. */
  stream?: 'stdout' | 'stderr';
  tool?: NativeSessionTool;
  responseState?: 'unknown';
  request?: {
    id: string;
    title: string;
    detail?: string;
    /** Proposed action captured from the native tool event for this request. */
    tool?: NativeSessionEvent['tool'];
    questions?: Array<{
      id: string;
      prompt: string;
      options: Array<{ label: string; description?: string }>;
      multiSelect?: boolean;
    }>;
  };
  /**
   * On `approval.resolved`: the response this host delivered for the request. Absent when the
   * runner resolved the request without one, so its decision is unknown.
   */
  response?: NativeSessionResponse;
  /** On `plan.updated`. */
  plan?: NativeSessionPlan;
  /** On `turn.changes`, for the turn of `commandId`; on `files.restored`, what it changed. */
  changes?: NativeTurnChanges;
  status?: 'completed' | 'failed' | 'interrupted';
  /** Only a schema-bound completed provider turn may supply this value. */
  structuredResult?: NativeStructuredResult;
  /** On `turn.usage` and `turn.completed`: what the runner reported the turn used. */
  usage?: NativeTurnUsage;
  /** On `quota.updated`: structured seat quota windows reported by the runner. */
  quota?: NativeSeatQuota;
  /** On `context.compacted`: normalized compaction metadata across runners. */
  compaction?: NativeSessionCompactionEvent;
  /** On `subagent.*`: normalized subagent lifecycle, activity, and usage metadata. */
  subagent?: NativeSessionSubagentEvent;
  /** On `command.submitted` / `command.accepted`: safe metadata for sent attachments. */
  attachments?: NativeChatAttachmentRef[];
  /** On `session.started`: advertised slash commands and skills when known at startup. */
  availableCommands?: NativeSessionAdvertisedCommand[];
  errorCode?: string; /** Classified error code on `error` / failed `turn.completed` (e.g. `context-too-large`). */
  /** Runner-specific diagnostics; clients render normalized fields above. */
  data?: Record<string, unknown>;
}
export interface NativeSessionReadResult {
  session: NativeSessionInfo;
  events: NativeSessionEvent[];
  cursor: number;
  hasMore: boolean;
  totalTurns?: number; // Lifetime count on windowed reads.
  /** Earlier steers still unresolved or consumed inside this window. */
  priorSubmissions?: NativeSessionEvent[];
  /** Most recent 100 receipts, plus active follow-ups for windowed reads. */
  commands: NativeCommandReceipt[];
  pendingRequests: NativeSessionEvent[];
  /** Worker events retain absolute session sequences inside this task's lease window. */
  scope?: NativeWorkerHistoryScope;
  analytics?: NativeSessionAnalyticsAccumulator;
}

export interface NativeWorkerHistoryScope {
  leaseId: string;
  /** Exclusive first boundary; an omitted read cursor starts here. */
  startAfter: number;
  /** Inclusive last boundary, frozen when the lease transfers. */
  endAt: number;
  released: boolean;
}

/** Curated native choices; availability and billing remain account-owned. */
export interface NativeRunnerOption {
  runner: string;
  models: string[];
  /**
   * Per-node catalogs (Pi, OpenCode, Antigravity): the models each execution node lists, keyed like a
   * context's `executionNodeId`. A node with no entry has not listed yet and uses `models`.
   */
  nodeModels?: Record<string, string[]>;
  /** Display names keyed by stable model ID, when the runner's catalog supplies them. */
  modelLabels?: Record<string, string>;
  defaultModel: string;
  efforts?: string[];
  defaultEffort?: string | null;
  modes: Array<'default' | 'plan'>;
  /** Protocol-only agents cannot launch in terminal (tmux) transport. */
  nativeOnly?: boolean;
  /** Task dispatch and leased recovery are available in addition to standalone chat. */
  supportsWorkers?: boolean;
  /** Queued creation preserves the authenticated profile owner and transport. */
  supportsQueuedWorkers?: boolean;
  /** Managed static reviews enforce a read-only checkout without leasing an app slot. */
  supportsWorkspaceReviews?: boolean;
  /** Deterministic harness capability profile exposed by the gateway registry. */
  harnessProfile?: HarnessProfile;
}

/** The models a new session on `executionNodeId` can choose. */
export function nativeRunnerModels(
  option: Pick<NativeRunnerOption, 'models' | 'nodeModels'>,
  executionNodeId?: string,
): string[] {
  return (executionNodeId && option.nodeModels?.[executionNodeId]) || option.models;
}

/** Keep the default within a known node's listing, including saved global defaults. */
export function nativeRunnerDefaultModel(
  option: Pick<NativeRunnerOption, 'models' | 'nodeModels' | 'defaultModel'>,
  executionNodeId?: string,
): string {
  const listed = executionNodeId && option.nodeModels?.[executionNodeId];
  return listed && !listed.includes(option.defaultModel) ? (listed[0] ?? '') : option.defaultModel;
}
export interface NativeSessionCatalogResult {
  /** The gateway checks and forwards a chat's new model or runner; an older one ignores the check. */
  sessionTargets?: true;
  /** The gateway starts chats in new worktrees; an older one would use the folder itself. */
  newWorktrees?: true;
  /** The gateway restores a turn's files. */
  fileRestore?: true;
  executionNodes?: NativeSessionExecutionNode[];
  runners: NativeRunnerOption[];
  contexts: Array<{
    cwd: string;
    label: string;
    slotId?: string;
    project?: string;
    executionNodeId?: string;
    supportsProfiles?: boolean;
  }>;
}
export interface NativeWorkspacePathParams extends NativeSessionTargetParams {
  /** Relative to the session's recorded working directory, or absolute/`~/...` when `allowExternal` is true. */
  path: string;
  /** Opt-in preview from registered slots or configured folders for admins in Bypass. */
  allowExternal?: boolean;
}
export interface NativeWorkspaceExternalSource {
  kind: 'slot' | 'external';
  /** Registered slot id when `kind === 'slot'`, or a sanitized external label when `kind === 'external'`. */
  label: string;
  /** Canonical slot repository root when `kind === 'slot'`. */
  root?: string;
}
export interface NativeWorkspaceListResult {
  entries: Array<{ path: string; name: string; directory: boolean; ignored?: boolean }>;
  truncated: boolean;
}
export type NativeWorkspaceDiffScope = 'working-tree' | 'branch';
export interface NativeWorkspaceChangesParams extends NativeSessionTargetParams {
  scope?: NativeWorkspaceDiffScope;
  baseRef?: string;
}
export interface NativeWorkspaceDiffParams extends NativeWorkspacePathParams {
  scope?: NativeWorkspaceDiffScope;
  baseRef?: string;
}
export interface NativeWorkspaceChangesResult {
  repository?: boolean;
  files: Array<{ path: string; status: string; additions?: number; deletions?: number }>;
  truncated?: boolean;
  scope?: NativeWorkspaceDiffScope;
  baseRef?: string;
  availableBaseRefs?: string[];
}
/** One file's diff between a turn's checkpoints: the `turn.changes` or `files.restored` event at `sequence`. */
export interface NativeSessionTurnDiffParams extends NativeSessionTargetParams {
  sequence: number;
  /** One of that event's `files`. */
  path: string;
}
export interface NativeSessionTurnDiffResult {
  path: string;
  diff: string;
}
export type NativeWorkspaceMediaKind = 'image' | 'svg' | 'audio' | 'video' | 'pdf';
export interface NativeWorkspaceReadResult {
  path: string;
  content: string;
  /** Omitted or `'utf8'` for text/SVG files; `'base64'` for inline raster images. */
  encoding?: 'utf8' | 'base64';
  /** MIME type set for previewable media files (images, SVG, audio, video, PDF). */
  mimeType?: string;
  /** Media classification for previewable binary/vector assets. */
  mediaKind?: NativeWorkspaceMediaKind;
  /** Raw byte length on disk when supplied by the host. */
  sizeBytes?: number;
  /** Whether `content` was truncated (false for complete reads and media metadata). */
  truncated?: boolean;
  /** Line count when known (0 for binary media). */
  totalLines?: number;
  /** Present when the file was previewed read-only outside the session workspace. */
  externalSource?: NativeWorkspaceExternalSource;
  /** Present when `path` is a directory: bounded child entries whose paths reopen through the same read. */
  directory?: NativeWorkspaceListResult;
}
export interface NativeWorkspaceDiffResult {
  path: string;
  diff: string;
}
/** A durable source boundary. Worker pins never follow a successor lease. */
export interface NativeConversationCursor extends NativeSessionTargetParams {
  executionNodeId: string;
  /** A new detached host cannot splice a previous host's feed. */
  hostGeneration: string;
  generation: string;
  sequence: number;
}
export interface NativeSessionSubscribeParams extends NativeSessionTargetParams {
  after?: NativeConversationCursor;
}
export interface NativeConversationOmission {
  /** Projection row retaining the prefix. All omitted bytes remain in the authorized journal. */
  anchorSequence: number;
  after: number;
  through: number;
}
export interface NativeConversationPage extends NativeSessionReadResult {
  /** Metadata exceeding the stream budget remains available through an explicit
   * native.session.read of this same authorized target. Never auto-poll it. */
  metadataOmitted?: { commands: number; pendingRequests: number };
}
export interface NativeConversationReset extends NativeConversationPage {
  omissions?: NativeConversationOmission[];
  /** Read older original events with native.session.read, up to this boundary. */
  historyBefore: number;
  truncated: boolean;
  /** An oversized active segment continues in authorized journal pages after this sequence. */
  activePrefixAfter?: number;
  /** Earliest session prompt, pinned when earlier projection rows have been evicted. */
  openingPrompt?: NativeSessionOpeningPrompt;
  /** Highest sequence folded into a projected anchor past the next projected row. */
  coalescedThrough?: Record<number, number>;
}
export interface NativeConversationDeltaPage {
  events: NativeSessionEvent[];
  cursor: number;
  session?: NativeSessionInfo;
  commands?: NativeCommandReceipt[];
  pendingRequests?: NativeSessionEvent[];
  scope?: NativeWorkerHistoryScope;
  /** Null clears a previous omission notice. */
  metadataOmitted?: NativeConversationPage['metadataOmitted'] | null;
}
export type NativeConversationUpdate =
  | { kind: 'reset'; cursor: NativeConversationCursor; snapshot: NativeConversationReset }
  | { kind: 'replay'; cursor: NativeConversationCursor; page: NativeConversationPage }
  | { kind: 'delta'; cursor: NativeConversationCursor; page: NativeConversationDeltaPage }
  | { kind: 'terminal'; reason: 'resync-required' | 'source-unavailable' | 'access-denied' };
export type NativeConversationInitial = Exclude<NativeConversationUpdate, { kind: 'delta' }>;
export type NativeSessionSubscribeResult = NativeConversationInitial & { subscriptionId: string };
export type NativeSessionDeltaPayload = NativeConversationUpdate & { subscriptionId: string };
export interface NativeSessionUnsubscribeParams {
  subscriptionId: string;
}

export const NATIVE_CONVERSATION_LIMITS = {
  /** What a journal and a client keep of the live tail. */
  projectionRows: 400,
  projectionBytes: 832 * 1024,
  /** What a first open sends of that tail; `loadEarlier` pages the rest. */
  initialRows: 80,
  initialBytes: 96 * 1024,
  /** A safety cap: `projectionBytes` bounds the replay memory, `frameBytes` the replay itself. */
  replayEvents: 4096,
  frameBytes: 1024 * 1024,
  textBytes: 64 * 1024,
  flushMs: 50,
} as const;
