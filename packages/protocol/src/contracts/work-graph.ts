import type { BacklogCreateInput } from './backlog.js';
import type { WorkGraphCard } from './work-graph-cards.js';
import type { WorkGraphExecutionPolicy } from './work-graph-goal.js';
import type { WorkGraphSessionNodeSpec, WorkNodeSession } from './work-graph-session.js';

export * from './work-graph-cards.js';

export type WorkGraphStatus =
  | 'planning'
  | 'active'
  | 'paused'
  | 'waiting'
  | 'needs-attention'
  | 'done'
  | 'failed'
  | 'archived';

/**
 * Graph statuses the scheduler actually acts on. A `waiting` graph is still live —
 * its required edges gate execution exactly as an `active` graph's do — so anything
 * describing scheduler authority must treat both alike. Single definition because
 * the scheduler and the planning-context projection disagreeing produced briefs
 * that told agents a real dependency was "context only".
 */
export const SCHEDULER_AUTHORITATIVE_GRAPH_STATUSES: ReadonlySet<WorkGraphStatus> = new Set([
  'active',
  'waiting',
]);

export function isSchedulerAuthoritativeGraph(status: WorkGraphStatus): boolean {
  return SCHEDULER_AUTHORITATIVE_GRAPH_STATUSES.has(status);
}

export type WorkNodeStatus =
  | 'planned'
  | 'waiting'
  | 'ready'
  | 'queued'
  | 'running'
  | 'gated'
  | 'succeeded'
  | 'failed'
  | 'needs-attention'
  | 'skipped';

export type WorkEdgeStatus = 'pending' | 'satisfied' | 'failed' | 'waived';

export type WorkEdgeBlocks = 'start' | 'completion';

export type WorkNodeKind = 'backlog' | 'reference' | 'session';

export type WorkReferenceKind =
  | 'jira'
  | 'github-pr'
  | 'github-issue'
  | 'package-release'
  | 'artifact'
  | 'manual'
  | 'url'
  | 'other';

export type WorkReferenceStatus =
  | 'unknown'
  | 'pending'
  | 'blocked'
  | 'satisfied'
  | 'failed'
  | 'waived';

export type NodeFailurePolicy = 'halt' | 'skip-dependents' | 'isolate';

export interface WorkGraphSource {
  kind: 'manual' | 'external-import';
  ref?: string;
  url?: string;
}

export interface SchedulerLease {
  leaseOwner?: string;
  leaseUntil?: string;
  lastTickAt?: string;
}

export interface WorkGraph {
  id: string;
  version: 1;
  project: string;
  title: string;
  source: WorkGraphSource;
  tags?: string[];
  /** Marks this graph as pinned in workspace selectors. */
  pinned?: boolean;
  /** Designates this graph as the default live workspace graph for the named project. */
  defaultForProject?: string;
  status: WorkGraphStatus;
  defaultFailurePolicy: NodeFailurePolicy;
  scheduler: SchedulerLease;
  createdAt: string;
  updatedAt: string;
  retryHistory?: WorkGraphRetryRecord[];
  /** ADR-078 AFK goal envelope; constrains dispatch only while `state === 'active'`. */
  executionPolicy?: WorkGraphExecutionPolicy;
}

export interface WorkGraphRetryRecord {
  reason: string;
  previousStatus: WorkGraphStatus;
  retriedAt: string;
}

export interface WorkNode {
  id: string;
  graphId: string;
  kind: WorkNodeKind;
  backlogItemId?: string;
  reference?: WorkNodeReference;
  /** Present on `session` nodes; status is projected from gateway session/run lifecycle. */
  session?: WorkNodeSession;
  tags?: string[];
  status: WorkNodeStatus;
  currentFamilyId?: string;
  currentRootRunId?: string;
  latestRunId?: string;
  schedulerAuthorizedAt?: string;
  supersededFamilyIds?: string[];
  baseRef?: string;
  upstreamBaseNodeIds?: string[];
  /** Optional execution slot pin for drag-and-drop slot swimlanes (omitted = auto pool). */
  pinnedSlotId?: string;
  /** Relative priority/order within a swimlane (lower runs earlier). */
  laneOrder?: number;
  waitingOn: WaitingReason[];
  onFailure?: NodeFailurePolicy;
  updatedAt: string;
}

export interface WorkNodeReference {
  kind: WorkReferenceKind;
  title: string;
  ref: string;
  status: WorkReferenceStatus;
  url?: string;
  project?: string;
  owner?: string;
  evidence?: string;
  labels?: string[];
  updatedAt?: string;
}

/**
 * Canonical stacked-PR unlock trigger for `published` edges: `'pr-opened'`
 * unlocks the downstream node as soon as the upstream node has an open pushed PR
 * (including while the parent run is parked in `ci-watching`) and inherits the
 * parent's pushed head branch as its stack base.
 */
export type PublishedEdgeTrigger = 'pr-opened';

export type EdgeCondition =
  | { kind: 'family-done'; outcome?: 'success' | 'terminal' }
  | { kind: 'merged'; targetRef?: string }
  /**
   * The upstream run has a PR whose head branch is pushed to origin. This is the
   * stack edge: the downstream node branches from that head and targets it.
   * Defaults to unlocking on PR open (`trigger: 'pr-opened'`), including while
   * the parent run is parked in `ci-watching`.
   */
  | { kind: 'published'; trigger?: PublishedEdgeTrigger }
  | { kind: 'manual'; gateId: string }
  | { kind: 'reference-status'; status?: WorkReferenceStatus };

/** Returns true when an edge condition unlocks a stacked child on upstream PR open. */
export function isStackUnlockCondition(condition: EdgeCondition): boolean {
  return condition.kind === 'published';
}

/**
 * Returns true when an edge represents a stacked-PR branch relationship:
 * either explicitly marked `inheritBranchBase: true` or a `published`
 * (`pr-opened`) edge unless `inheritBranchBase` is explicitly `false`.
 */
export function isStackedPrEdge(edge: Pick<WorkEdge, 'condition' | 'inheritBranchBase'>): boolean {
  if (edge.inheritBranchBase === false) return false;
  return edge.inheritBranchBase === true || isStackUnlockCondition(edge.condition);
}

export type StackedRestackAction = 'rebase-onto-parent' | 'retarget-to-default-branch';

export type StackedRestackTriggerKind = 'restack' | 'retarget-base';

export interface StackedRestackContext {
  graphId: string;
  edgeId: string;
  parentNodeId: string;
  childNodeId: string;
  childRunId?: string;
  parentPrNumber: number;
  parentBranch: string;
  /** Observed upstream head commit SHA when action is `'rebase-onto-parent'`. */
  parentHeadSha?: string;
  /** Observed upstream merge commit SHA when action is `'retarget-to-default-branch'`. */
  parentMergedSha?: string;
  /** Default branch to retarget the child PR onto when the parent merged (e.g. `'main'`). */
  targetBaseBranch?: string;
  action: StackedRestackAction;
  triggerKind: StackedRestackTriggerKind;
  /** Stable deduplication key scoped per `(childNodeId, parentHeadSha | parentMergedSha)`. */
  dedupeKey: string;
}

export type UnlockAction =
  | { kind: 'enqueue' }
  | { kind: 'mark-ready' }
  | { kind: 'rebase-onto'; flow: 'update-branch' | 'pr-complete' };

export interface GraphGateResolution {
  graphId?: string;
  gateId: string;
  nodeId?: string;
  edgeId?: string;
  reason: string;
  decision: 'approved' | 'rejected' | 'waived';
  resolvedAt: string;
}

export interface EdgeEvidence {
  mergeSha?: string;
  prNumber?: number;
  /** Pushed head branch of the upstream PR inherited as stack base. */
  headBranch?: string;
  /** Observed head commit SHA of the upstream PR. */
  headSha?: string;
  referenceStatus?: WorkReferenceStatus;
  referenceRef?: string;
  manualResolution?: GraphGateResolution;
  observedAt: string;
}

export interface WorkEdge {
  id: string;
  graphId: string;
  fromNodeId: string;
  toNodeId: string;
  condition: EdgeCondition;
  blocks?: WorkEdgeBlocks;
  required: boolean;
  /** When true, the downstream child inherits the upstream PR's pushed branch as its base. */
  inheritBranchBase?: boolean;
  status: WorkEdgeStatus;
  evidence?: EdgeEvidence;
  unlock: UnlockAction;
  lastEvaluatedAt?: string;
}

export interface WaitingReason {
  kind: 'upstream' | 'manual-gate' | 'resource' | 'retry-backoff' | 'policy';
  edgeId?: string;
  upstreamNodeId?: string;
  detail: string;
}

export interface WorkGraphActionLedgerEntry {
  key: string;
  graphId: string;
  nodeId: string;
  actionKind: UnlockAction['kind'] | StackedRestackTriggerKind;
  readinessVersion: string;
  status: 'started' | 'completed' | 'failed';
  startedAt: string;
  completedAt?: string;
  result?: string;
}

export interface WorkGraphSnapshot {
  graph: WorkGraph;
  nodes: WorkNode[];
  edges: WorkEdge[];
  gates: GraphGateResolution[];
  ledger: WorkGraphActionLedgerEntry[];
  /** Number of persisted Lead custom cards on this graph (present on both list and detail projections). */
  cardCount?: number;
  /** Bounded Co-Pilot Lead custom cards (included on detail projections; fetched via `workGraph.card.list` from list views). */
  cards?: WorkGraphCard[];
}

export interface WorkGraphProjection extends WorkGraphSnapshot {}

export const WORK_GRAPH_ERROR_CODES = {
  CYCLE: 'WORK_GRAPH_CYCLE',
  INVALID_PARAMS: 'INVALID_PARAMS',
} as const;

export type WorkGraphErrorCode =
  (typeof WORK_GRAPH_ERROR_CODES)[keyof typeof WORK_GRAPH_ERROR_CODES];

export interface WorkGraphCreateInput {
  id?: string;
  project: string;
  title: string;
  source?: WorkGraphSource;
  tags?: string[];
  pinned?: boolean;
  defaultForProject?: string;
  defaultFailurePolicy?: NodeFailurePolicy;
}

export interface WorkGraphAddNodeInput {
  graphId: string;
  kind?: WorkNodeKind;
  backlogItemId?: string;
  reference?: WorkNodeReference;
  /**
   * Required for `kind: 'session'`. Session nodes are observational, may be added to a live
   * graph, and are idempotent per `(executionNodeId, nativeSessionId)`: re-adding updates them.
   */
  session?: WorkGraphSessionNodeSpec;
  id?: string;
  tags?: string[];
  onFailure?: NodeFailurePolicy;
}

export interface WorkGraphBatchNodeInput extends Omit<WorkGraphAddNodeInput, 'graphId'> {
  pinnedSlotId?: string;
  laneOrder?: number;
  /** Optional inline backlog creation payload for bulk ticket intake. */
  createBacklog?: Omit<BacklogCreateInput, 'project'> & { project?: string };
}

export interface WorkGraphAddNodesBatchInput {
  graphId: string;
  items: WorkGraphBatchNodeInput[];
}

export interface WorkGraphAddEdgeInput {
  graphId: string;
  fromNodeId: string;
  toNodeId: string;
  id?: string;
  condition: EdgeCondition;
  blocks?: WorkEdgeBlocks;
  required?: boolean;
  inheritBranchBase?: boolean;
  unlock?: UnlockAction;
}

export interface WorkGraphUpsertEdgeSpec {
  id?: string;
  fromNodeId: string;
  toNodeId: string;
  condition: EdgeCondition;
  blocks?: WorkEdgeBlocks;
  required?: boolean;
  inheritBranchBase?: boolean;
  unlock?: UnlockAction;
}

export interface WorkGraphUpsertEdgeInput {
  graphId: string;
  edge: WorkGraphUpsertEdgeSpec;
}

export interface WorkGraphRemoveEdgeInput {
  graphId: string;
  edgeId?: string;
  fromNodeId?: string;
  toNodeId?: string;
  blocks?: WorkEdgeBlocks;
}

export interface WorkGraphReorderLaneInput {
  graphId: string;
  /** Target slot to pin nodes to, or `null` to unpin back to the project pool. */
  slotId: string | null;
  /** Ordered backlog node IDs in this lane (first runs highest priority). */
  orderedNodeIds: string[];
}

export interface WorkGraphUpdateNodeInput {
  graphId: string;
  nodeId: string;
  status?: WorkNodeStatus;
  reference?: WorkNodeReference | null;
  tags?: string[] | null;
  onFailure?: NodeFailurePolicy | null;
  baseRef?: string | null;
  upstreamBaseNodeIds?: string[] | null;
  /** Session nodes only: patch the binding (identity fields are immutable). */
  session?: Partial<Pick<WorkGraphSessionNodeSpec, 'slotId' | 'runId' | 'role' | 'label'>>;
}

/** `workGraph.archive` / `workGraph.delete`: refused while graph runs are executing unless forced. */
export interface WorkGraphDismissInput {
  graphId: string;
  /** Archive or delete even though graph runs are still executing (their Runs are kept). */
  force?: boolean;
}

export interface WorkGraphDismissOutcome {
  graphId: string;
  status: 'archived' | 'deleted';
  /** Queued dispatch rows for this graph that were cancelled. */
  cancelledQueueItems: number;
}

export interface WorkGraphListParams {
  project?: string;
  status?: WorkGraphStatus;
  tags?: string[];
  includeArchived?: boolean;
  pinnedOnly?: boolean;
  defaultForProject?: string;
  /** Only graphs with a `session` node bound to this native session id. */
  nativeSessionId?: string;
}

export interface WorkGraphStackSplitSliceInput {
  /** Short title for this PR slice. */
  title: string;
  /** Optional focused scope summary or acceptance criteria for this slice. */
  summary?: string;
  /** Optional module/file hints scoped to this slice. */
  scopeHints?: string[];
  /** Optional tags attached to this slice's node and backlog payload. */
  tags?: string[];
}

export interface WorkGraphProposeStackSplitInput {
  /** Optional existing work graph ID to preview against (never mutated). */
  graphId?: string;
  /** Target project slug (required when `graphId` is omitted). */
  project?: string;
  /** Optional source ticket reference (e.g. `PROJ-123` or `#456`). */
  ticket?: string;
  /** High-level title of the ticket or feature to split into stacked PRs. */
  title: string;
  /** Optional specification/description used when deriving slices automatically. */
  description?: string;
  /** Optional explicit 2–5 slice breakdown. When omitted, derived deterministically. */
  slices?: WorkGraphStackSplitSliceInput[];
  /** Desired number of derived slices (integer 2–5, default 3). Ignored when `slices` is given. */
  maxSlices?: number;
  /** Optional slot ID to pin proposed nodes to in the batch preview. */
  pinnedSlotId?: string;
  /** Optional tags applied to every proposed node. */
  tags?: string[];
}

export interface WorkGraphStackSplitProposedNode {
  /** Deterministic preview node ID usable in `addNodesBatch` and `upsertEdge`. */
  nodeId: string;
  /** 1-based stack order (1 = base PR, N = top PR). */
  order: number;
  title: string;
  summary: string;
  scopeHints?: string[];
  tags?: string[];
  /** Ready-to-apply `workGraph.addNodesBatch` item payload. */
  batchItem: WorkGraphBatchNodeInput;
}

export interface WorkGraphStackSplitProposedEdge {
  /** Deterministic preview edge ID. */
  edgeId: string;
  fromNodeId: string;
  toNodeId: string;
  kind: 'stacked-pr';
  unlockOn: PublishedEdgeTrigger;
  inheritBranchBase: true;
  /** Ready-to-apply `workGraph.upsertEdge` edge specification. */
  edgeSpec: WorkGraphUpsertEdgeSpec;
}

export interface WorkGraphStackSplitProposal {
  /** Deterministic proposal identifier derived from normalized inputs. */
  proposalId: string;
  project: string;
  graphId?: string;
  ticket?: string;
  sourceTitle: string;
  /** Ordered sequence of 2–5 scoped child nodes (index 0 = stack base). */
  nodes: WorkGraphStackSplitProposedNode[];
  /** Linear `stacked-pr` chain linking consecutive nodes (`nodes[i] -> nodes[i + 1]`). */
  edges: WorkGraphStackSplitProposedEdge[];
}
