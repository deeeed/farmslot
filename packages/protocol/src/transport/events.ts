// Event definitions — server pushes to subscribed clients

import type { ResourceKey, ResourceRevision } from '../client-cache/index.js';
import type {
  AgentRole,
  BacklogItem,
  ChatMessage,
  FleetStatus,
  MachineHealth,
  MachineParkRecord,
  MonitorViolation,
  PendingDecision,
  PRStatus,
  QueueItem,
  ResourceStateUpdate,
  Run,
  RuntimeCapabilityLifecycleEvent,
  ScriptComplete,
  ScriptOutput,
  SlotEntity,
  SlotStatus,
  StreamFrame,
  StreamStatus,
  TerminalData,
  WorkGraphProjection,
} from '../contracts/index.js';
import type { PeerVersionDeclaration } from '../peer-versions.js';
import type { CIWatchFixProgress, CIWatchFixTrigger, CIWatchPhase } from '../recipes/step-io.js';
import type {
  FileTransferProgress,
  TaskProgressResult,
  TerminalInputDelivery,
  WorkerSessionHistoryDeltaPayload,
} from '../rpc/index.js';
import type { TmuxWorkerRef } from '../rpc/tmux.js';

import type { WorkerSignal } from './signal.js';

export const Events = {
  NATIVE_SESSION_DELTA: 'native.session.delta',
  NATIVE_SESSION_CARD_RECEIPTS_CHANGED: 'native.session.cardReceipts.changed',
  NATIVE_SESSION_OUTLINE_CHANGED: 'native.session.outline.changed',
  NATIVE_SESSION_WATCHES_CHANGED: 'native.session.watches.changed',
  NATIVE_SESSION_QUOTA_STOPPED: 'native.session.quota.stopped',
  RESOURCE_CHANGED: 'resource.changed',
  // Fleet state changes
  FLEET_UPDATED: 'fleet.updated',
  FLEET_HEALTH_UPDATED: 'fleet.health.updated',
  SLOT_CHANGED: 'slot.changed',
  // Script execution streaming
  SCRIPT_OUTPUT: 'script.output',
  SCRIPT_COMPLETE: 'script.complete',

  // Slot prepare streaming: phase/profile provenance (ADR-037); raw output rides SCRIPT_OUTPUT.
  SLOT_PREPARE_STEP: 'slot.prepare.step',
  SLOT_PREPARE_DONE: 'slot.prepare.done',

  // Fleet bulk refresh (FLEET_REFRESH_SLOTS)
  FLEET_REFRESH_SCHEDULED: 'fleet.refresh.scheduled',
  FLEET_REFRESH_SLOT_UPDATE: 'fleet.refresh.slot-update',
  FLEET_REFRESH_SUMMARY: 'fleet.refresh.summary',

  // Terminal streaming
  TERMINAL_DATA: 'terminal.data',
  TERMINAL_MODE: 'terminal.mode',
  TERMINAL_EXITED: 'terminal.exited',
  WORKER_SESSION_HISTORY_DELTA: 'worker.session.history.delta',

  // PR updates
  PR_UPDATED: 'pr.updated',
  PR_LIST_UPDATED: 'pr.list.updated',
  PR_WATCH_UPDATED: 'prWatch.updated',
  PR_WATCH_POLICY_UPDATED: 'prWatch.policy.updated',
  PR_PUSH_UPDATED: 'prPush.updated',

  // Decisions
  DECISION_NEW: 'decision.new',
  DECISION_RESOLVED: 'decision.resolved',
  DECISION_UPDATED: 'decision.updated',

  MONITOR_VIOLATION: 'monitor.violation',

  // Nodes (per-machine daemon)
  NODE_CONNECTED: 'node.connected',
  NODE_DISCONNECTED: 'node.disconnected',
  NODE_VERSION_MISMATCH: 'node.version.mismatch',

  // Task progress
  TASK_PROGRESS_UPDATED: 'task.progress.updated',

  // Worker signal (push-based completion/status)
  WORKER_SIGNAL: 'worker.signal',

  // Tmux worker inventory/status (node-pushed; gateway-enriched)
  TMUX_WORKER_INVENTORY_UPDATED: 'tmux.worker.inventory.updated',

  // Workspace
  WORKSPACE_METRO_DATA: 'workspace.metro.data',

  // Stream (`stream.tierChanged`: ADR-081 per-viewer focus cap, `StreamTierChangedPayload`)
  STREAM_FRAME: 'stream.frame',
  STREAM_STATUS: 'stream.status',
  STREAM_TIER_CHANGED: 'stream.tierChanged',
  DEVICE_CONTROL_CHANGED: 'device.control.changed',

  QUEUE_UPDATED: 'queue.updated',

  // Backlog
  BACKLOG_UPDATED: 'backlog.updated',

  // Work graph
  WORK_GRAPH_UPDATED: 'workGraph.updated',

  // CI
  CI_CHECK_UPDATED: 'ci.check.updated',

  // Runs
  RUN_CREATED: 'run.created',
  RUN_UPDATED: 'run.updated',
  RUN_COMPLETED: 'run.completed',
  RUN_STEP_COMPLETED: 'run.step.completed',
  RUN_DECISION_NEW: 'run.decision.new',
  RUN_DECISION_RESOLVED: 'run.decision.resolved',
  RUN_DECISION_UPDATED: 'run.decision.updated',
  RUN_DELETED: 'run.deleted',
  RUN_IMPROVEMENT_FAILED: 'run.improvement.failed',
  RUN_PROVIDER_FALLBACK: 'run.provider.fallback',

  // Machine-scoped pause/release/restore progress
  MACHINE_PAUSE_UPDATED: 'machine.pause.updated',

  // Connection
  HELLO: 'hello',

  // Co-Pilot Chat
  CHAT_MEMORY_SAVED: 'chat.memory.saved',
  COPILOT_OBSERVER_NOTIFICATION: 'copilot.observer.notification',
  COPILOT_RUNTIME_UPDATED: 'copilot.runtime.updated',

  // Node Health
  NODE_HEALTH_UPDATED: 'node.health.updated',

  // Resource Health
  RESOURCE_STATUS_UPDATED: 'resource.status.updated',
  RESOURCE_RELAUNCHED: 'resource.relaunched',
  RUNTIME_CAPABILITY_LIFECYCLE: 'runtime.capability.lifecycle',

  // Fleet Thumbnails
  FLEET_THUMBNAILS_UPDATED: 'fleet.thumbnails.updated',

  // GitHub API observability
  GITHUB_RATE_LIMIT: 'github.rateLimit',

  // LLM auth (browser-based login progress)
  LLM_AUTH_LOGIN_PROGRESS: 'llm.auth.login.progress',
  // Large remote file transfer progress (node ↔ gateway ↔ CC)
  FILE_TRANSFER_PROGRESS: 'file.transfer.progress',
  PACKS_AUTO_UPDATE_UPDATED: 'packs.autoUpdate.updated',
  PROJECT_OPERATION_STEP: 'project.operation.step',
  /** Personal state; delivered only to the identity it belongs to. */
  OPERATOR_PREFS_UPDATED: 'operator.prefs.updated',
  OPERATOR_PINS_UPDATED: 'operator.pins.updated',
  OPERATOR_QUICK_ASKS_UPDATED: 'operator.quickAsks.updated',
  /** A member's own board, requests or machines changed. It carries no rows: the member reads them. */
  MEMBER_WORKSPACE_UPDATED: 'member.workspace.updated',
  /** The review requests waiting for a team changed. Administrators only, without rows. */
  PR_REVIEW_HELD_UPDATED: 'prReview.held.updated',
  /** A member's machine joined, waits, was answered or left. Administrators only, without rows. */
  NODE_ENROLLMENT_UPDATED: 'node.enrollment.updated',
} as const;

// ─── Event payload types ───
// Every event subscriber gets a typed payload via GatewayClient.subscribe<T>()

/**
 * The entity behind a per-entity key on resource.changed (ADR-071 Amendment 4). `version` is the
 * entity's content version after this change. `entity` is present when the version changed since
 * the key's previous notification and the bodies of the publication fit
 * CHANGED_ENTITY_MAX_BYTES together; without it a client holding `version` has nothing to do
 * and any other client reads the id. Bodies are untrusted: clients admit them only through the
 * client-cache entity guards.
 */
export type ChangedEntity =
  | { family: 'slot'; version: string; entity?: SlotEntity }
  | { family: 'upstream'; version: string; entity?: PRStatus }
  | { family: 'node'; version: string; entity?: MachineHealth };

export interface ResourceChangeEntry {
  key: ResourceKey;
  revision: ResourceRevision;
  kind: 'updated' | 'deleted';
  /** Per-entity keys of entity-sync collections only; absent on deletions. */
  changedEntity?: ChangedEntity;
  /**
   * Entity-sync collection keys only: advances when the collection's id set or its non-entity
   * fields change. A client whose listing reflects this marker needs no versions read.
   */
  membershipRevision?: number;
}

/** Change notification; clients reread through existing methods or apply a pushed entity. */
export interface ResourceChangedPayload {
  version: 1;
  /** Opaque gateway process identity; revisions are never compared across epochs. */
  epoch: string;
  changes: ResourceChangeEntry[];
}

export interface FleetUpdatedPayload {
  fleet: FleetStatus;
}

export interface SlotChangedPayload {
  slot: SlotStatus;
}

export interface ScriptOutputPayload extends ScriptOutput {}

export interface ScriptCompletePayload extends ScriptComplete {}

export interface RuntimeCapabilityLifecyclePayload {
  event: RuntimeCapabilityLifecycleEvent;
}

export interface SlotPrepareStepPayload {
  requestId: string;
  slotId: string;
  name: string;
  detail: string;
}

export interface TerminalDataPayload extends TerminalData {}

export interface TerminalModePayload {
  slotId?: string;
  worker?: TmuxWorkerRef;
  runId?: string;
  role?: AgentRole;
  contextId?: string;
  mode: string;
  inputDelivery?: TerminalInputDelivery;
}

export interface TerminalExitedPayload {
  slotId?: string;
  worker?: TmuxWorkerRef;
  /** Present for an adopted worker subscription on the receiving connection. */
  workerSubscriptionSeq?: number;
  runId?: string;
  role?: AgentRole;
  contextId?: string;
  exitCode: number;
}

export interface WorkerSessionHistoryDeltaEventPayload extends WorkerSessionHistoryDeltaPayload {}

export interface PRUpdatedPayload {
  pr: PRStatus;
}

/**
 * The gateway finished a refresh of its warm PR list. `prs` is present only when the list changed
 * and replaces the client's copy; without it the client records `fetchedAt` and clears `refreshing`.
 * `error` means the refresh failed and the list the client holds (fetched at `fetchedAt`, if any)
 * is unchanged and possibly old.
 */
export interface PRListUpdatedPayload {
  fetchedAt?: string;
  prs?: PRStatus[];
  error?: string;
}

export interface DecisionNewPayload {
  decision?: PendingDecision;
  slotId?: string | null;
  runId?: string;
  // Some emitters spread the decision fields directly onto the payload root
  id?: string;
  type?: string;
  title?: string;
  description?: string;
  context?: Record<string, unknown>;
  actions?: PendingDecision['actions'];
  createdAt?: string;
}

export interface DecisionResolvedPayload {
  id?: string;
  decisionId?: string;
}

export interface DecisionUpdatedPayload {
  decision: PendingDecision;
  runId?: string;
}

export interface MonitorViolationPayload {
  violation: MonitorViolation;
}

export interface NodeConnectedPayload extends PeerVersionDeclaration {
  machine: string;
  pid: number;
  protocolVersion?: string;
  versionMatch?: boolean;
  compatibilityReason?: string;
  capabilities?: import('../recipe/common.js').RecipeRuntimeCapabilityDeclaration[];
}

export interface NodeDisconnectedPayload {
  machine: string;
}

export interface NodeVersionMismatchPayload {
  machine: string;
  nodeVersion: string;
  gatewayVersion: string;
}

export interface TaskProgressUpdatedPayload {
  slotId: string;
  runId: string | null;
  role?: AgentRole;
  contextId?: string;
  /** Child units only (`role: 'subtask'`): the parent checklist basename the unit hangs off. */
  parentChecklist?: string;
  progress: TaskProgressResult;
}

export interface WorkerSignalPayload {
  slotId: string;
  runId?: string | null;
  role?: AgentRole;
  contextId?: string;
  signal: WorkerSignal;
}

export interface TmuxWorkerInventoryUpdatedPayload {
  result: import('../rpc/tmux.js').TmuxWorkerListResult;
}

export interface WorkspaceMetroDataPayload {
  slotId: string;
  data: string;
}

export interface StreamFramePayload extends StreamFrame {}

export interface StreamStatusPayload extends StreamStatus {}

export interface QueueUpdatedPayload {
  items: QueueItem[];
}

export interface BacklogUpdatedPayload {
  items: BacklogItem[];
}

export interface CiCheckSummary {
  total: number;
  passed: number;
  failed: number;
  pending: number;
  /** Optional: absent in persisted run outputs written before skipped tracking. */
  skipped?: number;
}

export interface CiCheckUpdatedPayload {
  runId: string;
  prNumber: number;
  checkSummary: CiCheckSummary;
  recommendation: string;
  passedNames: string[];
  failedNames: string[];
  pendingNames: string[];
  pollCount: number;
  pollIntervalMs?: number;
  lastCheckedAt?: string;
  phase?: CIWatchPhase;
  fixInProgress?: boolean;
  fixTrigger?: CIWatchFixTrigger;
  fixProgress?: CIWatchFixProgress;
  activeTaskFile?: string | null;
  nextPollAt?: string | null;
  lastSignalAt?: string | null;
  dedupReason?: string | null;
  lastFixCommitSha?: string | null;
  timeoutWindowStartedAt?: string;
  progressTimeoutAt?: string;
  totalTimeoutAt?: string;
  lastProgressAt?: string;
  lastProgressReason?: string;
}

export interface RunCreatedPayload {
  run: Run;
}

/** What `run.updated` carries on the wire: which run changed and its lifecycle. */
export type RunUpdateNotice = Pick<Run, 'id' | 'project' | 'status' | 'slotId' | 'updatedAt'>;

/** Read the rest of the run with `run.get`; entity-sync clients reread it on its resource change. */
export interface RunUpdatedPayload {
  run: RunUpdateNotice;
}

export interface RunCompletedPayload {
  run: Run;
}

export interface RunStepCompletedPayload {
  runId: string;
  stepName: string;
  run?: Run;
}

export interface RunDecisionNewPayload {
  runId: string;
  decision: PendingDecision;
  slotId?: string | null;
}

export interface RunDecisionResolvedPayload {
  runId: string;
  decisionId: string;
}

export interface RunImprovementFailedPayload {
  runId: string;
  error: string;
}

export interface RunDeletedPayload {
  runId: string;
}

export interface MachinePauseUpdatedPayload {
  machine: string;
  operationId: string;
  record: MachineParkRecord;
}

/** The connection is admitted. Clients read the fleet themselves; `hello` carries nothing. */
export type HelloPayload = Record<string, never>;

export interface ChatResponsePayload {
  sessionId: string;
  seq?: number;
  state: 'delta' | 'final' | 'error' | 'aborted';
  text?: string;
  statusText?: string;
  message?: ChatMessage;
  suggestedActions?: ChatMessage['suggestedActions'];
  errorMessage?: string;
}

export interface ChatMemorySavedPayload {
  path: string;
  sessionId?: string;
}

export interface CopilotObserverNotificationPayload {
  id: string;
  ts: string;
  type: string;
  severity: 'warn' | 'error';
  summary: string;
  slotId?: string;
  runId?: string;
}

export interface NodeHealthUpdatedPayload {
  machine: string;
  health: MachineHealth;
}

export interface ResourceStatusUpdatedPayload {
  slotId: string;
  resources: ResourceStateUpdate[];
}

// Emitted by the node when a pid-file watcher observes a
// running -> stopped -> running cycle inside a short coalescing window.
// Consumers rebind streams to `newPid` instead of re-subscribing.
export interface ResourceRelaunchedPayload {
  slotId: string;
  resourceId: string;
  oldPid: number;
  newPid: number;
  at: string;
}

export type { GitHubQuotaObservation, GitHubRateLimitPayload } from './github-quota.js';

export interface FleetThumbnail {
  data: string;
  width: number;
  height: number;
  ts: number;
}

export interface FleetThumbnailsUpdatedPayload {
  thumbnails: Record<string, FleetThumbnail>;
}

export interface WorkGraphUpdatedPayload {
  graph: WorkGraphProjection;
}

export interface FileTransferProgressPayload extends FileTransferProgress {}
