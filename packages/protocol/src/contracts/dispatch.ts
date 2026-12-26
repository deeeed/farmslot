import type { AcceptanceCriterionRef } from './acceptance.js';
import type { TaskTemplateSelection } from './evals.js';
import type {
  DevInteractiveProfile,
  FlowType,
  ReviewMode,
  ReviewPolicy,
  ReviewRequestContext,
  ReviewSequence,
  ReviewValidationDepth,
  RunCompletionPolicy,
  RunLane,
  RunPipelineReviewPolicy,
  RunStartRefProvenance,
} from './runs.js';
import type { ProfileFitSuggestion } from './validation-plan.js';

export type QueueItemKind = 'dispatch' | 'eval-cell' | 'restore';

export type QueueRestoreTrigger =
  | 'decision-resolved'
  | 'ci-failed'
  | 'review-feedback'
  | 'manual'
  | 'upstream-unblocked'
  | 'restack'
  | 'retarget-base';

export interface QueueVerifiedAttestationReceipt {
  approver: import('./run-gate-readiness.js').EvidenceAttestationApprover;
  actionId: string;
  decisionId: string;
  packageHash: string;
  authorizedAt: string;
  /** Authenticated human principal captured when publishing with accepted findings or attestation. */
  publicationPrincipal?: {
    id: string;
    displayName: string;
    subjectKind: import('../rpc/principal.js').Principal['subject']['type'];
  };
}

export interface QueuePendingDecisionResolution {
  decisionId: string;
  actionId: string;
  reason?: string;
  evidenceAttestationReason?: string;
  findingsDigest?: string;
  selectionData?: Record<string, unknown>;
  triageAssessmentId?: string;
  resourcePosture?: import('./resource-posture.js').ResourcePostureGateChoice;
  /**
   * Gateway-owned attestation authorization receipt verified live during the
   * authenticated `run.resolveDecision` RPC before queuing a deferred restore
   * (ADR-075 Phase 2). Never accepted from external RPC callers.
   */
  verifiedAttestationReceipt?: QueueVerifiedAttestationReceipt;
}

export interface EvalQueueCell {
  capGroupId: string;
  suiteId?: string;
  cellId: string;
  caseSelectionId?: string;
  candidateId?: string;
  candidateLabel?: string;
  experimentId: string;
  experimentKey?: string;
  experimentManifestPath: string;
  trialId: string;
  trialStartParams: Record<string, unknown>;
}

export interface QueueItem {
  sourceSelections?: import('../sources/pins.js').SourceSelection[];
  qaProfileId?: string;
  qaInputs?: Record<string, import('./qa.js').QaInput>;
  reviewQaContract?: import('./qa.js').ReviewQaContract;
  reviewTier?: string;
  recipeStrategy?: string;
  /** Gateway-frozen direct-dispatch choices; public requests cannot supply this snapshot. */
  workflowExecution?: import('./pr-monitoring.js').PRExecutionProfile;
  /**
   * Native owner a live admin request delegated this static review to. Its
   * originator stays the requester. Gateway-derived, never accepted from a request.
   */
  delegatedOwnerPrincipalId?: string;
  transport?: import('./agents.js').WorkerTransport;
  nativeProfile?: import('../rpc/native-profile.js').NativeProfileReference;
  skipPrepare?: boolean;
  id: string;
  prWork?: import('./pr-monitoring.js').PRWorkReference;
  waitingReason?: string;
  /**
   * High-level queue lane (ADR-075). Defaults to `'dispatch'` when absent.
   * `'restore'` items always schedule ahead of fresh `'dispatch'` items.
   */
  kind?: 'dispatch' | 'restore';
  /** Parked run ID to restore when `kind === 'restore'`. */
  restoreRunId?: string;
  /** What triggered this deferred restore entry. */
  restoreTrigger?: QueueRestoreTrigger;
  /** Target machine constraint for a deferred restore entry. */
  restoreMachineId?: string;
  /** Optional decision answer to deliver immediately once the deferred restore completes. */
  pendingDecisionResolution?: QueuePendingDecisionResolution;
  /** Structured stacked-PR restack/retarget context when `restoreTrigger` is `'restack'` or `'retarget-base'`. */
  restackContext?: import('./work-graph.js').StackedRestackContext;
  queueKind?: QueueItemKind;
  /** Backlog item that produced this queue entry, when queued from durable backlog. */
  backlogItemId?: string;
  /** Work graph node that authorized this queued backlog dispatch. */
  workGraphId?: string;
  workNodeId?: string;
  /** Backlog launch-plan linkage for baseline/comparison candidate sets (ADR-044). */
  launchPlanId?: string;
  launchCandidateId?: string;
  launchGroupId?: string;
  launchSlotPolicy?: import('./backlog.js').BacklogLaunchSlotPolicy['kind'];
  /** Monotonic per-candidate launch attempt: each (re)enqueue of a
   * launch-plan candidate stamps a strictly higher value so run observations can tell
   * a legitimate takeover from a stale echo of a superseded run. */
  launchAttempt?: number;
  label?: string;
  flowType: FlowType;
  project: string;
  ticketOrPr: string;
  familyId?: string;
  parentRunId?: string | null;
  familyRootTicketOrPr?: string;
  lane?: RunLane;
  variant?: string | null;
  /** Selected project-owned worker template version for queued dispatch parity. */
  taskTemplate?: TaskTemplateSelection;
  /** Exact shared-catalog template id for queued dispatch parity. */
  executionTemplateId?: string;
  /** Portable snapshot when the queue entry can be resolved against a concrete slot. */
  executionTemplate?: import('./execution-templates.js').ExecutionTemplateReference;
  /** Named project domain carried through queue dispatch. */
  domain?: string;
  app?: string;
  /** Named prepare profile persisted for queued dispatch parity (ADR-037). */
  prepareProfile?: string;
  /** ADR-054 resource posture preset carried from backlog dispatch settings to the run. */
  waitPolicy?: import('./resource-posture.js').ResourcePostureWaitPolicy;
  model?: string;
  runner?: string;
  /** Worker scripted-runner config when runner='scripted'. */
  scripted?: import('./agents.js').ScriptedRunnerConfig;
  effort?: string;
  mode?: 'interactive' | 'autonomous' | 'validation';
  devInteractiveProfile?: DevInteractiveProfile;
  /** Shared normalized tags propagated to the created run. */
  tags?: string[];
  initialContext?: string;
  /** Optional pre-fetched/manual ticket payload forwarded through queue dispatch. */
  ticketData?: import('./runs.js').RunTicketData;
  devChecklist?: string[];
  /** Explicit machine placement for static review, mutually exclusive with slot placement. */
  reviewWorkspaceTarget?: import('./review-workspace.js').ReviewWorkspaceTarget;
  slotId?: string; // preferred slot
  /** Slot-ID allow list resolved from UI filters at queue time. null = unrestricted. */
  allowedSlots?: string[] | null;
  /** PR head branch (review-pr / pr-complete). Forwarded as targetBranch so the auto-dispatcher prefers a slot already on this branch. */
  branch?: string | null;
  /** Completion safety policy persisted through queue dispatch handoff. */
  completionPolicy?: RunCompletionPolicy;
  /** As on run.create; persisted through queue dispatch handoff. */
  pipelineReview?: RunPipelineReviewPolicy;
  /** Failed runs of the multi-PR backlog item its enqueue archived; stamped on the created run. */
  archivedPriorRunIds?: string[];
  /** Requested/resolved base ref for artifact-only comparison replay runs. */
  startRef?: RunStartRefProvenance | null;
  /** Fix-bug publication review depth requested when the queue item was created. */
  reviewPolicy?: ReviewPolicy;
  /** Explicitly finish static review without waiting for operator questions/publication. */
  reviewAutoFinish?: boolean;
  publishReview?: boolean;
  /** PR team selected for publication; revalidated when the queued Run is created. */
  reviewTeamId?: string;
  reviewMode?: ReviewMode;
  reviewValidationDepth?: ReviewValidationDepth;
  /** Ordered independent review loops to run before the first ready gate. */
  reviewSequence?: ReviewSequence;
  reviewContext?: ReviewRequestContext;
  reviewSequenceContext?: ReviewRequestContext;
  evalCell?: EvalQueueCell;
  priority: number; // lower = higher priority, default 10
  createdAt: string;
  status: 'queued' | 'dispatching' | 'cancelled';
  runId?: string; // set when dispatched
  /**
   * Exclusive claim protocol (MANUAL-000053). When status is `dispatching`,
   * these fields record who holds the right to create a run for this row.
   * A holder that loses its claim (revoke, remove, or expiry) must stop
   * before createRun rather than acting on a detached object.
   */
  claimHolder?: string;
  /** Monotonic epoch; bumps on every successful claim and on revoke. */
  claimEpoch?: number;
  /** ISO timestamp after which the claim is no longer valid. */
  claimExpiresAt?: string;
}

/** Token returned by claimQueueItem — re-validate before createRun. */
export interface QueueClaim {
  itemId: string;
  holderId: string;
  epoch: number;
  expiresAt: string;
}

export interface DispatchRequest {
  slotId: string;
  taskFile: string;
  force?: boolean;
  skipPrepare?: boolean;
}

export interface DispatchPreview {
  qaMode?: import('./qa.js').QaMode;
  priorQa?: import('./qa-delta.js').PriorQaReference;
  recipeCompatibility?: import('./recipe-conformance.js').RecipeProjectCompatibility;
  /** Set when the dispatch turns its pipeline review off. */
  pipelineReview?: { policy: 'none'; reason: string };
  slotId: string | null;
  reviewWorkspace?: {
    machine: string;
    executionNodeId: string;
    active: number;
    limit: number;
  };
  project: string;
  flowType: FlowType;
  branch: string | null;
  runner: string;
  model: string;
  taskId: string;
  /** Named domain overlay the dispatch will carry (echoed so the operator sees it before launch). */
  domain?: string;
  /** Exact template snapshot the gateway will use if this preview is dispatched. */
  executionTemplate?: import('./execution-templates.js').ExecutionTemplateReference;
  profileFit?: ProfileFitSuggestion;
  /**
   * A pr-complete run is held to its parent run's original acceptance criteria, not any given
   * with it; the preview names them before launch. Absent when nothing is inherited.
   */
  inheritedAcceptance?: DispatchInheritedAcceptance;
}

/** The parent's criteria a pr-complete run will be held to, as its dispatch preview names them. */
export interface DispatchInheritedAcceptance {
  fromRunId: string;
  criteria: Pick<AcceptanceCriterionRef, 'id' | 'text'>[];
  /** Why the criteria can't be read; the dispatch then refuses at task writing. */
  unavailable?: string;
}

/**
 * A static review's finish and publication choice, kept from enqueue to the created Run, where
 * run creation captures and so revalidates it again.
 */
export function queuedPublicationChoice(
  source: Pick<QueueItem, 'reviewAutoFinish' | 'publishReview' | 'reviewTeamId'>,
): Pick<QueueItem, 'reviewAutoFinish' | 'publishReview' | 'reviewTeamId'> {
  return {
    ...(source.reviewAutoFinish !== undefined ? { reviewAutoFinish: source.reviewAutoFinish } : {}),
    ...(source.publishReview !== undefined ? { publishReview: source.publishReview } : {}),
    ...(source.reviewTeamId !== undefined ? { reviewTeamId: source.reviewTeamId } : {}),
  };
}
