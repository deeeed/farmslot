import type { PipelineVisualReviewerBinding } from '../recipe/claim-reviews.js';
import type { PipelineRepairApplicability } from '../recipe/pipeline-visual-judgments.js';
import type { RecipeRepairScope } from '../recipe/repair.js';
import type { ArtifactRef, ReviewIssue } from '../recipes/step-io.js';
import type {
  WorkerOperatorWait,
  WorkerSignalChecklistEvent,
  WorkerSignalChecklistTiming,
  WorkerSignalStatus,
} from '../transport/signal.js';

import type { AcceptanceStatusLedger } from './acceptance.js';
import type {
  AcceptanceExecutionContract,
  AcceptanceRegistration,
} from './acceptance-registration.js';
import type {
  AgentContext,
  AgentContextTarget,
  RunnerSessionArchiveRef,
  SafetyTier,
  ScriptedRunnerConfig,
  WorkerTransport,
} from './agents.js';
import type { FailureCategory, RunRecoveryProposalConfidence } from './chat.js';
import type { TaskTemplateSelection, TemplateProvenance } from './evals.js';
import type { HarnessProfile } from './harness-profile.js';
import type { EvidenceQualityReport, RecipeQualityArtifact } from './recipes.js';
import type { ResourcePostureWaitPolicy, RunResourcePostureState } from './resource-posture.js';
import type { ResourceType } from './resources.js';
import type { RunArtifactBundleRef, RunImportProvenance } from './run-bundles.js';
import type {
  EvidenceAttestationApprover,
  EvidencePolicyAttestation,
  GateReviewFinding,
  RunGatePrerequisiteReason,
  RunGateReadiness,
} from './run-gate-readiness.js';
import type { RuntimeCapabilityProofRequirement } from './runtime-capabilities.js';
import type { SlotHealth } from './slots.js';
import type { SubtaskSource } from './task.js';
import type { ProfileFitSuggestion, ValidationPlanStep } from './validation-plan.js';
import type { DeterministicChecklistCheck } from './worker-terminal.js';

// ─── Runs ───

export type RunStatus =
  | 'created'
  | 'grading'
  | 'writing-task'
  | 'slot-finding'
  | 'preparing'
  | 'dispatching'
  | 'monitoring'
  | 'reviewing'
  | 'fixing'
  | 'review-failed'
  | 'reconciling'
  | 'completing'
  | 'human-gating'
  | 'needs-decision'
  | 'ci-watching'
  | 'paused'
  | 'done'
  | 'blocked'
  | 'failed'
  | 'cancelled';

export const TERMINAL_RUN_STATUSES: readonly RunStatus[] = ['done', 'failed', 'cancelled'];

export const ACTIVE_RUN_STATUSES: readonly RunStatus[] = [
  'grading',
  'writing-task',
  'slot-finding',
  'preparing',
  'dispatching',
  'monitoring',
  'reviewing',
  'fixing',
  'reconciling',
  'completing',
  'ci-watching',
];

export function isTerminalRunStatus(status: RunStatus): boolean {
  return TERMINAL_RUN_STATUSES.includes(status);
}

/** A closed execution can retain partial or failed validation. Legacy done runs
 * without an outcome keep their previous successful interpretation. A result
 * decision settles it: an accepted result succeeds, a closed one does not. */
export function isSuccessfulRun(
  run: Pick<Run, 'status' | 'metrics'> & Partial<Pick<Run, 'resultDecisionReceipt'>>,
): boolean {
  if (run.status !== 'done' || run.metrics.outcome === 'unjudged') return false;
  // Only Accept and Close decide; after a send-back the later outcome does.
  if (run.resultDecisionReceipt?.action === 'accept-result') return true;
  if (run.resultDecisionReceipt?.action === 'close-result') return false;
  return !run.metrics.outcome || run.metrics.outcome === 'success';
}

/** A run held for a person's decision on a result it delivered (ADR-065 Amendment 7). */
export function isHeldForResultDecision(run: Pick<Run, 'status'>): boolean {
  return run.status === 'needs-decision';
}

export type ResultDecision = RunDecision & { payload: ResultDecisionPayload };

function isPendingResultDecision(decision: RunDecision): decision is ResultDecision {
  return !decision.resolvedAt && decision.payload?.kind === 'result-decision';
}

/** The run's pending result decision: the newest unresolved one. */
export function pendingResultDecision(
  run: Pick<Run, 'decisions'> | null | undefined,
): ResultDecision | undefined {
  const decisions = run?.decisions ?? [];
  for (let index = decisions.length - 1; index >= 0; index--) {
    const decision = decisions[index];
    if (isPendingResultDecision(decision)) return decision;
  }
  return undefined;
}

/** Retire every pending result decision, so a run held again or replayed has at most one. */
export function supersedePendingResultDecisions(
  decisions: readonly RunDecision[],
  at: string,
): RunDecision[] {
  return decisions.map((decision) =>
    isPendingResultDecision(decision)
      ? { ...decision, resolvedAt: at, resolvedAction: 'superseded' }
      : decision,
  );
}

/** One label per result-decision action, for the gateway, the CLI and both clients. */
export const RESULT_DECISION_ACTION_LABELS: Record<ResultDecisionActionId, string> = {
  'send-back': 'Send back for another fix',
  'accept-result': 'Accept and close without publishing',
  'close-result': 'Close',
};

/**
 * The worker delivered a result (ADR-065 Amendment 7): it signalled complete or
 * done, the gateway verified its push or commit where the flow requires one, and
 * the output capture recorded its artifacts.
 */
export function hasDeliveredResult(
  run: Pick<Run, 'steps' | 'output'>,
  verificationMode: 'push' | 'commit' | 'none',
): boolean {
  const monitor = run.steps.find((step) => step.name === PipelineSteps.MONITOR)?.outputs;
  const signal = (monitor?.workerSignal as { status?: unknown } | undefined)?.status;
  if (signal !== 'complete' && signal !== 'done') return false;
  if (
    verificationMode !== 'none' &&
    (monitor?.pushVerification as { verified?: unknown } | undefined)?.verified !== true
  )
    return false;
  return Boolean(run.output?.manifestDigest) && !run.output?.captureError;
}

/**
 * Runs eligible for activate-on-slot re-bind (ADR-024 §7 addendum): terminal
 * runs plus `blocked` (a run parked at a gate the operator can re-engage).
 * Active runs (preparing/dispatching/monitoring/…) and `created` are excluded —
 * re-driving them from PREPARE would kill a live worker or pre-empt normal
 * dispatch. Shared by the gateway guard and all UI entry points so the
 * server and client agree on which runs show/accept the action.
 */
export function canActivateRunOnSlot(status: RunStatus): boolean {
  return isTerminalRunStatus(status) || status === 'blocked';
}

/**
 * A blocked run the engine has nothing left to advance: no step is running, no
 * decision is pending, and no failed step still carries an uncertain-delivery
 * marker (that run keeps its slot and runner for operator reconciliation). A
 * worker `blocked` signal or an engine block leaves this shape. The operator
 * may retry it via step replay, or archive it while keeping the blocked
 * outcome in history.
 * Shared by the gateway archive guard and the UI so both agree on eligibility.
 */
export function isSettledBlockedRun(
  run: Pick<Run, 'status' | 'steps'> & { decisions?: ReadonlyArray<{ resolvedAt?: string }> },
): boolean {
  if (run.status !== 'blocked') return false;
  const steps = run.steps ?? [];
  const decisions = run.decisions ?? [];
  if (steps.some((step) => step.status === 'running')) return false;
  if (decisions.some((decision) => !decision.resolvedAt)) return false;
  // An uncertain prompt delivery blocks the run while deliberately keeping its
  // slot and runner: the prompt may be executing. That run is held for
  // operator reconciliation, not settled, so archiving it would orphan a live
  // worker on a slot the reconciler then republishes.
  // The marker lives on the step that failed; adoption recovery flips that
  // step to done and keeps the marker, so status is part of the test.
  return !steps.some((step) => {
    if (step.status !== 'failed') return false;
    const outputs = step.outputs ?? {};
    return (
      Boolean(outputs.promptDeliveryUncertain) || Boolean(outputs.nativeWorkerOperationUncertain)
    );
  });
}

/**
 * Runs the gateway lets `run.archive` evict: terminal (`done`, `failed`, `cancelled`), or a
 * settled blocked run with nothing left to advance. Shared by the gateway, Command Center, and
 * Companion so every surface agrees on eligibility.
 */
export function isArchivableRun(
  run: Pick<Run, 'status' | 'steps'> & { decisions?: ReadonlyArray<{ resolvedAt?: string }> },
): boolean {
  return isTerminalRunStatus(run.status) || isSettledBlockedRun(run);
}

/** The failed COMPLETE or FINALIZE step that recorded a refused completion prerequisite. */
export function refusedCompletionStep(
  run: Pick<Run, 'status'> & Partial<Pick<Run, 'steps'>>,
): RunStep | undefined {
  if (run.status !== 'failed' && run.status !== 'needs-decision') return undefined;
  return run.steps?.find(
    (step) =>
      (step.name === PipelineSteps.COMPLETE || step.name === PipelineSteps.FINALIZE) &&
      step.status === 'failed' &&
      step.outputs?.gatePrerequisiteRefusal !== undefined,
  );
}

/** A failed deterministic gate keeps its resources until an operator settles or replays it. */
export function isCompletionPrerequisiteFailure(
  run: Pick<Run, 'status'> & Partial<Pick<Run, 'steps'>>,
): boolean {
  return refusedCompletionStep(run) !== undefined;
}

/**
 * A refused completion prerequisite whose retained resources are gone: the named
 * forced slot release stamps `gatePrerequisiteDiscardedAt` on the refused step, and
 * archive stamps `archivedAt`. The refusal itself stays on the step as history.
 */
export function isSettledCompletionFailure(
  run: Pick<Run, 'status'> & Partial<Pick<Run, 'steps' | 'archivedAt'>>,
): boolean {
  const refused = refusedCompletionStep(run);
  return (
    refused !== undefined &&
    (Boolean(run.archivedAt) || refused.outputs?.gatePrerequisiteDiscardedAt !== undefined)
  );
}

/** Execution can settle before an unarchived failure leaves the Active list. */
export function hasUnsettledRunExecution(
  run: Pick<Run, 'status'> & Partial<Pick<Run, 'steps' | 'archivedAt'>>,
): boolean {
  return (
    !isTerminalRunStatus(run.status) ||
    (isCompletionPrerequisiteFailure(run) && !isSettledCompletionFailure(run))
  );
}

/**
 * A run every active run list shows: nonterminal, or failed and not archived.
 * Failures stay visible until someone archives them, even after resources are
 * released. The gateway's `run.list` `active` filter, Command Center and
 * Companion all use this rule.
 */
export function isActiveListRun(
  run: Pick<Run, 'status'> & Partial<Pick<Run, 'steps' | 'archivedAt'>>,
): boolean {
  return !isTerminalRunStatus(run.status) || (run.status === 'failed' && !run.archivedAt);
}

export type RunStepStatus = 'pending' | 'running' | 'done' | 'failed' | 'skipped';

export interface RunStep {
  name: string;
  status: RunStepStatus;
  detail?: string;
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
  /**
   * Time the step waited for a slot, a resource claim or the dispatch queue
   * rather than working. Waits inside the step are part of `durationMs`; the
   * first step's share also carries the dispatch-queue wait before the run
   * existed (`Run.queuedAt` to `Run.createdAt`). Resets with `startedAt`.
   */
  queuedMs?: number;
  /** Set while the step waits; that open wait counts as queue time until it ends. */
  queuedSince?: string;
  /** When the step last made real progress (a stage line, structured worker progress). */
  lastProgressAt?: string;
  inputs?: Record<string, unknown>;
  outputs?: Record<string, unknown>;
  /**
   * Set only on a `run.list` row's step that left out inputs or output values
   * (see `payloadTrimmed` on decisions). Absent on `run.get`, `run.forSlot` and
   * run events, which carry the full step. A reader that needs them fetches the run.
   */
  outputsTrimmed?: true;
}

export type LiveRecipeSource =
  | 'decision'
  | 'recipe-run-live'
  | 'recipe-run-artifacts'
  | 'final-artifacts';

export type LiveRecipeSelectionReason =
  | 'latest-run'
  | 'user-selected'
  | 'decision-derived'
  | 'fallback-none';

export interface LiveRecipeContext {
  artifactBundle?: RunArtifactBundleRef;
  source: LiveRecipeSource;
  recipeRunId: string | null;
  artifactRoot: string | null;
  artifactManifest: ArtifactRef[] | null;
  usedTypedArtifactManifest?: boolean;
  recipeJson: string | null;
  recipeQualityArtifact: RecipeQualityArtifact | null;
  qualityReport: EvidenceQualityReport | null;
  workerLearnings: string | null;
  isStale: boolean;
  selectionReason: LiveRecipeSelectionReason;
}

export const LIVE_RECIPE_EVIDENCE_PURPOSES = new Set([
  'screenshot',
  'video',
  'video-before',
  'video-after',
]);

export const LIVE_RECIPE_EVIDENCE_FILES = new Set(['summary.json', 'trace.json']);

export function hasLiveRecipeEvidence(
  context: Pick<
    LiveRecipeContext,
    | 'recipeJson'
    | 'recipeQualityArtifact'
    | 'qualityReport'
    | 'workerLearnings'
    | 'artifactManifest'
  >,
): boolean {
  return (
    Boolean(
      context.recipeJson ||
      context.recipeQualityArtifact ||
      context.qualityReport ||
      context.workerLearnings,
    ) ||
    Boolean(
      context.artifactManifest?.some((artifact) => {
        const filename = artifact.path.split(/[\\/]/).pop() ?? artifact.path;
        return (
          LIVE_RECIPE_EVIDENCE_PURPOSES.has(artifact.purpose) ||
          LIVE_RECIPE_EVIDENCE_FILES.has(filename)
        );
      }),
    )
  );
}

export type RecipeRunArtifactGroupKind = 'current-artifacts' | 'latest-valid' | 'live-run';
export type RecipeRunArtifactGroupStatus = 'pass' | 'fail' | 'unknown';

export interface RecipeRunArtifactGroup extends LiveRecipeContext {
  id: string;
  label: string;
  groupKind: RecipeRunArtifactGroupKind;
  promoted: boolean;
  status: RecipeRunArtifactGroupStatus;
}

export interface ReviewLineComment {
  path: string;
  line: number;
  body: string;
  severity: string;
}

export interface EvidenceManifestStandalone {
  label: string;
  covers?: string[];
  file: string;
  note?: string;
}

export interface ReviewGatePayload {
  kind: 'review';
  gateReadiness?: RunGateReadiness;
  session?: ReviewSessionTrace;
  prNumber: number | null;
  repo: string | null;
  /** PR/project base branch used by the review diff workspace. */
  baseRef?: string;
  recommendation: string;
  reviewMd: string;
  lineComments: ReviewLineComment[];
  artifactManifest?: EvidenceManifestEntry[];
  artifactUrls?: Record<string, string>;
  /** Capture that retains the review's artifacts. Absent on older payloads. */
  artifactBundle?: RunArtifactBundleRef;
  reviewSnapshot?: ReviewDiffSnapshot;
  reviewInputArtifactPaths?: string[];
  stale?: boolean;
  evidenceMarkdown?: string;
  recipeJson?: string;
  recipeQualityArtifact?: RecipeQualityArtifact | null;
  qualityReport?: EvidenceQualityReport | null;
  workerLearnings?: string;
  /** Diagnostic from slot publication, independent of a formal provider receipt. */
  viewedFiles?: import('./review-publication.js').ReviewViewedFilesResult;
}

/** Review evidence retained independently of the decision to publish it. */
export type RunReviewResult = Pick<
  ReviewGatePayload,
  | 'recommendation'
  | 'session'
  | 'reviewMd'
  | 'lineComments'
  | 'reviewSnapshot'
  | 'artifactManifest'
  | 'reviewInputArtifactPaths'
> & {
  /** The review skill's round that produced this result (ADR-058 Amendment 4). */
  reviewTask?: { round: number; mode: 'cold' | 'warm'; changedFiles?: string[] };
};

export type PublicationTarget = 'draft' | 'ready';
export type PublicationStatus =
  | 'not_published'
  | 'pending_publish'
  | 'published_draft'
  | 'published_ready'
  | 'publish_failed';

/** Publication count policy. Rechecking a review never creates another counted review. */
export interface ReviewPolicy {
  minimumReviews: number;
  requestedBy: 'dispatch' | 'human-gate' | 'agent-gate';
}

/** Session and diff range are selected together. A first review is COLD. */
export type ReviewMode = 'warm' | 'cold';
export const REVIEW_MODES: readonly ReviewMode[] = ['warm', 'cold'];
export const DEFAULT_REVIEW_MODE: ReviewMode = 'cold';
export function isReviewMode(value: unknown): value is ReviewMode {
  return value === 'warm' || value === 'cold';
}

/** The only configurable review dimensions. Null explicitly selects the runner default. */
export interface ReviewSelection {
  runner: string;
  model: string | null;
  effort: string | null;
  mode: ReviewMode;
}

/** Ordered reviewer selections. Array order is the execution order. */
export type ReviewSequence = ReviewSelection[];

/**
 * Trusted request provenance, separate from the four configurable choices. A lineage is
 * keyed by its run family and `reviewId`; the PR is checked once both sides have one.
 */
export interface ReviewContinuationContext {
  repository?: string;
  prNumber?: number;
  reviewId: string;
  /** Run family the lineage belongs to; it never continues in another family. */
  familyId?: string;
}

/** A review lineage a gate request can continue, as the gateway sees it (ADR-063 Amendment 5). */
export interface ReviewLineageOption {
  context: ReviewContinuationContext;
  runner: string;
  model: string | null;
  effort: string | null;
  /** When the lineage last reviewed. */
  reviewedAt: string;
  /** Why its retained session can't continue on this run; absent when it can. */
  unavailableReason?: string;
}

/** Context rows align with the complete sequence, including the first request row. */
export interface ReviewRequestContext {
  /** New review-pr request only: omit predecessor input and start a separate chain. */
  freshChain?: boolean;
  reviewLineages: Array<ReviewContinuationContext | null>;
}

/** One gate receipt contains the first selection and any remaining ordered selections. */
export interface ReviewRequestPayload extends ReviewSelection {
  sequence?: ReviewSequence;
  context?: ReviewRequestContext;
}

export type ReviewValidationDepth = 'static-code' | 'full-live';

export const REVIEW_VALIDATION_DEPTHS: readonly ReviewValidationDepth[] = [
  'static-code',
  'full-live',
];

export function isReviewValidationDepth(value: unknown): value is ReviewValidationDepth {
  return (
    typeof value === 'string' && (REVIEW_VALIDATION_DEPTHS as readonly string[]).includes(value)
  );
}

export function reviewValidationDepthForLoop(
  _index: number,
  _total: number,
): ReviewValidationDepth {
  return 'static-code';
}

/** Observed launch provenance, kept separate from user selection. */
export type ReviewSessionContinuity = 'fresh' | 'resumed' | 'resume-unconfirmed' | 'refused';

export type ReviewSessionRefusalReason =
  | 'session-resume-unsupported'
  | 'unsupported-runner'
  | 'repository-mismatch'
  | 'pr-mismatch'
  | 'slot-mismatch'
  | 'runner-mismatch'
  | 'model-mismatch'
  | 'effort-mismatch'
  | 'missing-session'
  | 'missing-reviewed-head'
  | 'session-busy'
  | 'session-unavailable'
  | 'retention-expired'
  | 'reviewed-head-not-ancestor'
  | 'reviewed-objects-unavailable'
  | 'interdiff-unreliable';

/** Why a re-review ran COLD in a fresh session, and the ranges it compared (ADR-063 Amendment 5). */
export interface ReviewSessionFallback {
  reason: ReviewSessionRefusalReason;
  detail: string;
  /**
   * `lastReviewedHead..currentHead`. After a rebase, the branch's own change at both
   * heads (`mergeBase..head`), compared with `git range-diff`. Retention expiry
   * starts a fresh full-contribution COLD (`baseSha...headSha`, ADR-063 Amendment10).
   */
  comparedRanges: string[];
}

export interface ReviewSessionTrace {
  mode: ReviewMode;
  continuity: ReviewSessionContinuity;
  /** Durable reviewer lineage, independent of retry and run IDs. */
  reviewId?: string;
  repository?: string;
  prNumber?: number;
  lastReviewedHeadSha?: string;
  runner?: string;
  model?: string | null;
  effort?: string | null;
  priorRunId?: string;
  priorSessionId?: string;
  sessionId?: string;
  refusalReason?: ReviewSessionRefusalReason;
  /** Why a retained session was unavailable for a COLD review; expiry may require full scope. */
  fallback?: ReviewSessionFallback;
  /** Persisted before maintenance delivery, reconciled by exact session/packet identity. */
  compaction?: import('../rpc/native-session.js').NativeContextCompactionRecord;
}

/** Recorded generation display values, projected by the gateway from retained review records. */
export interface ReviewChainMetrics {
  durationMs?: number | null;
  costUsd?: number | null;
  costReason?: string;
}

/** Frozen summary for one run in a repeated-PR review chain. */
export interface ReviewChainEntry extends ReviewChainMetrics {
  chainId: string;
  generation: number;
  runId: string;
  familyId: string;
  repository: string;
  prNumber: number;
  baseSha?: string;
  headSha?: string;
  mode: ReviewMode;
  validationDepth: ReviewValidationDepth;
  verdict: string;
  unresolvedCount: number | null;
  artifactRefs: EvidenceManifestEntry[];
  runner?: string | null;
  model?: string | null;
  session?: ReviewSessionTrace;
  createdAt: string;
  completedAt?: string;
}

export interface RepeatReviewContext {
  version: 1;
  chainId: string;
  generation: number;
  priorRunId: string;
  priorFamilyId: string;
  repository: string;
  prNumber: number;
  priorReviewedHeadSha?: string;
  /** Frozen prior contribution base/ref tip, resolved against the old head at preparation. */
  priorContributionBaseSha?: string;
  currentHeadSha: string;
  baseRef?: string;
  verdict: string;
  unresolvedFindings: ReviewIssue[];
  artifactRefs: EvidenceManifestEntry[];
  farmslotEvidenceRefs: EvidenceManifestEntry[];
  originatingRunId?: string;
  mode: ReviewMode;
  validationDepth: ReviewValidationDepth;
  warmUnavailableReason?: string;
  /** Dispatch-time observation of the requested reviewer-session transition. */
  session?: ReviewSessionTrace;
  /** Completed predecessors, oldest first. The current run is derived from this Run record. */
  priorGenerations?: ReviewChainEntry[];
  /** Current generation accounting, carried with the run read rather than derived in clients. */
  currentMetrics?: ReviewChainMetrics;
}

export type ReviewRunnerId = string;
export interface DiffStat {
  files: number;
  additions: number;
  deletions: number;
}
export interface EvidenceManifestEntry {
  path: string;
  purpose: string;
  sizeBytes?: number;
  sha256?: string;
}

/** Gateway-owned, pinned comparison of the author's patch series across a rebase. */
export interface ReviewInterdiffReceipt {
  version: 1;
  oldBaseSha: string | null;
  oldHeadSha: string;
  newBaseSha: string;
  newHeadSha: string;
  rangeDiffHash: string | null;
  qualification: 'reliable' | 'unreliable' | 'missing-objects';
  priorCommitCount: number | null;
  unmatchedOverlappingPairs: number | null;
  upstreamOverlapFiles: string[];
  deltaPaths: string[];
  reason?: string;
}

/** Frozen task input: the receipt binds the raw author-series comparison bytes. */
export interface ReviewInterdiffDocument {
  version: 1;
  receipt: ReviewInterdiffReceipt;
  rangeDiff: string | null;
}

export interface ReviewDiffSnapshot {
  interdiff?: ReviewInterdiffReceipt;
  baseRef?: string | null;
  baseSha?: string | null;
  /** True when `baseSha` was proven by `git merge-base`; false when it fell back to the ref tip. */
  mergeBaseProven?: boolean;
  headRef?: string | null;
  headSha?: string | null;
  diffPath?: string | null;
  diffHash?: string | null;
  diffStat?: DiffStat;
  untrackedFiles?: Array<{
    path: string;
    blobSha: string;
    mode: '100644' | '100755' | '120000';
  }>;
  capturedAt: string;
  source: 'local-git' | 'github-pr' | 'unavailable';
  missingReason?: string;
  error?: string;
}

/** Verified comparison and replay ownership for one publishing family. */
export interface BranchMaintenanceCheckpoint extends ReviewDiffSnapshot {
  replayBoundarySha: string;
}

/** Gateway-owned input retained before a branch-maintenance handoff. */
export interface BranchMaintenanceOperation {
  id: string;
  ownerRunId: string;
  project: string;
  repo: string;
  branch: string;
  baseRef: string;
  kind: 'rebase' | 'graph-merge';
  sourceHeadSha: string;
  remoteHeadSha: string;
  targetSha: string;
  comparisonBaseSha: string;
  replayBoundarySha: string;
  authorityHeadSha: string;
  expectedCheckpoint?: BranchMaintenanceCheckpoint;
  upstreamMergeSha?: string;
  preparedAt: string;
}

export interface ReviewFixDeltaSnapshot extends ReviewDiffSnapshot {
  fixBaseSha?: string | null;
  fixHeadSha?: string | null;
}

export interface RunnerSessionUsage {
  /** Lifetime usage could include work before a retained handoff to this run. */
  includesPriorRunLifetime?: true;
  /** Pipeline receipt metadata; optional only for older records. */
  model?: string | null;
  effort?: string | null;
  role?: string;
  roles?: string[];
  flowType?: FlowType | null;
  runId?: string | null;
  identityKind?: 'conversation' | 'request';
  kind?: 'agent' | 'helper';
  /** Correlates a helper's reservation with a subsequently returned native conversation. */
  requestId?: string;
  contextIds?: string[];
  slotId?: string | null;
  /** Exact source retained when the owning context is replayed or replaced. */
  nativeSession?: Pick<
    import('./agents.js').NativeWorkerSessionBinding,
    'sessionId' | 'ownerPrincipalId' | 'executionNodeId' | 'stateDirectory'
  >;
  /** Recorded task lease IDs. Older receipts can include observed, unmeasured leases. */
  usageLeaseIds?: string[];
  /** The native transcript measurement verified every ID in usageLeaseIds. */
  usageLeaseIdsVerified?: true;
  /** Observed native task leases still awaiting a verified measurement. */
  pendingUsageLeaseIds?: string[];
  startedAt?: string | null;
  completedAt?: string | null;
  durationMs?: number | null;
  costStatus?: 'estimated' | 'unpriced';
  costReason?: string;
  captureGaps?: string[];
  outcome?: 'completed' | 'failed';
  runnerSessionId?: string | null;
  runnerSessionPath?: string | null;
  runner?: string | null;
  actualModel?: string | null;
  turns?: number | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheCreation?: number | null;
  cacheRead?: number | null;
  reasoningOutputTokens?: number | null;
  totalTokens?: number | null;
  costUsd?: number | null;
  /** Provider-reported subtotal, including when the complete cost is unknown. */
  providerReportedCostUsd?: number;
  /** Pricing rule used by the gateway for a measured remote tmux Pi transcript. */
  pricingScope?: 'remote-tmux-pi';
  measuredAt: string;
  source: 'runner-transcript' | 'provider-response' | 'unavailable';
  /** Transcript total at measurement time, or usage first observed within the owning run. */
  scope?: 'session-total' | 'run-delta';
  error?: string;
  /** Tool calls from the same transcript, split at the checklist marks. Absent for older receipts. */
  toolUsage?: SessionToolUsage;
  /** Why tool calls could not be counted while the token totals could. */
  toolUsageError?: string;
}

/** One stretch of a session between checklist marks. */
export interface SessionToolUsageSegment {
  /** `before-first-mark` ends at the first mark, `step` at a later mark, `after-last-mark` at the end. */
  segment: 'before-first-mark' | 'step' | 'after-last-mark';
  /** The step whose mark closes the segment. Absent after the last mark. */
  stepNumber?: number;
  title?: string;
  /** The checklist mark that closes the segment; the same in every session of the run. */
  markedAt?: string;
  /** This session's part of the segment: from its first activity, to its end. */
  startedAt: string;
  endedAt: string;
  wallMs: number;
  toolCalls: number;
  toolCallsByName: Record<string, number>;
  /** Null when the runner records no timed token usage. */
  totalTokens: number | null;
  /** Compactions in this segment; null when the runner records no compaction events. */
  compactions?: number | null;
  /** USD of this segment's tokens; null when any of them has no recorded or listed price. */
  costUsd?: number | null;
}

/** Tool calls of one agent session (or the sum of a run's sessions). */
export interface SessionToolUsage {
  /** Calls are attributed to the segment in which the model issued them. */
  attribution: 'issuedAt';
  toolCalls: number;
  toolCallsByName: Record<string, number>;
  /** Null when the session has no checklist marks. */
  toolCallsBeforeFirstMark: number | null;
  /** Calls whose transcript records no time; counted in totals, not in any segment. */
  untimedToolCalls: number;
  steps: SessionToolUsageSegment[];
  /** Why `steps` is empty: no checklist marks, or a transcript that records no call times. */
  stepsUnavailable?: string;
  /** Context compactions the runner recorded; null when its transcript records none at all. */
  compactions?: number | null;
  /** Why `compactions` is null. */
  compactionsUnavailable?: string;
}

export type ReviewLoopTimelineSegmentKind = 'review' | 'worker-fix' | 're-review';

export interface ReviewLoopTimelineSegment {
  kind: ReviewLoopTimelineSegmentKind;
  loopNumber: number;
  runner?: string | null;
  model?: string | null;
  startedAt: string;
  completedAt?: string;
  durationMs?: number;
  verdict?: ReviewAttempt['verdict'];
  unresolvedCount?: number;
  artifactPaths?: string[];
}

export interface ReviewAttempt {
  mode: ReviewMode;
  session?: ReviewSessionTrace;
  loopNumber: number;
  verdict: 'pending' | 'pass' | 'issues' | 'failed' | 'cancelled' | 'skipped';
  unresolvedCount: number;
  /** Transport/lifecycle explanation when a review did not complete normally. */
  reason?: string;
  issues?: ReviewIssue[];
  validationDepth?: ReviewValidationDepth;
  usage?: RunnerSessionUsage;
  /** Checklist marks and timings captured from this review round's role-scoped signal. */
  checklistTiming?: WorkerSignalChecklistTiming;
  reviewSnapshot?: ReviewDiffSnapshot;
  fixDelta?: ReviewFixDeltaSnapshot;
  artifactPaths?: string[];
  taskProgressArtifactPath?: string;
  timeline?: ReviewLoopTimelineSegment[];
  startedAt?: string;
  completedAt?: string;
}

/** Explicit current-head applicability of one retained criterion, from a qualified reviewer. */
export interface VisualRepairApplicability extends PipelineRepairApplicability {
  headSha: string;
  reviewContextId: string;
  binding: PipelineVisualReviewerBinding;
  recordedAt: string;
}

/** Gateway-owned Send back to agent repair (ADR-062 Amendment 10). */
export interface VisualRepairRecord {
  repairId: string;
  /** The frozen gateway scope; the run store keeps it authoritative over any task file. */
  scope: RecipeRepairScope;
  scopeDigest: string;
  decisionId: string;
  packageHash: string;
  /** Retained review loop whose existing `retryCount` holds this repair's single charge. */
  reviewId: string;
  /** `reserved`: charged, delivery not yet confirmed; `delivered`: the fix turn was accepted. */
  status: 'reserved' | 'delivered' | 'completed';
  /** The named loop's `retryCount` after this repair's reservation. */
  reservedRetryCount: number;
  reservedAt: string;
  deliveredAt?: string;
  completedAt?: string;
  /** Latest recoverable delivery problem, if any. */
  reason?: string;
  rejected: Array<{ claimId: string; receiptId: string; reason: string; reviewer?: string }>;
  applicability?: VisualRepairApplicability[];
}

export interface ReviewStatus {
  /** Completion reviews bind the evidence fingerprint captured before their launch. */
  reviewedInputsFingerprint?: string;
  id: string;
  source?: 'dispatch' | 'human-gate' | 'pipeline';
  runner?: string | null;
  model?: string | null;
  /** Reasoning / thinking level this reviewer launched with. */
  effort?: string | null;
  mode: ReviewMode;
  /** Verified review-session and exact-PR provenance, supplied by the runtime. */
  session?: ReviewSessionTrace;
  reviewerSessionId?: string | null;
  loopNumber: number;
  verdict: 'pending' | 'pass' | 'issues' | 'failed' | 'cancelled' | 'skipped';
  unresolvedCount: number;
  /** Transport/lifecycle explanation when a review did not complete normally. */
  reason?: string;
  issues?: ReviewIssue[];
  /** Qualified projection from person receipts; never a replacement review verdict. */
  settledFindings?: import('../recipe/claim-reviews.js').ReviewFindingSettlement[];
  validationDepth?: ReviewValidationDepth;
  usage?: RunnerSessionUsage;
  feedbackSent?: boolean;
  /** Restart recovery explicitly owes this review a worker fix/re-review continuation. */
  recoveryContinuationPending?: boolean;
  /** Worker-fix attempts already consumed in this review loop. */
  retryCount?: number;
  /** Effective worker-fix cap for this loop (`review.max_retries`, raised if Continue Fixing authorizes another pass). */
  maxRetries?: number;
  /** True when the loop stopped because retryCount reached maxRetries with findings still open. */
  maxRetriesExhausted?: boolean;
  attempts?: ReviewAttempt[];
  artifactPaths?: string[];
  taskProgressArtifactPath?: string;
  timeline?: ReviewLoopTimelineSegment[];
  reviewSnapshot?: ReviewDiffSnapshot;
  reviewedHeadSha?: string | null;
  reviewedPackageInputHash?: string | null;
  reviewedReviewSubjectHash?: string | null;
  fixDelta?: ReviewFixDeltaSnapshot;
  stale?: boolean;
  startedAt?: string;
  completedAt?: string;
}

export const PUBLICATION_REVIEW_LAUNCH_REJECTION_CODES = {
  launchRejected: 'PUBLICATION_REVIEW_LAUNCH_REJECTED',
  gitProbeFailed: 'PUBLICATION_REVIEW_GIT_PROBE_FAILED',
  roundLimitReached: 'REVIEW_ROUND_LIMIT_REACHED',
  runnerAuthRequired: 'RUNNER_AUTH_REQUIRED',
} as const;

export type PublicationReviewLaunchRejectionCode =
  (typeof PUBLICATION_REVIEW_LAUNCH_REJECTION_CODES)[keyof typeof PUBLICATION_REVIEW_LAUNCH_REJECTION_CODES];

/** Recoverable refusal captured when a publication reviewer cannot safely launch. */
export interface PublicationReviewLaunchRejection {
  code: PublicationReviewLaunchRejectionCode;
  message: string;
  userAction: string;
  details?: unknown;
  rejectedAt: string;
}

export interface GatePolicy {
  owner: 'human' | 'agent';
  dispatchMode?: 'interactive' | 'autonomous' | 'validation';
  publishAuthority: 'human' | 'agent';
  reason: string;
}

/**
 * Canonical {@link GateSummary.kind} values — one per gate surface. Use these
 * instead of bare string literals. The `kind` field stays widenable (`| string`)
 * so a new flow can introduce its own without a protocol change.
 */
export const GATE_SUMMARY_KINDS = {
  publication: 'publication',
  bugfix: 'bugfix',
  demo: 'demo',
  review: 'review',
  ci: 'ci',
} as const;

export type GateSummaryKind = (typeof GATE_SUMMARY_KINDS)[keyof typeof GATE_SUMMARY_KINDS];

/**
 * Consolidated, flow-agnostic "what happened to reach this gate" snapshot.
 *
 * One model reused across every gate/retrospective surface (publication gate,
 * retrospective, family observability). Outcome-first: the worker phase and the
 * review outcomes are the headline; token cost is a supporting section.
 *
 * Built by `buildGateSummary` in the gateway by *projecting* already-captured
 * state ({@link ReviewStatus}, {@link RunMetrics}, family runs) — it
 * does not re-derive review state or re-read artifacts.
 */
export interface GateSummary {
  /** Which gate surface produced this. Generic so new flows can extend it. */
  kind: GateSummaryKind | (string & {});
  flowType?: FlowType;
  /** Who owns/authorizes the gate and why (reused from the gate policy). */
  gatePolicy?: GatePolicy;
  /** One-line human narrative, e.g. "Worker done in 55 turns; review skipped (lightweight dev); 0 reviews triggered re-work." */
  headline?: string;
  worker: {
    model: string | null;
    turns: number | null;
    outcome?: 'success' | 'failure' | 'partial' | 'cancelled' | 'unjudged';
  };
  review: ReviewSummary;
  tokens: GateTokenSummary;
  /**
   * Per-step checklist timing derived from the worker's persisted
   * `checklistTiming` (SIGNAL.json). Optional — absent when the run predates
   * timing persistence or the worker never marked steps. `perStepMs` holds the
   * duration of each step (delta between consecutive `checkedAt` timestamps).
   */
  checklist?: {
    events: WorkerSignalChecklistEvent[];
    perStepMs: Array<{ stepNumber: number; label: string; durationMs: number }>;
    /**
     * Per-child-unit step timing (ADR-060), derived by the same
     * `deriveChecklistStepDurations` as the parent rows. Absent when the run
     * registered no child unit or none of them marked a step.
     */
    subtasks?: Array<{
      id: string;
      parent: { checklist: string; stepNumber: number };
      /** Where the child's markdown came from, so a reader sees the skill/template, not only the id. */
      source?: SubtaskSource;
      perStepMs: Array<{ stepNumber: number; label: string; durationMs: number }>;
    }>;
  };
  /** Flow-specific extras (e.g. CI-watch counts for a `ci` gate). */
  custom?: Record<string, unknown>;
  capturedAt?: string;
}

/** Review outcomes for a gate, projected from review + reviews. */
export interface ReviewSummary {
  /** Pipeline review was skipped and no code review completed. Nonblocking disclosure. */
  noCodeReview?: boolean;
  review?: {
    status: 'skipped' | 'done' | 'failed' | 'pending';
    /** Descriptive reason when skipped/failed, e.g. "disabled-lightweight-dev-flow". */
    reason?: string;
    verdict?: string;
    feedbackSent: boolean;
    unresolvedCount: number;
    triggeredReWork: boolean;
    artifactPaths?: string[];
  };
  /** Projected from {@link ReviewStatus} — outcome-first, no raw artifacts. */
  reviews: Array<{
    id: string;
    source?: 'dispatch' | 'human-gate' | 'pipeline';
    runner?: string | null;
    model?: string | null;
    loopNumber: number;
    verdict: 'pending' | 'pass' | 'issues' | 'failed' | 'cancelled' | 'skipped';
    unresolvedCount: number;
    feedbackSent: boolean;
    /** `feedbackSent` followed by another attempt/loop — i.e. the review caused re-work. */
    triggeredReWork: boolean;
    attempts: number;
    stale?: boolean;
    /** The gateway accepted a worker fix without a reviewer; not a passing review. */
    acceptedWithoutReview?: boolean;
    startedAt?: string;
    completedAt?: string;
  }>;
  /** Reviews required by the gate's {@link ReviewPolicy}, if any. */
  requiredReviews?: number;
  passingReviews: number;
  totalUnresolved: number;
  didAnyReviewTriggerReWork: boolean;
  summaryText?: string;
}

export interface GateCostSummary {
  /** Null/absent means incomplete pricing, never free work. */
  costUsd?: number | null;
  costReason?: string;
}

export interface GateReviewTokenSummary extends GateCostSummary {
  id: string;
  model: string | null;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheCreation?: number;
  total: number;
  roundNumber?: number;
  costScope?: 'session-total' | 'shared-session' | 'unavailable';
}

/** Token cost of reaching a gate, including chained family fix-loops. */
export interface GateTokenSummary {
  mainWorker: GateCostSummary & {
    model: string | null;
    input: number;
    output: number;
    cacheRead: number;
    cacheCreation: number;
    total: number;
    turns: number;
  };
  /**
   * Per reviewer conversation, deduplicated across result and retained context receipts. The
   * input/output/cache split is present when the review's usage record carried
   * it; older entries may only have `total`.
   */
  reviews: GateReviewTokenSummary[];
  /** Attempt-level history. Shared session totals are explicitly not a round charge. */
  reviewRounds?: GateReviewTokenSummary[];
  /**
   * Token totals grouped by model across worker + reviews + family fix-loops.
   * The single scannable "what did each model cost us, in tokens" rollup. `input`
   * etc. sum only the entries that carried a split; `total` always covers every
   * entry for that model.
   */
  byModel: Array<
    GateCostSummary & {
      model: string | null;
      input: number;
      output: number;
      cacheRead: number;
      cacheCreation: number;
      total: number;
      turns: number;
    }
  >;
  /**
   * Work attributable to review-triggered re-work — family fix-loops plus human
   * nudges. Tokens/turns only; dollar cost is intentionally deferred (pricing is
   * unreliable across enterprise/subscription accounts).
   */
  reWork?: {
    tokens: number;
    loops: number;
    turns?: number;
    nudgeCount?: number;
  };
  /** pr-complete / update-branch fix loops in the same family that ran after this gate's run. */
  familyChainedLoops?: Array<
    GateCostSummary & {
      runId: string;
      flowType: FlowType;
      role: 'fix-loop' | 'review';
      model: string | null;
      tokens: {
        input: number;
        output: number;
        total: number;
        cacheRead: number;
        cacheCreation: number;
      };
      perTurnSessionPath?: string;
      createdAt: string;
    }
  >;
  /** mainWorker + reviews + all familyChainedLoops. */
  familyTotalTokens: number;
  familyCostUsd?: number | null;
  familyCostReason?: string;
  perTurnDetailsAvailable: boolean;
  /** All runner-session JSONL paths backing this summary, for per-turn drill-down. */
  runnerSessionPaths?: string[];
}

export interface ReadyGatePrPackage {
  artifactBundle?: RunArtifactBundleRef;
  /** Gateway override receipts applied when this package was prepared. */
  claimOverrideReceiptIds?: string[];
  /** Before-attempt attestations admitted when this package was prepared (ADR-062 Amendment 21). */
  beforeAttemptAttestationIds?: string[];
  /** Authenticated visual judgments captured by this review snapshot. */
  visualJudgmentReceiptIds?: string[];
  id: string;
  packageHash: string;
  packageInputHash?: string;
  reviewSubjectHash?: string;
  artifactPath: string;
  branch: string;
  remoteBranchRef?: string | null;
  headSha?: string;
  diffStat: DiffStat;
  /** Exact worktree diff identity captured with the same scope as reviews. */
  reviewSnapshot?: ReviewDiffSnapshot;
  draftTitle: string;
  draftBody: string;
  evidenceManifest?: EvidenceManifestEntry[];
  selectedEvidenceKeys?: string[];
  /** `selectedEvidenceKeys` is the operator's own choice; rebuilds keep it even when it selects nothing. */
  operatorSelectedEvidence?: true;
  validationSummaryPath?: string | null;
  validationSummaryHash?: string | null;
  /** Verified local command receipts for this package's source inputs, ADR-064. */
  deterministicChecks?: DeterministicChecklistCheck[];
  reviewArtifactIds: string[];
  dispatchMode?: 'interactive' | 'autonomous' | 'validation';
  gatePolicy: GatePolicy;
  /** Frozen at package preparation time so approval/review policy cannot drift with config edits. */
  reviewPolicy?: ReviewPolicy;
  publicationTarget: PublicationTarget;
  publicationStatus: PublicationStatus;
  supersededByPackageId?: string | null;
  createdAt: string;
  approvedAt?: string;
}

export interface ReadyGateInputSnapshot {
  ticketData?: RunTicketData;
  taskFile?: string | null;
  taskPrompt?: string;
  initialContext?: string;
  checklist?: string[];
  templateProvenance?: TemplateProvenance | null;
}

export interface ReviewBudgetExtension {
  requestId: string;
  runId: string;
  project: string;
  branch: string;
  repository?: string;
  prNumber?: number;
  headSha: string;
  previousLimit: number;
  limit: number;
  scopeBrief: string;
  principalId: string;
  principalSubject: import('../rpc/principal.js').PrincipalSubject;
  approvedAt: string;
}

/** Durable pending, verdict or no-verdict disposition of a reviewer admission. */
export interface ReviewRoundSettlement {
  reason: string;
  at: string;
  /** Pending reserves capacity; verdict spends a round. Other entries are no-verdict outcomes. */
  kind?: 'infrastructure-fallback' | 'pending' | 'verdict';
}

export interface ReviewRoundBudget {
  /** Admissions with a recorded reviewer verdict; pending launches spend no round. */
  used: number;
  limit: number;
  remaining: number;
  label: string;
  diagnosis?: string;
  extensions?: ReviewBudgetExtension[];
  extensionSummary?: string;
  /** Admitted attempts that ended without a verdict; they spend no round. */
  noVerdict: number;
  /** At this count, automatic review launches stop. */
  noVerdictLimit: number;
}

export interface ReadyGatePayload {
  kind: 'ready';
  gateReadiness?: RunGateReadiness;
  reviewRoundBudget?: ReviewRoundBudget;
  prNumber: number | null;
  repo: string | null;
  diffStat: DiffStat;
  workerReport: string;
  branch: string;
  slotId?: string;
  /**
   * Commit SHA the slot's branch pointed at when this gate was created.
   * Persisted so post-hoc viewers of a resolved gate know whether the
   * slot has moved on — the live diff in `ready-workspace` is against the
   * current HEAD, which may differ from what was reviewed. Undefined on
   * gates created before this field was introduced.
   */
  headSha?: string;
  recipeJson?: string;
  recipeQualityArtifact?: RecipeQualityArtifact | null;
  qualityReport?: EvidenceQualityReport | null;
  artifactManifest?: EvidenceManifestEntry[];
  reviewVerdict?: string;
  reviewSummary?: string;
  workerLearnings?: string;
  ciChecks?: Array<{ name: string; status: string; conclusion: string | null }>;
  acceptanceCriteria?: string[];
  /**
   * Verdict per criterion (ADR-060) as `artifacts/acceptance-status.json` held it
   * when the gate opened. Absent when the run wrote no ledger, so a pre-ledger
   * gate renders exactly as before.
   */
  acceptanceStatus?: AcceptanceStatusLedger | null;
  /** Why the ledger could not be read; shown instead of an empty panel. */
  acceptanceStatusError?: string;
  inputSnapshot?: ReadyGateInputSnapshot;
  prPackage?: ReadyGatePrPackage;
  /**
   * The title and body Farmslot will publish, when a re-render at gate open or
   * approval differs from the reviewed package's, and after publication the
   * ones it published, with `publishedAt`. Shown in place of
   * `prPackage.draftTitle`/`draftBody`; not part of the package hash, so
   * approval identity stays the reviewed package. Absent on older gates.
   */
  currentDescription?: { title: string; body: string; publishedAt?: string };
  reviewPolicy?: ReviewPolicy;
  reviews?: ReviewStatus[];
  /** Lineages a Request Review can continue, most recent first, with their session's availability. */
  reviewLineageOptions?: ReviewLineageOption[];
  reviewLaunchRejection?: PublicationReviewLaunchRejection;
  gatePolicy?: GatePolicy;
  /** Consolidated "what happened to reach this gate" snapshot (worker → reviews → cost). */
  gateSummary?: GateSummary;
  validationSummary?: string;
  publicationTarget?: PublicationTarget;
  publicationStatus?: PublicationStatus;
  stale?: boolean;
  draftEdits?: {
    title?: string;
    body?: string;
    selectedEvidenceKeys?: string[];
  };
  /**
   * Audit trail for the human evidence-refresh publish override
   * (`approve-publish-evidence-refresh`). Recorded when an operator carries a
   * stale-by-evidence-drift pass verdict forward onto the current package
   * without a re-review. Absent on every other approval path.
   */
  evidenceRefreshOverride?: EvidenceRefreshOverrideRecord;
  /**
   * Soft gate: commits the slot branch is behind its publication base (a stacked run's upstream
   * branch, else origin/<defaultBranch>; `git rev-list --count HEAD..origin/<base>`). Chip only.
   * Absent when the probe could not run.
   */
  behindMain?: number;
  /**
   * Non-destructive merge-tree conflict probe against the publication base. `true` on a
   * publication gate blocks every advancing action (`base-merge-conflict`), since the push would
   * refuse it. Absent when the probe could not run.
   */
  mergeConflicts?: boolean;
  /** Sample conflict paths from the merge-tree probe (capped). */
  mergeConflictPaths?: string[];
  /** Operator-facing next command (merge preferred during open review loops). */
  branchFreshnessHint?: string;
}

export interface EvidenceRefreshOverrideRecord {
  at: string;
  operator: string | null;
  restampedReviewIds: string[];
  oldReviewSubjectHashes: string[];
  newReviewSubjectHash: string;
}

export interface NoChangeGatePayload {
  kind: 'no-change';
  gateReadiness?: RunGateReadiness;
  disposition: WorkerTerminalDisposition;
  reason?: string;
  evidence?: WorkerTerminalEvidence;
  workerReport?: string;
  artifactManifest?: EvidenceManifestEntry[];
}

export interface SlotPickerPayload {
  kind: 'slot_picker';
  project: string;
  candidates: Array<{
    slotId: string;
    score: number;
    branch: string;
    lifecycle: string;
    health: SlotHealth;
    machine: string;
  }>;
  reason: 'no_free_slots' | 'all_stale' | 'all_unhealthy' | 'missing_required_resources';
}

/**
 * Branch-affinity nudge — surfaced when a busy slot is already on the target PR's branch
 * and the operator can reuse its loaded context instead of dispatching fresh on a stale slot.
 *
 * Emitted by FIND_SLOT only for headless entry points (CI-watch chained pr-complete after CI
 * fail, CLI dispatch, gateway restart recovery). The dispatch wizard surfaces the same data
 * inline via DispatchCandidatesResult.nudgeMeta and bypasses this card entirely.
 */
export interface BranchAffinityNudgePayload {
  kind: 'branch_affinity_nudge';
  project: string;
  ticketOrPr: string;
  prNumber?: number | null;
  candidate: {
    slotId: string;
    machine: string;
    branch: string;
    /** Runner currently active in the slot. Should always be populated when the candidate is
     * surfaced (the eligibility gate requires a runner with `supportsTmuxNudges`), but typed
     * as nullable to mirror `SlotStatus.runner` and avoid empty-string sentinels. */
    runner: string | null;
    /** Model of the prior worker, when known. Often null for legacy slots that never recorded one. */
    model: string | null;
    nudgeCount: number;
    /** Runner context-window usage percentage (0-100). Runner-agnostic; populated by whichever
     * node-side adapter knows how to read the active runner's status surface. Null when the
     * runner does not expose a value or the parse failed. */
    ctxPct: number | null;
    agentStatus: string;
    dispatchedAt: string | null;
    /** Run id currently bound to the slot — i.e., the prior run that nudge would supersede.
     * Read this as "priorRunId" at decision time; the field is named `currentRunId` to mirror
     * `SlotStatus.currentRunId` so wire-format consumers don't have to think about renames. */
    currentRunId: string | null;
    currentFlowType: string | null;
    uncommittedCount: number;
    /** First 10 paths from `git status --porcelain`. */
    uncommittedFiles: string[];
    /** Whether the match is an authoritative `prHealth.pr === prNumber` hit or a softer branch-slug-only match. */
    prMatchKind: 'pr-number' | 'branch-slug';
    /** True when the slot's runner supports tmux send-keys nudges. UI uses this to disable the
     * Nudge action button when false — only Fresh dispatch is offered for codex / opencode. */
    canNudge: boolean;
  };
  /** Free-slot fallback list. Reused from {@link SlotPickerPayload.candidates} so the 'pick'
   * action renders through the existing slot-picker UI without a second payload type. The
   * type alias is intentional: if SlotPicker's row shape evolves the nudge card inherits the
   * change. If they need to diverge, peel the alias and add explicit fields here. */
  freeSlotCandidates: SlotPickerPayload['candidates'];
  /** Soft warnings (e.g. 'family-mismatch', 'high-nudge-count', 'high-ctx-pct'). */
  riskFlags: string[];
}

/**
 * The run names an app the selected slot is not bound to. The slot's task
 * binding, Metro and launch actions follow the slot's app, so FIND_SLOT asks
 * before claiming it.
 */
export interface AppBindingMismatchPayload {
  kind: 'app_binding_mismatch';
  slotId: string;
  runApp: string;
  slotApp: string;
  /** `slot`: the pool slot's `app`; `project`: the project's default app. */
  source: 'slot' | 'project';
  /** Enabled slots of the run's project bound to the run's app; absent when they could not be listed. */
  boundSlots?: string[];
  /** The slot is an operator's pick from a slot picker: a Continue keeps that pick, even across a gateway restart. */
  operatorPick?: true;
}

export interface ImprovementFileChange {
  filePath: string;
  before: string;
  after: string;
}

export interface ImprovementDiffPayload {
  kind: 'improvement';
  learningContent: string;
  proposedChanges: ImprovementFileChange[];
  rationale: string;
  sourceRunId: string;
  project: string;
  analysisStatus?: 'analyzing' | 'completed' | 'no-content' | 'no-changes' | 'error';
  analysisStartedAt?: string;
  analysisError?: string;
  /**
   * How many times analysis has been started for this placeholder (initial
   * run + startup resumes). Bounds crash-loop retries: startup recovery
   * re-runs an interrupted `analyzing` placeholder only while below the cap.
   */
  analysisAttempts?: number;
  /** Candidate ownership is committed together with the accepted debrief's admission keys. */
  debriefAdmission?: import('./task-debrief.js').TaskDebriefAdmission;
}

export interface CommentsTriageSummary {
  total: number;
  real: number;
  falsePositive: number;
  outOfScope: number;
  fixed: number;
  botAddressed?: number;
  humanReviewersRequestingChanges?: number;
  humanCommentsAddressed?: number;
  unknownSource?: number;
  actionablePaths?: string[];
}

/** Who wrote a piece of PR feedback. Bot and human feedback stay distinguishable; unknown is never coerced. */
export type FeedbackAuthorKind = 'human' | 'bot' | 'unknown';

/**
 * How a feedback candidate relates to Farmslot work. A human request for
 * changes is a signal to investigate, never automatic proof that a worker
 * introduced the defect: review-only and follow-up-only runs must not be
 * blamed for another author's implementation.
 */
export type FeedbackAttributionKind =
  | 'family-change'
  | 'follow-up-only'
  | 'review-only'
  | 'unknown';

/** A recorded consumption: which rule/destination absorbed a feedback candidate. */
export interface FeedbackConsumption {
  /** Canonical knowledge destination, e.g. `git@github.com:Org/library.git:review/antipatterns.md`. */
  destination: string;
  /** Rule lesson or draft slug that consumed the candidate. */
  rule: string;
  /** Candidate revision that was consumed; a later edit keeps this link but shows as revised. */
  revision: string;
  /** sha256 of the comment body alone, so a triage-only re-read of the same text is not a revision. */
  bodyRevision?: string;
  recordedAt: string;
  decisionId?: string;
  commit?: string;
}

interface FeedbackCandidateBase {
  /** sha256 of `sourceKey` — stable across revisions and scans. */
  id: string;
  sourceKey: string;
  /** Provider signal revision when observed by the PR monitor, else the body hash. */
  revision: string;
  /** sha256 of the collapsed comment body when the body is known. */
  bodyRevision?: string;
  authorKind: FeedbackAuthorKind;
  path?: string;
  excerpt?: string;
  resolution: {
    state: 'open' | 'resolved' | 'fixed' | 'unknown';
    triage?: string;
    fixedInCommit?: string;
  };
  /** Runs whose triage, PR monitor or repair carried this feedback. */
  runIds: string[];
  familyId?: string;
  /** Family runs that produced code changes (dev/fix-bug roots, follow-up pushes). */
  familyChangeRunIds: string[];
  attribution: { kind: FeedbackAttributionKind; note: string };
  consumedBy?: FeedbackConsumption[];
  /** Set when a consumption was recorded against an earlier revision of this candidate. */
  revisedSinceConsumed?: boolean;
}

/**
 * One deduplicated unit of PR feedback captured for the learning loop.
 * Identity is the provider comment/review id, so repeated scans and repair
 * pushes reuse the same candidate; an edited comment changes `revision` only.
 */
export interface GitHubFeedbackCandidate extends FeedbackCandidateBase {
  /** `<host>/<owner>/<repo>#<number>:<kind>:<providerId>` */
  sourceKey: string;
  provider: 'github';
  repository: string;
  prNumber: number;
  kind: 'review-comment' | 'review';
  authorLogin?: string;
  sourceKind?: string;
  reviewState?: string;
  url?: string;
  /** Commit the reviewer was looking at, when the provider reports it. */
  reviewedCommit?: string;
  /** PR head at the time the candidate was last observed. */
  observedHead?: string;
  sources: Array<'comments-triage' | 'pr-monitor'>;
}

/**
 * A rejected visual criterion returned to the retained worker (ADR-062 Amendment 10).
 * Bound to its gateway receipt and repair, so it exists before any PR.
 */
export interface RepairFeedbackCandidate extends FeedbackCandidateBase {
  /** `farmslot/run/<runId>/repair/<repairId>:visual-repair:<receiptId>` */
  sourceKey: string;
  provider: 'farmslot';
  kind: 'visual-repair';
  runId: string;
  repairId: string;
  receiptId: string;
  claimId: string;
  /** Display name of the reviewer who raised the Issue. */
  reviewer?: string;
  sources: Array<'visual-repair'>;
}

export type FeedbackCandidate = GitHubFeedbackCandidate | RepairFeedbackCandidate;

export interface FeedbackCandidateSummary {
  total: number;
  human: number;
  bot: number;
  unknown: number;
  consumed: number;
  open: number;
}

export interface RetrospectivePayload {
  kind: 'retrospective';
  outcome: 'success' | 'failure' | 'partial' | 'cancelled' | 'unjudged' | 'unknown';
  whatThisIs: string;
  reviewVerdict?: string;
  reviewSummary?: string;
  workerLearnings?: string;
  reportExcerpt?: string;
  ciWatch?: {
    result?: string;
    passed?: number;
    failed?: number;
    pending?: number;
    total?: number;
  };
  actionEffects: Array<{
    actionId: string;
    summary: string;
  }>;
  rootRunId?: string;
  rootLearnings?: string;
  deltaLearnings?: string;
  commentsTriageSummary?: CommentsTriageSummary;
  /** Consolidated "what happened" snapshot, shared with the publication gate. */
  gateSummary?: GateSummary;
  /** Deduplicated PR feedback captured for this run/family, with attribution and consumption state. */
  feedbackCandidates?: FeedbackCandidate[];
  feedbackSummary?: FeedbackCandidateSummary;
}

/** Engine-collision decision payload — surfaces the prior runs that own the colliding
 *  task dirs so UI can deep-link to them (and let the operator retry from there)
 *  instead of forking a new family via `create-new`. priorRunIds is ordered newest-first.
 *  dirOwners maps each colliding dir to the owning run id (when resolved at decision
 *  creation); UI uses it to render per-dir chip links without re-scanning state and
 *  without risking cross-project taskFile substring collisions. */
export interface CollisionPayload {
  kind: 'collision';
  ticketSlug: string;
  existingDirs: string[];
  priorRunIds: string[];
  /** Pre-resolved owner run id per colliding dir. Absent on legacy decisions —
   *  UI should fall back to its own state scan when this field is missing. */
  dirOwners?: Record<string, string>;
}

export interface ReviewContinuationPayload {
  kind: 'review_continuation';
  recommendedActionId: string;
  prior: RepeatReviewContext;
}

/** One human-gated skill-antipattern draft routed from a DOMAIN learning entry.
 * Farmslot never writes to the skills repo — the draft carries the exact text
 * and target path for a human to open as a PR there (MANUAL-000075). */
export interface LearningsAntipatternDraft {
  /** Stable slug identifying the antipattern (the proposed rule heading). */
  id: string;
  /** Repository-relative path inside the canonical knowledge library, e.g. review/antipatterns.md. */
  targetPath: string;
  /** Canonical library repository the draft belongs in. */
  targetRepo?: string;
  /** The rules file section a tightening edits, for a checked (v1) lesson. */
  targetSection?: string;
  /** The rule change a checked (v1) lesson proposes, pending a person's decision. */
  proposal?: import('./review-rules.js').ReviewRuleProposal;
  symptom: string;
  cause: string;
  action: string;
  /** The original learnings.md bullet this draft was derived from. */
  sourceEntry: string;
}

/** A learning entry the router refused to guess about — visible, never dropped. */
export interface LearningsHold {
  entry: string;
  reason: string;
}

export type LearningsDraftReceipt =
  | { status: 'appended'; packageId: string; appendedAt: string }
  | { status: 'already-processed'; packageId: string }
  | { status: 'skipped'; reason: string };

/** Where a project's domain lessons land. Resolved from project configuration, never guessed. */
export interface KnowledgeDestination {
  repo: string;
  path: string;
  library?: string;
  source: 'vars.knowledge_destination' | 'static_review';
  /** `vars.knowledge_clients`: evidence repo → client, whose rules file is `<base>.<client>.md`. */
  clients?: Record<string, string>;
}

export interface LearningsDraftPayload {
  kind: 'learnings-draft';
  project: string;
  sourceRunId: string;
  drafts: LearningsAntipatternDraft[];
  holds: LearningsHold[];
  /** Inbox processed.jsonl outcome when a captured package correlates to the run. */
  receipt?: LearningsDraftReceipt;
  destination?: KnowledgeDestination;
  /** Unconsumed human feedback from the source family, shown beside the drafts for curation. */
  feedbackCandidates?: FeedbackCandidate[];
}

export type RunDecisionPayload =
  | OutputReviewPayload
  | ReviewGatePayload
  | ReadyGatePayload
  | NoChangeGatePayload
  | SlotPickerPayload
  | BranchAffinityNudgePayload
  | AppBindingMismatchPayload
  | ImprovementDiffPayload
  | LearningsDraftPayload
  | RetrospectivePayload
  | CollisionPayload
  | ReviewContinuationPayload
  | ResultDecisionPayload;

export type ResultDecisionActionId = 'send-back' | 'accept-result' | 'close-result';

/** Resolution action recording that a retrospective was consolidated in a bulk curation pass. */
export const RETROSPECTIVE_BATCH_EXTRACTED_ACTION = 'batch-extracted';

export const RETROSPECTIVE_ACTION_IDS = [
  'accept',
  'rework',
  'dismiss',
  RETROSPECTIVE_BATCH_EXTRACTED_ACTION,
] as const;

export type RetrospectiveActionId = (typeof RETROSPECTIVE_ACTION_IDS)[number];

export type RetrospectiveResolvedAction = RetrospectiveActionId | 'superseded';

/** One action of a result decision, offered or shown unavailable with its reason. */
export interface ResultDecisionActionState {
  id: ResultDecisionActionId;
  available: boolean;
  unavailableReason?: string;
  /** Accept records a written reason; the others take one optionally. */
  requiresReason: boolean;
}

/** The delivered head, or for a run without a reviewed head its captured report. */
export type ResultDecisionDelivered =
  | { headSha: string; branch?: string }
  | { reportPath: string; manifestDigest: string };

/**
 * A delivered result the review or a completion prerequisite did not accept
 * (ADR-065 Amendment 7). The run is `needs-decision` until one action settles it.
 */
export interface ResultDecisionPayload {
  kind: 'result-decision';
  stoppedAt: 'review' | 'complete' | 'finalize';
  /** One sentence: why the run stopped. */
  reason: string;
  /** After REVIEW: the unresolved findings at the delivered head. */
  findings?: ReviewIssue[];
  /** After COMPLETE or FINALIZE: the refused prerequisite. */
  refusal?: { message: string; reasons: RunGatePrerequisiteReason[] };
  delivered: ResultDecisionDelivered;
  findingsDigest: string;
  /** The held run's output review, which carries its snapshot's evidence and overrides. */
  outputReviewDecisionId?: string;
  actions: ResultDecisionActionState[];
}

/** Who settled a result decision, how, and on which result. */
export interface ResultDecisionReceipt {
  action: ResultDecisionActionId;
  principalId: string;
  reason?: string;
  decidedAt: string;
  delivered: ResultDecisionDelivered;
  findingsDigest: string;
}

/** Review retained output independently of worker outcome or publication. */
export interface OutputReviewPayload {
  artifactBundle?: RunArtifactBundleRef;
  kind: 'output-review';
  claimOverrideReceiptIds?: string[];
  /** Authenticated visual judgments captured by this review snapshot. */
  visualJudgmentReceiptIds?: string[];
  manifestDigest: string;
  reportPath: string;
}

export interface RunOutput {
  artifactBundle?: RunArtifactBundleRef;
  retentionMissingData?: string[];
  capturedAt: string;
  workerFinished: boolean;
  artifactManifest: ArtifactRef[];
  manifestDigest: string;
  /** List projection only; run.get retains the full manifest. */
  artifactManifestOmitted?: boolean;
  reportPath?: string;
  captureError?: string;
  /** Operator closed execution without changing its validation verdict. */
  closedAt?: string;
  /** Execution is closed but owned-resource cleanup needs another attempt. */
  closeError?: string;
  cleanupPending?: boolean;
}

export function runOutputCloseUnavailableReason(run: Run): string | null {
  if (!run.metrics.outcome) return 'Record the worker outcome before closing execution.';
  if (run.park && !['restored', 'cancelled'].includes(run.park.phase))
    return 'Restore or cancel the machine pause before closing this execution.';
  if (
    run.completionPolicy !== 'artifact-only' ||
    run.lane === 'comparison' ||
    run.engineState?.evalExperiment ||
    run.reviewWorkspace ||
    run.readOnly
  )
    return 'This workflow uses its existing completion gate.';
  if (run.status === 'done' && run.output?.closedAt) return null;
  if (
    !run.output?.workerFinished ||
    !['blocked', 'failed', 'paused', 'done'].includes(run.status) ||
    run.steps.some((step) => step.status === 'running')
  )
    return 'Wait for the worker and its execution steps to finish.';
  if (!run.output.reportPath || run.output.captureError)
    return 'Refresh the retained report before closing execution.';
  if (
    run.decisions.some(
      (decision) =>
        !decision.resolvedAt &&
        decision.payload?.kind !== 'output-review' &&
        decision.type !== 'retrospective',
    )
  )
    return 'Resolve the other pending run decisions first.';
  return null;
}

/** Workflow-owned output review policy, shared by planning and retained output presentation. */
export function runOutputReviewEnabled(
  run: Pick<Run, 'completionPolicy' | 'lane' | 'engineState' | 'reviewWorkspace'> &
    Partial<Pick<Run, 'flowType'>>,
): boolean {
  return (
    run.flowType !== 'pr-complete' &&
    run.completionPolicy === 'artifact-only' &&
    run.lane !== 'comparison' &&
    !run.engineState?.evalExperiment &&
    !run.reviewWorkspace
  );
}

export interface RunDecision {
  id: string;
  type: DecisionType;
  title: string;
  description: string;
  actions: DecisionAction[];
  createdAt: string;
  resolvedAt?: string;
  resolvedAction?: RetrospectiveResolvedAction | (string & {});
  /** Authoritative human policy waiver, stamped only by the gateway. */
  evidenceAttestation?: EvidencePolicyAttestation;
  /** The gate's reason when an adopted human publication resolved it. */
  publicationAdoption?: {
    receiptId: string;
    match: import('./human-publication.js').PublicationAdoptionMatch;
    reason: string;
  };
  /** Normal publication authority, retained on the resolution rather than the frozen package. */
  publicationApproval?: {
    principalId: string;
    displayName: string;
    subjectKind: import('../rpc/principal.js').Principal['subject']['type'];
    packageHash: string;
    visualJudgmentReceiptIds: string[];
    claimOverrideReceiptIds: string[];
    approvedAt: string;
    /** Accept Review Findings and Publish only (ADR-065 Amendment 8). */
    acceptedFindings?: { findings: GateReviewFinding[]; digest: string };
    reason?: string;
    headSha?: string;
    approver?: EvidenceAttestationApprover;
  };
  /** Completed failure-triage assessment consulted at resolution, without implied causation. */
  triageAssessmentId?: string;
  payload?: RunDecisionPayload;
  /**
   * Detail keys `run.list` left out because their values are large (review
   * markdown, input snapshots, PR packages, artifact manifests). Absent on
   * `run.get`, `run.forSlot` and every run event, which carry the full
   * payload/context; `context.checkSnapshot` also names omitted CI context.
   * A reader that needs one of these keys fetches the run directly.
   */
  payloadTrimmed?: string[];
  selectionData?: Record<string, unknown>;
  context?: Record<string, unknown>;
}

/** A single ticket referenced by a PR (linked from PR body, commit trailers, etc.) */
export interface LinkedTicket {
  ref: string; // "PROJ-2863" or "owner/repo#123"
  url: string; // Deep link (Jira browse URL, GitHub issue URL)
  title: string; // Ticket title (empty if fetch failed)
  description: string; // Full description (empty if fetch failed)
  source: 'jira' | 'github';
  /** Fetched only because the PR body links it; derived again from the current body on each fetch. */
  fromPrBody?: boolean;
}

/** GitHub merge/integration signals for review-pr TASK context (informational). */
export interface PrIntegrationStatus {
  mergeable?: string;
  mergeStateStatus?: string;
  /** Operator/worker-facing summary — not a prepare gate. */
  note?: string;
}

export interface RunTicketRefresh {
  principalId: string;
  principalGeneration?: number;
  requestedAt: string;
  appliedAt?: string;
  supersededAt?: string;
  previousCriteria: string[];
  criteria: string[];
}

export interface RunTicketData {
  source: 'jira' | 'github' | 'both' | 'manual';
  issueType?: string; // Jira issue type: Bug, Task, Story, etc.
  title: string;
  description: string;
  acceptanceCriteria: string[];
  affectedArea: string;
  stepsToReproduce: string[];
  screenshots: string[];
  labels: string[];
  jiraKey?: string;
  githubIssue?: string;
  comments?: string[]; // Last 10 Jira comments, "Author (date): text" format
  /**
   * Tickets referenced by a PR (review-pr flow only).
   * Multiple keys are supported — PRs often fix several tickets at once.
   * Each entry is pre-fetched from its source so templates can render without
   * extra round-trips.
   */
  linkedTickets?: LinkedTicket[];
  /** GitHub merge state for review-pr — surfaced in TASK.md, never blocks prepare. */
  prIntegration?: PrIntegrationStatus;
}

export interface RunGrade {
  difficulty: 'low' | 'medium' | 'high' | 'extreme';
  rationale: string;
  modelRecommendation: string;
  score?: number;
}

export interface ProofTargetVerdict {
  id: string;
  target: string;
  verdict: 'pass' | 'fail' | 'not-applicable';
  note?: string;
}

export interface HumanGrade {
  recipe_semantic: 'good' | 'ok' | 'bad';
  reasoning: string;
  graded_by: string;
  graded_at: string;
  proof_target_verdicts?: ProofTargetVerdict[];
}

export const DEFAULT_GRADER_ID = 'unknown';

export type RunFamilyCompletionState = 'active' | 'complete' | 'failed' | 'mixed';
export type RunSelfLearningEligibilityState = 'eligible' | 'blocked' | 'unknown';

export const RUN_SELF_LEARNING_MISSING_SIGNALS = [
  'missing-evidence-signal',
  'missing-learnings-signal',
  'missing-recipe-signal',
  'missing-diff-signal',
] as const;
export type RunSelfLearningMissingSignal = (typeof RUN_SELF_LEARNING_MISSING_SIGNALS)[number];

export const RUN_SELF_LEARNING_BLOCK_REASONS = [
  'active-runs',
  'pending-decisions',
  'no-successful-run',
] as const;
export type RunSelfLearningBlockReason = (typeof RUN_SELF_LEARNING_BLOCK_REASONS)[number];

export interface RunSelfLearningEligibility {
  state: RunSelfLearningEligibilityState;
  reasons: RunSelfLearningBlockReason[];
  missingSignals: RunSelfLearningMissingSignal[];
}

export interface RunFamilyReadinessSummary {
  familyId: string;
  familyRootTicketOrPr: string;
  project: string;
  latestRunId: string;
  latestRunAt: string;
  runCount: number;
  terminalRunCount: number;
  activeRunCount: number;
  failedRunCount: number;
  completionPercent: number;
  completionState: RunFamilyCompletionState;
  eligibility: RunSelfLearningEligibility;
}

export interface RunProjectAnalyticsSummary {
  project: string;
  familyCount: number;
  runCount: number;
  activeFamilyCount: number;
  completedFamilyCount: number;
  eligibleFamilyCount: number;
  blockedFamilyCount: number;
  unknownFamilyCount: number;
  latestRunAt: string;
}

export interface RunListSummaryMeta {
  /** First PR summaries describe only the runs returned in this run.list response after filters, sorting, and limit. */
  scope: 'returned-runs';
  /** Number of returned runs used to compute family/project summaries. */
  summaryRunCount: number;
  /** Matching run count before run.list limit truncation; mirrors RunListResult.totalCount. */
  totalCount: number;
  /** True when the returned-run summary is a partial view of the matching result set. */
  isTruncated: boolean;
}

/**
 * One child checklist unit's cost roll-up (ADR-060). Persisted on
 * {@link RunMetrics} so a pruned task directory still carries the child's step
 * count and duration. `status` is the child signal's own status — never the
 * gateway's `stale` projection, which is a live read, not a recorded fact.
 */
export interface RunSubtaskMetrics {
  id: string;
  /** Parent checklist basename and 1-based step the unit hangs off. */
  parent: { checklist: string; stepNumber: number };
  source: SubtaskSource;
  /** Child signal status at capture time (`running`, `blocked`, `complete`, …). */
  status: WorkerSignalStatus | null;
  /** First to last child mark; null when the child never marked a step. */
  durationMs: number | null;
  completedSteps: number;
  totalSteps: number;
  checklistTiming?: WorkerSignalChecklistTiming;
}

export interface RunMetrics {
  durationMs?: number;
  nudgeCount: number;
  /** ADR-032 Phase 1: tmux nudges that timed out waiting for runner busy-clear. */
  nudgeTimeoutCount?: number;
  model: string | null;
  runner: string | null;
  runnerSessionId?: string | null;
  runnerSessionPath?: string | null;
  /**
   * Recycle snapshot of the primary runner transcript. Pointer only; the bytes
   * live under `.runs/session-archives/`. Not eval evidence and not a farmrun payload.
   */
  runnerSessionArchive?: RunnerSessionArchiveRef;
  /** One ref per worker session, in capture order (ADR-039 Amendment 10). */
  runnerSessionArchives?: RunnerSessionArchiveRef[];
  /**
   * Operator-local provider subscription label that actually funded this run
   * (after any in-place failover). Label only — never an email, token, or home path.
   */
  providerAccountLabel?: string | null;
  outcome?: 'success' | 'failure' | 'partial' | 'cancelled' | 'unjudged';
  disposition?: WorkerTerminalDisposition;
  terminalEvidence?: WorkerTerminalEvidence;
  /** Per-step checklist timing from the worker's SIGNAL.json, persisted at finalize so it survives task-dir pruning. */
  checklistTiming?: WorkerSignalChecklistTiming;
  /**
   * One entry per registered child checklist unit (ADR-060), read from
   * `subtasks/index.json` plus each child signal at monitor completion so child
   * durations survive task-dir pruning the way `checklistTiming` does.
   */
  subtasks?: RunSubtaskMetrics[];
  costEstimate?: number;
  // Session-truth fields populated from the worker's transcript via session-usage.sh.
  // Help diagnose cost anomalies (e.g. dispatched sonnet but fast-mode forced opus).
  sessionTurns?: number;
  /** Worker tool calls, all sessions; see `sessionUsage[].toolUsage` for the per-step split. */
  sessionToolCalls?: number;
  sessionToolCallsBeforeFirstMark?: number;
  /** Native usage capture failure, retained rather than displayed as observed zero. */
  sessionUsageError?: string;
  sessionInputTokens?: number;
  sessionOutputTokens?: number;
  sessionCacheCreation?: number;
  sessionCacheRead?: number;
  sessionTotalTokens?: number;
  /** Provider charges from an archive-only historical projection. Not an attempt cost. */
  retainedArchiveProviderReportedCostUsd?: number;
  /** Whether the session fields are raw transcript totals or a retained-review generation delta. */
  sessionUsageScope?: 'session-total' | 'review-generation-delta' | 'review-chain-total';
  /** Raw retained transcript total used as the next review generation's subtraction baseline. */
  reviewChainUsageTotal?: RunnerSessionUsage;
  actualModel?: string;
}

export type RunCompletionPolicy = 'default' | 'artifact-only';

export function isRunCompletionPolicy(value: unknown): value is RunCompletionPolicy {
  return value === 'default' || value === 'artifact-only';
}
/** Local work retained before a checkout mutation; also used for ownerless work. */
export interface ParkedRunCommits {
  slotId: string;
  ref: string;
  branch: string;
  baseSha: string;
  headSha: string;
  /** The parked commits not on any remote, newest first. */
  commits: string[];
  parkedAt: string;
  kind?: 'commits' | 'worktree';
  purpose?: 'checkpoint' | 'prior-work';
  sourceHeadSha?: string;
  indexArchiveSha?: string;
  fingerprint?: string;
  operationKey?: string;
  repoKey?: string;
  metadataRef?: string;
  worktreeTreeSha?: string;
  runId?: string;
  storageVersion?: number;
  prunedAt?: string;
  pruneReason?: 'age' | 'remote';
}

/** `none`: the REVIEW step's pipeline code review does not run. Only for artifact-only dev runs. */
export type RunPipelineReviewPolicy = 'default' | 'none';

export function isRunPipelineReviewPolicy(value: unknown): value is RunPipelineReviewPolicy {
  return value === 'default' || value === 'none';
}

/** Flows whose artifact-only run closes on its retained output and never pushes. */
const PIPELINE_REVIEW_OFF_FLOWS: readonly FlowType[] = ['dev', 'fix-bug'];

/**
 * Why a run's pipeline review is off, or null when it runs. Only an artifact-only dev or fix-bug
 * run may turn it off: it closes on its retained output and never pushes or publishes.
 */
export function pipelineReviewOffReason(
  run: Partial<Pick<Run, 'pipelineReview' | 'completionPolicy' | 'flowType'>>,
): string | null {
  return run.pipelineReview === 'none' &&
    run.completionPolicy === 'artifact-only' &&
    !!run.flowType &&
    PIPELINE_REVIEW_OFF_FLOWS.includes(run.flowType)
    ? 'Pipeline review is off for this artifact-only run (pipelineReview none).'
    : null;
}

/** The refusal for a create or preview request whose `pipelineReview` would not be honored as asked. */
export function pipelineReviewPolicyError(params: {
  pipelineReview?: unknown;
  completionPolicy?: RunCompletionPolicy;
  flowType?: FlowType;
  reviewSequence?: readonly unknown[];
  reviewPolicy?: unknown;
  engineState?: { evalExperiment?: unknown };
}): string | null {
  const policy = params.pipelineReview;
  if (policy === undefined || policy === 'default') return null;
  if (!isRunPipelineReviewPolicy(policy))
    return `pipelineReview must be 'default' or 'none', not ${JSON.stringify(policy)}.`;
  if (params.completionPolicy !== 'artifact-only')
    return 'pipelineReview none is only for artifact-only runs: set completionPolicy artifact-only.';
  if (!params.flowType || !PIPELINE_REVIEW_OFF_FLOWS.includes(params.flowType))
    return `pipelineReview none is only for dev and fix-bug runs; ${params.flowType ?? 'flowless'} runs push or publish, so they keep their review.`;
  if (params.reviewSequence?.length || params.reviewPolicy !== undefined)
    return 'pipelineReview none turns the review off; drop reviewSequence and reviewPolicy.';
  if (params.engineState?.evalExperiment)
    return 'pipelineReview none would skip the eval judge; an eval run keeps its review.';
  return null;
}

export type RunStartRefSource =
  | { kind: 'manual' }
  | { kind: 'package'; packagePath: string }
  | { kind: 'merged-pr'; repo?: string; prNumber?: number }
  | { kind: 'git-ref'; repository?: string; ref?: string };

/**
 * The build on the slot when the run's worker started: installed by a pinned
 * prepare (`enforced`), or observed on an excluded eval trial. Analysis filters
 * comparison cells whose build does not match their start commit.
 */
export interface RunPrepareArtifact {
  kind: 'runway' | 'source';
  slotId: string;
  /** The start commit the build was installed for. */
  baseSha: string;
  /** Runway workflow run id; absent for a source build. */
  runId?: string;
  /**
   * Commit the installed build was made from: always set when `enforced`; an
   * observed record keeps it only when the slot reported a full commit.
   */
  revision?: string;
  platform: string;
  installedAt: string;
  /** True when prepare installed and verified it; false when it was only observed. */
  enforced: boolean;
}

export interface RunStartRefProvenance {
  requestedRef: string;
  resolvedSha?: string;
  resolvedAt?: string;
  source?: RunStartRefSource;
}

/**
 * Where a stacked run sits (ADR-040 stacked work). Present only on a dev/fix-bug
 * run whose work-graph node stacks on another node's published PR; every other
 * run leaves it unset and behaves as before.
 */
export interface RunStack {
  upstreamNodeId: string;
  upstreamRunId: string;
  /** Upstream PR head branch on origin. The work branch starts here and the PR targets it. */
  baseBranch: string;
  upstreamPrNumber: number;
  upstreamPrUrl?: string;
  /** Verified upstream commit, recorded by prepare or retained-run attachment. */
  resolvedSha?: string;
  /** Work-graph nodes stacked on this run, for the task brief. */
  downstream?: string[];
  /** Set once the upstream merged and the PR base moved to this branch. */
  retargetedTo?: string;
  /** The upstream PR's merge commit on that branch, recorded with `retargetedTo`. */
  upstreamMergeSha?: string;
  /** When Farmslot saw the upstream PR merge, kept here so it outlives the upstream run. */
  upstreamMergedAt?: string;
}

export interface SlotRunHistoryEntry {
  runId: string;
  familyId: string;
  status: RunStatus;
  flowType: FlowType;
  /** The run's domain, so a prepare-for-run from history can send it. */
  domain?: string;
  ticketOrPr: string;
  /** Covered Jira key union for compact history clients. */
  linkedTicketRefs?: string[];
  summary?: string;
  project: string;
  branch: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  durationMs?: number;
  runner: string | null;
  model: string | null;
  actualModel?: string;
  runnerSessionId?: string | null;
  runnerSessionPath?: string | null;
  taskFile: string | null;
  taskDir: string | null;
  artifactDir: string | null;
  /** PR opened or reviewed by this run, when known. Slot history uses this to keep historical workspace cards linkable. */
  prNumber: number | null;
  /** Best-known contribution diff summary from retained run metadata. Used by compact workspace clients without fetching the full run. */
  diffStat: DiffStat & { available: boolean };
  /** Number of retained before/after visual evidence pairs for compact slot-history clients. */
  visualPairCount: number;
  links?: RunLink[];
  runRecordPath: string;
  currentForSlot: boolean;
}

export type WorkerTerminalDisposition =
  | 'fixed'
  | 'already_fixed'
  | 'not_reproducible'
  | 'blocked'
  | 'failed';

export interface WorkerTerminalEvidence {
  reportPath?: string;
  artifacts?: string[];
  confidence?: 'low' | 'medium' | 'high';
}

/**
 * Compare the dispatched model short-name (e.g. "sonnet") against the actual
 * model reported by the worker's session transcript (e.g. "claude-sonnet-4-6").
 * Returns true if they refer to the same family. Used to detect model drift
 * caused by fast-mode / `/model` sticky config overriding the --model flag.
 */
export function modelsMatch(
  dispatched: string | null | undefined,
  actual: string | null | undefined,
): boolean {
  if (!dispatched || !actual) return true;
  const d = dispatched.toLowerCase();
  const a = actual.toLowerCase();
  if (d === a) return true;
  if (a.includes(d)) return true;
  const aliases: Record<string, string> = {
    sonnet: 'claude-sonnet',
    opus: 'claude-opus',
    haiku: 'claude-haiku',
  };
  const prefix = aliases[d];
  return prefix ? a.startsWith(prefix) : false;
}

/**
 * Tag a comparison-lane sibling with a `<runner>-<safe(model)>` variant so
 * the duplicate-run guard (assertDuplicateRunAllowed in run.ts) sees it as
 * distinct from any existing sibling in the family. The format is shared
 * between the dispatch wizard's submit handler and run-detail's "Re-run
 * alongside" href builder — keeping it in protocol prevents the two from
 * silently drifting apart, which would let the duplicate guard reject runs
 * that were supposed to be valid forks.
 *
 * Returns an empty string when either input is falsy so callers can keep a
 * fallback to URL-prefilled values without crashing on partial state.
 */
export function buildComparisonVariant(
  runner: string | null | undefined,
  model: string | null | undefined,
): string {
  if (!runner || !model) return '';
  const safeModel = model
    .replace(/[^a-zA-Z0-9]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  // An all-punct model (e.g. '!!!') sanitizes to '', and `${runner}-` would
  // leave a stray trailing dash that downstream URL/shell consumers don't
  // expect. Returning '' lets callers omit the variant param entirely instead
  // of producing a malformed tag the duplicate-run guard would have to parse.
  if (!safeModel) return '';
  return `${runner}-${safeModel}`;
}

/**
 * Pick the next free comparison-lane variant tag for a (runner, model) pair
 * within a family. Returns `buildComparisonVariant(runner, model)` when no
 * sibling already uses that tag; otherwise appends `-v2`, `-v3`, … until a
 * free slot is found. Used by the dispatch wizard's same-runner+same-model
 * comparison flow (e.g. operator edited templates and wants to re-run with
 * the same model) so the duplicate-run guard at run.ts:assertDuplicateRunAllowed
 * accepts the new sibling.
 */
export function nextFreeComparisonVariant(
  familyRuns: ReadonlyArray<{ variant?: string | null }>,
  runner: string | null | undefined,
  model: string | null | undefined,
): string {
  const base = buildComparisonVariant(runner, model);
  if (!base) return '';
  const taken = new Set<string>();
  for (const run of familyRuns) {
    const v = run.variant ?? '';
    if (v) taken.add(v);
  }
  if (!taken.has(base)) return base;
  for (let n = 2; n < 1000; n++) {
    const candidate = `${base}-v${n}`;
    if (!taken.has(candidate)) return candidate;
  }
  // Practically unreachable — 998 same-runner+same-model siblings of one ticket
  // would be a runaway. Return '' so callers (the dispatch wizard) treat it as "no
  // free variant" via isVariantInputBlocked instead of crashing the Lit render tick.
  return '';
}

/** Incremental/cached session-usage sample for soft turn/token budgets. */
export interface RunMonitorBudgetUsageState {
  path: string | null;
  size: number;
  mtimeMs: number;
  offset: number;
  turns: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheCreation: number;
  cacheRead: number;
  /** Distinct assistant messages already counted across restored sampler windows. */
  claudeMessageIds?: string[];
  sampledAt?: string;
  unavailableReason?: string;
  /** Persistent fail-closed reason when bounded parsing loses accounting integrity. */
  integrityFailureReason?: string;
  /** True while advancing past a record larger than the bounded read window. */
  skippingOversizedRecord?: boolean;
  /** Count of records skipped for exceeding the window (their usage is uncounted). */
  skippedOversizedRecords?: number;
  /**
   * Last session-total reading for runners that restate totals rather than reporting
   * per-record usage (codex). Zeros mean counting from the start of the transcript;
   * absent means counting started at a byte offset, so the next reading only sets the
   * reference.
   */
  lastCumulative?: { input: number; output: number; cacheRead: number; total: number };
  /** Discard the next complete record: it is the previous writer's in-flight record. */
  discardNextRecord?: boolean;
  /** Filesystem identity of the counted transcript; path equality is not identity. */
  fileId?: string;
  /**
   * True once counting has been deliberately anchored at a byte offset (a warm-handoff
   * pin). Providers report increments, so there is no total to subtract.
   */
  baselineCaptured?: boolean;
  /** Legacy: parent totals the pre-increment guard subtracted. Migrated on restore. */
  baselineTurns?: number;
  baselineTotalTokens?: number;
}

/** Persisted form of the budget guard's delivery state machine. */
export interface RunBudgetDeliveryState {
  phase: 'ok' | 'breach-pending' | 'delivered' | 'abandoned' | 'unenforceable';
  pendingMessage: string | null;
  operatorMessage: string | null;
  attempts: number;
  firstHeldAt?: number;
}

export interface RunOperatorWait extends WorkerOperatorWait {
  contextId: string;
  attemptId: string;
}

export interface RunMonitorState {
  nudgeCount: number;
  lastPollAt: string;
  startedAt: string;
  lastPaneHash?: string;
  /** ISO time of last structured runner progress; used to restore stuck clocks. */
  lastStructuredProgressAt?: string;
  /** Confirmed operator wait time excluded from the monitor's execution timeout. */
  operatorWaitMs?: number;
  /**
   * Time the monitor itself spent blocked on a decision card, excluded from the
   * execution timeout.
   *
   * Separate from {@link operatorWaitMs}, which is recomputed each poll from the
   * worker's own `waitingForOperator` signal and so cannot carry a wait the
   * gateway owns. A run that sat on a `runner unavailable` card for a minute had
   * that minute charged to the worker's monitoring window, and was re-blocked as
   * "interactive handoff exceeded 90 min" seconds after Continue.
   */
  gateWaitMs?: number;
  /**
   * When the monitor started waiting on the card it is on now, written before
   * the wait and cleared when it ends.
   *
   * A restart while an operator is still reading a card would otherwise lose
   * that whole slice: the monitor only adds a wait to {@link gateWaitMs} once it
   * finishes, so without this the recovered loop charges the time it was down to
   * the worker and can re-block the run immediately.
   */
  gateWaitStartedAt?: string;
  /**
   * The decision {@link gateWaitStartedAt} belongs to.
   *
   * The marker alone cannot say whose wait it is, and more than one monitor can
   * be alive for a run — a replayed loop raises its own card while the retiring
   * one unwinds. Whatever ends a wait (its own settlement, or an operator
   * extending the window from the card) may only clear the marker of the
   * decision it actually answered.
   */
  gateWaitDecisionId?: string;
  /** Inactivity grace after explicit resume; this is not worker progress. */
  operatorResumedAt?: string;
  /** A fresh transcript baseline gets a new ID, independent of the timeout clock. */
  budgetWindowId?: string;
  /** ID of the accounting window that produced the persisted delivery state. */
  budgetDeliveryWindow?: string;
  /** True after a one-shot usage-budget warning was emitted for this monitor session. */
  budgetWarned?: boolean;
  /** True after a budget nudge was confirmed delivered (may retry while false). */
  budgetNudgeSent?: boolean;
  /**
   * Delivery attempts made for the budget nudge. Retries stop at
   * MAX_BUDGET_NUDGE_ATTEMPTS so an unconfirmable pane cannot accumulate copies
   * of the warning in the runner composer.
   */
  budgetNudgeAttempts?: number;
  /** Epoch ms of the first mid-turn deferral of a pending budget warning. */
  budgetFirstDeferredAt?: number;
  /** The budget guard's delivery state. Supersedes the flags below. */
  budgetDelivery?: RunBudgetDeliveryState;
  /** Append-only transcript sample cache for the soft budget guard. */
  budgetUsage?: RunMonitorBudgetUsageState;
}

export interface RunLink {
  label: string; // e.g. "Jira", "PR", "Issue"
  url: string;
}

export type RunAutoRecoveryProposalStatus =
  | 'idle'
  | 'manual-in-progress'
  | 'auto-in-progress'
  | 'disabled';
export interface RunRecoveryRuntimeProposal {
  status: RunAutoRecoveryProposalStatus;
  proposalId?: string;
  generation: number;
}

/** ADR-039 Amendment 10: the output a run was graded on, and its retained diff. */
export interface RunGradedOutput {
  /** sha256 of the graded diff against the dispatch head. */
  diffSha256: string;
  /** The published commit, or the working tree release graded before it reset the slot. */
  source: 'committed' | 'working-tree';
  /** The commit graded; for a working tree, the ref release parked its commits under, if any. */
  ref: string | null;
  /** The diff bytes, relative to the episode store; absent when the diff exceeded 32 MiB. */
  path?: string;
  sizeBytes: number;
  recordedAt: string;
}

/** ADR-039 Amendment 10: an append-only attempt the step history and recovery records miss. */
export interface RunAttemptLogEntry {
  kind: 'dispatch' | 'replay' | 'recovery' | 'infra-failure' | 'operator';
  step?: string;
  at: string;
  error?: string;
  recovery?: string;
}

export interface RunReplayStep {
  id: string;
  attempt: number;
  stepName: string;
  startedAt: string;
  completedAt?: string;
  status: 'started' | 'completed' | 'failed' | 'cancelled';
  triggeredBy: 'auto-recovery' | 'operator';
  intelligenceActionId?: string;
}

export const INTELLIGENCE_ACTION_ACTORS = ['auto-recovery', 'auto-grade', 'auto-nudge'] as const;
export type IntelligenceActionActor = (typeof INTELLIGENCE_ACTION_ACTORS)[number];
export const INTELLIGENCE_ACTION_TIERS = ['deterministic', 'llm-refined', 'hybrid'] as const;
export type IntelligenceActionTier = (typeof INTELLIGENCE_ACTION_TIERS)[number];
export const INTELLIGENCE_ACTION_OUTCOMES = ['applied', 'proposed', 'skipped', 'errored'] as const;
export type IntelligenceActionOutcome = (typeof INTELLIGENCE_ACTION_OUTCOMES)[number];
export const INTELLIGENCE_ACTION_OUTCOME_REASONS = [
  'max_attempts_per_step',
  'family_cap',
  'cooldown_active',
  'non_recoverable_category',
  'low_confidence',
  'budget_exceeded',
  'pattern_disabled',
  'manual_in_progress',
  'dead_letter',
] as const;
export type IntelligenceActionOutcomeReason = (typeof INTELLIGENCE_ACTION_OUTCOME_REASONS)[number];
export const INTELLIGENCE_ACTION_FOLLOWUPS = [
  'recovered',
  'failed-again',
  'human-overrode',
  'cancelled',
] as const;
export type IntelligenceActionFollowup = (typeof INTELLIGENCE_ACTION_FOLLOWUPS)[number];
export const INTELLIGENCE_ACTION_PROPOSED_TYPES = [
  'run.replayStep',
  'slot.reset',
  'slot.cleanupProcesses',
  'slot.fixtureRefresh',
  'tmux.send',
] as const;
export type IntelligenceActionProposedType = (typeof INTELLIGENCE_ACTION_PROPOSED_TYPES)[number];
export interface IntelligenceActionGuard {
  name: string;
  passed: boolean;
  reason?: string;
}
export interface IntelligenceAction {
  id: string;
  timestamp: string;
  decidedAt: string;
  runId: string;
  familyId?: string;
  project?: string;
  stepName?: string;
  actor: IntelligenceActionActor;
  verdict: {
    category?: FailureCategory;
    patternId?: string;
    confidence: RunRecoveryProposalConfidence;
    rationale?: string;
  };
  guards: IntelligenceActionGuard[];
  outcome: IntelligenceActionOutcome;
  outcomeReason?: IntelligenceActionOutcomeReason;
  latencyMs?: number;
  appliedAction?: {
    type: IntelligenceActionProposedType;
    stepName?: string;
    replayRunId?: string;
    tmuxKeys?: string;
  };
  followupOutcome?: IntelligenceActionFollowup;
  tier: IntelligenceActionTier;
  costUsd: number;
}
export interface IntelligenceActionsSummary {
  /** Count of records after date filtering; independent from the returned page size. */
  total: number;
  byActor: Record<string, number>;
  byOutcome: Record<string, number>;
  /** Most recent records after date filtering, capped by request limit. */
  records: IntelligenceAction[];
  metadata: { parseFailures: number; shapeDriftFailures: number };
}

export const RUN_TAG_MAX_COUNT = 20;
export const RUN_TAG_MAX_LENGTH = 40;

export function normalizeRunTag(value: string): string {
  return value
    .trim()
    .replace(/^#+/, '')
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9._-]/g, '')
    .slice(0, RUN_TAG_MAX_LENGTH);
}

export function normalizeRunTags(values: readonly string[] | undefined | null): string[] {
  if (!values?.length) return [];
  const tags = new Set<string>();
  for (const raw of values) {
    const tag = normalizeRunTag(String(raw));
    if (tag) tags.add(tag);
    if (tags.size >= RUN_TAG_MAX_COUNT) break;
  }
  return [...tags].sort((a, b) => a.localeCompare(b));
}

/**
 * The single contract for domain overlay names. A domain name lands in
 * fixture paths, sed replacement text (sync-fixtures.sh, which enforces the
 * same rule shell-side), and worker-template variant file names — so it is a
 * lowercase slug with no separators, no sed metacharacters, and no
 * leading/trailing punctuation. Validate at the entry point with
 * isValidDomainName; reject, never sanitize.
 */
export const DOMAIN_NAME_RE = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;

export function isValidDomainName(value: string): boolean {
  return DOMAIN_NAME_RE.test(value);
}

// ─── Machine pause / park lifecycle ───

export type MachinePauseMode = 'orchestration' | 'release';

/** Durable checkpoints used to resume an interrupted park/restore operation. */
export type MachineParkPhase =
  | 'intent-persisted'
  | 'orchestration-pausing'
  | 'orchestration-paused'
  | 'runner-stopping'
  | 'runner-stopped'
  | 'resources-stopping'
  | 'parked'
  | 'resources-restoring'
  | 'runner-reloading'
  | 'orchestration-resuming'
  | 'restored'
  | 'cancelling'
  | 'partial'
  | 'failed'
  | 'cancelled';

export type MachineParkResourcePhase =
  | 'observed-running'
  | 'stopping'
  | 'stopped'
  /** Left running on purpose because the catalog says releasing never stops it, and verified still running at settle. */
  | 'retained'
  | 'restoring'
  | 'restored'
  | 'failed';

export type MachineParkCapabilityLeaseState =
  | 'held'
  | 'releasing'
  | 'released'
  | 'reacquiring'
  | 'reacquired'
  | 'failed';

export interface MachineParkCapabilityLease {
  leaseId: string;
  /** Lease created when restore reacquires this capability; differs from the released lease id. */
  restoredLeaseId?: string;
  capabilityId: string;
  state: MachineParkCapabilityLeaseState;
  parameters: Record<string, unknown>;
  proofRequirement: RuntimeCapabilityProofRequirement;
  ownerFamilyId?: string;
  /** Optional provider-resource association; leases remain first-class manifest entries. */
  resourceId?: string;
  /**
   * ADR-075 Phase 2: true when this lease was released with `keepWarm: true`
   * because eligible same-project work is queued on the same machine under normal pressure.
   */
  warmAffinityRetained?: boolean;
  error?: string;
}

/** Parking's factual disposition for one manifest resource. */
export type MachineParkResourceReleaseEffect = 'stop' | 'retain';

/** One resource that was observed running when release-pause intent was captured. */
export interface MachineParkResource {
  resourceId: string;
  label: string;
  type: ResourceType;
  observedStatus: 'running';
  phase: MachineParkResourcePhase;
  /**
   * What parking does to this resource, resolved from the project catalog's
   * affected-resource metadata. `stop` shuts it down and restore boots it back;
   * `retain` leaves it running and restore only verifies it never stopped.
   * Absent on records journalled before the metadata existed; read it as `stop`.
   */
  releaseEffect?: MachineParkResourceReleaseEffect;
  /**
   * ADR-075 Phase 2: true when `releaseEffect: 'retain'` was promoted due to
   * same-project queued work on the same machine under normal pressure.
   */
  warmAffinityRetained?: boolean;
  capabilityLeaseIds: string[];
  stoppedAt?: string;
  restoredAt?: string;
  error?: string;
}

/** What restore did to one resource, emitted by the code path that did it. */
export type MachineParkRestoreAction = 'verified' | 'booted' | 'stopped' | 'skipped';

/**
 * One lifecycle effect a restore performed, recorded as fact rather than
 * inferred from the absence of an error. A successful boot leaves no error
 * behind, so "no boot error" can never prove no boot happened; this can.
 */
export interface MachineParkRestoreEffect {
  resourceId: string;
  action: MachineParkRestoreAction;
  /** Gateway clock, when the effect was performed or observed. */
  at: string;
  /** False when the action failed, or when it happened and should not have. */
  ok: boolean;
  reason?: string;
}

export interface MachineParkResourceManifest {
  capturedAt: string;
  resources: MachineParkResource[];
  capabilityLeases: MachineParkCapabilityLease[];
}

/** Exact persisted runner identity required to restore a released worker. */
export interface MachinePauseTerminalRecoveryHandle {
  version: 1;
  runnerId: string;
  contextId: string;
  sessionId: string;
  sessionPath: string;
  target: AgentContextTarget & { paneId: string };
  model: string | null;
  effort?: string | null;
  safetyTier?: SafetyTier;
  runtimeDir?: string;
  taskDir?: string;
  capturedAt: string;
}

/** Native workers retain host and task-lease identity without a terminal target. */
export interface MachinePauseNativeRecoveryHandle {
  version: 2;
  transport: 'native';
  runnerId: string;
  contextId: string;
  /** Saved runner conversation, distinct from the host's session id. */
  sessionId: string;
  nativeSessionId: string;
  /** Original host state; never migrated implicitly for legacy workers. */
  stateDirectory?: string;
  relocation?: { fromSlotId: string; fromCwd: string };
  taskBundle?: { relativeDirectory: string; digest: string };
  executionNodeId: string;
  ownerPrincipalId: string;
  leaseId: string;
  generation: string;
  launchDigest: string;
  profile?: import('../rpc/native-profile.js').NativeProfileReference;
  slotId: string;
  cwd: string;
  model: string;
  capturedAt: string;
}

export type MachinePauseRecoveryHandle =
  | MachinePauseTerminalRecoveryHandle
  | MachinePauseNativeRecoveryHandle;

export interface MachineParkError {
  phase: MachineParkPhase;
  action: string;
  code: string;
  message: string;
  occurredAt: string;
  retryable: boolean;
  resourceId?: string;
}

export type MachineParkResidualState = 'running' | 'stopped' | 'unknown';

export interface MachineParkResiduals {
  runner: MachineParkResidualState;
  resources: Array<{
    resourceId: string;
    state: MachineParkResidualState;
    detail?: string;
  }>;
}

export interface MachineParkCurrentStep {
  index: number;
  name: string;
  status: RunStepStatus;
}

/**
 * What a release-mode park does with the run's slot.
 *
 * `retained` keeps the slot bound to the parked run (machine-wide pause of a
 * monitoring or CI-watching run). `freed` releases slot ownership so dispatch
 * can select it while the run stays parked at its operator wait — the park
 * record, not the slot row, is then the authority for the run's slot binding.
 * Absent on records written before slot freeing existed; treat as `retained`.
 */
export type MachineParkSlotDisposition = 'retained' | 'freed';

/**
 * Machine-pause eligibility codes that clients and the Gateway share. Every
 * other code stays private to the Gateway verdict; these are the gate-park
 * contract added by the free-slot-at-an-operator-wait decision.
 */
export const MachineParkEligibilityCodes = {
  /** A gate-held publication run may be released and its slot freed. */
  eligibleGateRelease: 'ELIGIBLE_GATE_RELEASE_PAUSE',
  /** The run's runner declares no graceful stop plus persisted session reload. */
  runnerReloadUnsupported: 'RUNNER_RELOAD_UNSUPPORTED',
  /** A gate-held run can only be parked in release mode; orchestration-only would strand its gate. */
  gateParkRequiresRelease: 'GATE_PARK_REQUIRES_RELEASE',
  /**
   * The record freed its slot, so the operation asked for cannot act on the
   * run until a restore has put it back. Not a refusal of restore itself:
   * `machine.pause.restore` and gate resolution both drive that restore.
   */
  freedSlotRestoreRequired: 'FREED_SLOT_RESTORE_REQUIRED',
  /**
   * Restore refused: the original slot is no longer free AND no other slot on
   * the machine could take the run instead. The record stays parked and its
   * decision stays pending, so the run can be restored later or cancelled.
   *
   * Kept as the refusal for the case where re-homing was not even attempted —
   * the runner cannot carry its session across working directories, or the
   * record has no preserved workspace to re-home. When a re-home WAS attempted
   * and every candidate failed a proof, `RESTORE_NO_REHOME_TARGET` says so.
   */
  restoreSlotTaken: 'RESTORE_SLOT_TAKEN',
  /**
   * The original slot was taken, so the restore will put the run into a
   * DIFFERENT free slot on the same machine. An eligible verdict, not a
   * refusal: the Gateway picked the target through the same dispatch scoring
   * that picks a slot for a new run, and the preview names it so the operator
   * sees where the run is going before answering the gate.
   */
  restoreRehomed: 'ELIGIBLE_FREED_SLOT_REHOME',
  /**
   * Re-home refused: the run's runner scopes its persisted session by working
   * directory, so the session recorded under the original slot's workspace
   * could not be resumed from another slot's. Fails closed — a reload that
   * silently started a FRESH conversation would lose the run's whole context
   * while reporting a successful restore.
   */
  restoreRehomeSessionNotPortable: 'RESTORE_REHOME_SESSION_NOT_PORTABLE',
  /**
   * Re-home refused: the original slot is taken and no other slot on the
   * machine passed every read-only eligibility proof. Distinct from
   * `RESTORE_SLOT_TAKEN`: a re-home WAS attempted, so the operator knows the
   * machine has no home for this run rather than that the feature declined to
   * look.
   */
  restoreNoRehomeTarget: 'RESTORE_NO_REHOME_TARGET',
  /**
   * Restore refused: the preserved branch cannot be checked back out — the
   * successor left uncommitted work in the tree, or the branch no longer sits
   * at the tip the park detached from.
   */
  restoreWorkspaceUnavailable: 'RESTORE_WORKSPACE_UNAVAILABLE',
  /**
   * Restore refused: the persisted runner session could not be reloaded with a
   * structured acknowledgement, so nothing may claim the worker is back.
   */
  restoreRunnerReloadFailed: 'RESTORE_RUNNER_RELOAD_FAILED',
  /**
   * The restore had to re-present the gate because its engine loop had exited,
   * so the decision the operator answered is no longer the live one.
   */
  restoreGateReplayed: 'RESTORE_GATE_REPLAYED',
  /**
   * Freeing the slot would expose the run's workspace to the next occupant's
   * prepare, and its branch tip could not be preserved first.
   */
  workspaceNotPreservable: 'WORKSPACE_NOT_PRESERVABLE',
  /** A gate park is in flight for this run; its gate cannot be resolved yet. */
  gateParkInFlight: 'GATE_PARK_IN_FLIGHT',
  /**
   * The runner liveness probe exceeded its fixed budget before it could say
   * whether the worker is alive. Distinct from `RUNNER_RELOAD_UNSUPPORTED` and
   * from the gateway's generic recovery-handle refusal: nothing was decided
   * about this runner's capability, so the operator's own retry is the answer.
   * `details.probeBudgetMs` carries the budget that elapsed.
   */
  runnerLivenessProbeTimeout: 'RUNNER_LIVENESS_PROBE_TIMEOUT',
  /**
   * The machine-pause preview digest moved between preview and execute, so the
   * batch the operator reviewed is no longer the batch that would run. A race,
   * not a verdict about the run: previewing again resolves it.
   */
  machinePausePreviewStale: 'MACHINE_PAUSE_PREVIEW_STALE',
} as const;

export type MachineParkEligibilityCode =
  (typeof MachineParkEligibilityCodes)[keyof typeof MachineParkEligibilityCodes];

/**
 * Structured facts behind an eligibility verdict, for the codes that have one.
 *
 * The reason string is prose for an operator; anything a client or a validation
 * harness has to BRANCH on belongs here instead, so nobody has to parse the
 * sentence back apart to recover a number the gateway already knew.
 */
export interface MachinePauseEligibilityDetails {
  /** Budget the runner liveness probe exhausted (`RUNNER_LIVENESS_PROBE_TIMEOUT`). */
  probeBudgetMs?: number;
}

/**
 * The git identity a freeing park took out of the slot's working tree.
 *
 * A linked worktree keeps the parked run's branch checked out, and the next
 * occupant's prepare resets the checked-out branch to its base ref — which
 * would move the parked branch and discard its commits. The park detaches HEAD
 * first and records what it detached from, so the branch ref survives at
 * `headSha` and restore can check it out again.
 */
export interface MachineParkWorkspace {
  branch: string;
  headSha: string;
  /**
   * When the detach actually landed, not when it was planned. Absent means the
   * branch is still checked out in the slot, so the park had no workspace
   * effect yet. Same fact-versus-intent split as `slotFreedAt`.
   */
  detachedAt?: string;
  /**
   * Non-destructive WIP snapshot ref (`refs/farmslot/parked-wip/<runId>`) created
   * when a `free-slot` park captured uncommitted working-tree changes (ADR-075).
   */
  wipRef?: string;
  /** Commit SHA of the WIP snapshot commit created from a temporary index. */
  wipSha?: string;
  /** Base commit SHA (`HEAD`) the WIP snapshot was captured on top of; verified on restore. */
  baseSha?: string;
}

/**
 * A restore that put the run back into a DIFFERENT slot than the park freed.
 *
 * Written write-ahead, before the slot claim, for the same reason every other
 * park transition is: the re-home is two writes — the record's slot binding and
 * the slot row's owner — and a crash between them must leave the repair path a
 * marker saying which slot this record is now homed to. `repairRestoreSlotIntent`
 * reads `toSlotId`, never the journalled snapshot's `slotId`.
 *
 * `fromSlotId` is the slot the park freed, and it stays meaningful after the
 * re-home: the preserved workspace's detached HEAD is still sitting THERE, so
 * dispatch's detached-HEAD exemption keys on it rather than on the record's
 * current slot.
 */
export interface MachineParkRehome {
  /** The slot the park freed, whose successor made a same-slot restore impossible. */
  fromSlotId: string;
  /** The slot the restore re-bound the run into instead. */
  toSlotId: string;
  at: string;
  /** Why the original could not take the run back — the availability refusal, verbatim. */
  reason: string;
}

/**
 * The stages a freed-slot restore owes, in the order it owes them.
 *
 * Tracked as its own sequence rather than inferred from what the record happens
 * to look like. Occupancy, the detached branch, the lease states, and the
 * runner proof each record ONE stage's outcome, so reading them as a whole is a
 * guess: a restore that re-bound the slot and then died before re-creating the
 * pane looks, to an occupancy reader, exactly like a restore that never had to
 * touch the slot at all — and the retry then takes the ordinary path and fails
 * on a recovery handle nothing re-hosted.
 */
export const MACHINE_PARK_RESTORE_STAGES = [
  /** The slot row is bound to the run again. */
  'rebind',
  /** The preserved branch is back in the working tree at its recorded tip. */
  'reattach',
  /** Manifest capabilities and resources are held and running again. */
  'reacquire',
  /** The worker is back on its persisted session, and both attach targets say where. */
  'reload',
] as const;

export type MachineParkRestoreStage = (typeof MACHINE_PARK_RESTORE_STAGES)[number];

/**
 * How far the current restore attempt got, written around each stage.
 *
 * `attempting` is written BEFORE the stage runs and `completed` only after it
 * lands, so a crash anywhere inside a stage is visible as an unfinished stage
 * rather than as an absence. The write-ahead journal is kept until every stage
 * is in `completed`.
 */
export interface MachineParkRestoreProgress {
  /** The restore operation these stages belong to; a newer one starts over. */
  operationId: string;
  /** The stage currently being attempted, if any. Cleared when it completes. */
  attempting?: MachineParkRestoreStage;
  /** Stages proven complete, in the order they landed. */
  completed: MachineParkRestoreStage[];
  updatedAt: string;
}

/** Whether every stage a freed-slot restore owes has landed. */
export function machineParkRestoreComplete(
  progress: MachineParkRestoreProgress | undefined,
): boolean {
  if (!progress || progress.attempting) return false;
  return MACHINE_PARK_RESTORE_STAGES.every((stage) => progress.completed.includes(stage));
}

/**
 * Why the last restore attempt refused, kept on the record so a reconnecting
 * client sees the reason without replaying the RPC that produced it.
 *
 * A refusal is not a failure of the park: the record stays `parked`, its
 * decision stays pending, and the run can be restored again later or
 * cancelled. Cleared the moment a restore gets past the refusal.
 */
export interface MachineParkRestoreRefusal {
  /** A `MachineParkEligibilityCode`; carried as a string like every verdict code. */
  code: string;
  reason: string;
  at: string;
}

/** Actionable CI or PR review wakeup delta detected while a run is parked with 0 slots (ADR-075 Phase 2). */
export type DetachedWatchDeltaKind = 'ci-failed' | 'review-feedback';

export interface DetachedWatchDelta {
  kind: DetachedWatchDeltaKind;
  summary: string;
  detectedAt: string;
  details?: string;
}

/** Reload strategy used to restore a parked worker (ADR-075 Phase 2). */
export type MachineParkReloadTier = 'warm-session' | 'cold-continuation';

/** Write-ahead per-run record; persisted on Run before any release side effect. */
export interface MachineParkRecord {
  version: 1;
  operationId: string;
  previewId: string;
  runId: string;
  generation: number;
  restoredGeneration?: number;
  machine: string;
  slotId: string;
  mode: MachinePauseMode;
  phase: MachineParkPhase;
  prePauseStatus: RunStatus;
  prePauseCurrentStep: MachineParkCurrentStep | null;
  resourceManifest: MachineParkResourceManifest;
  recoveryHandle: MachinePauseRecoveryHandle | null;
  /** Slot intent decided at preview; absent means `retained`. */
  slotDisposition?: MachineParkSlotDisposition;
  /**
   * The workspace a freeing park detached, so the next occupant's prepare
   * cannot reset the parked run's branch. Written before slot ownership is
   * released; `restore` checks the branch back out at this exact tip.
   */
  preservedWorkspace?: MachineParkWorkspace;
  /**
   * When slot ownership was actually released, not merely intended. Set only
   * after the park stopped the runner and every manifest resource, so a partial
   * park never advertises a freed slot.
   *
   * Kept for the whole restore and cleared only when every restore stage has
   * landed, so it stays the marker of "this record owes a freed-slot restore".
   * OCCUPANCY is `slotReboundAt`, which lands earlier: the two are deliberately
   * separate, because a restore that re-bound the slot and then failed still
   * owes the rest of its stages.
   */
  slotFreedAt?: string;
  /**
   * When a restore re-bound the freed slot to this run, not merely intended
   * to. Written in the same write-ahead window that clears `slotFreedAt`, so a
   * crash between the slot claim and the record write is repairable. Survives
   * the restore as the note that this record's slot came back.
   */
  slotReboundAt?: string;
  /**
   * Set when a restore re-bound a DIFFERENT slot than the park freed, because
   * the original had been taken. `slotId` above already names the new slot —
   * this is the note that says it moved, and from where.
   */
  rehome?: MachineParkRehome;
  /**
   * How far the current restore attempt got. Absent until a freed-slot restore
   * starts, and the authority for what a retry still owes — never inferred from
   * whether the run currently occupies its slot.
   */
  restoreProgress?: MachineParkRestoreProgress;
  /**
   * Why the last restore attempt refused, when it refused without changing
   * anything. Absent once a restore gets past the refusal.
   */
  restoreRefusal?: MachineParkRestoreRefusal;
  /**
   * ADR-075: true when a restore encountered busy/pressure-held slots and was
   * automatically queued onto the dispatch queue's `restore` priority lane.
   */
  restorePending?: boolean;
  /** Dispatch queue item id tracking the deferred restore while `restorePending` is true. */
  restoreQueueItemId?: string;
  /** Trigger that requested the deferred restore. */
  restoreTrigger?: import('./dispatch.js').QueueRestoreTrigger;
  /**
   * ADR-075 Phase 2: true when a `ci-watching` run parked in `free-slot` mode
   * and handed CI/PR observation to the gateway's lightweight detached watcher
   * (0 physical slots held while waiting).
   */
  detachedCiWatch?: boolean;
  /** Repository (`owner/repo`) tracked by detached CI watch, when resolved. */
  detachedCiRepo?: string;
  /** PR number tracked by detached CI watch, when resolved. */
  detachedCiPrNumber?: number;
  /** PR URL tracked by detached CI watch, when available. */
  detachedCiPrUrl?: string;
  /** Latest actionable CI failure or review feedback detected while parked. */
  detachedWatchDelta?: DetachedWatchDelta;
  /** Tier used by the restore reload (`'warm-session'` vs `'cold-continuation'`). */
  reloadTier?: MachineParkReloadTier;
  /** Restore intent classification persisted before any selected batch member mutates. */
  restoreDisposition?: 'zero-effect' | 'effectful';
  /**
   * What the last restore attempt actually did to each manifest resource, in
   * the order it did it. Reset at the start of each attempt. Absent on records
   * written before restore recorded its effects.
   */
  restoreEffects?: MachineParkRestoreEffect[];
  /** Exact runner-native acknowledgement captured before orchestration resumes. */
  recoveryProof?: {
    sessionId: string;
    live: true;
    acknowledgement: {
      /**
       * How the worker was proven back.
       *
       * `structured` — the restore relaunched the session and the runner
       * acknowledged the continuation prompt: a turn was delivered and started.
       *
       * `adopted` — the worker was ALREADY running this run's persisted session
       * when the restore reached it, so nothing was relaunched and no turn was
       * delivered. The evidence is the structured live-binding check, not a
       * prompt acknowledgement, and the two must be distinguishable: a consumer
       * with only `source` to go on cannot tell a delivered turn from an
       * inherited one.
       */
      kind: 'structured' | 'adopted';
      source: string;
      reason: string;
      /** Present only for `structured`; an adopted worker started no turn. */
      turnToken?: string;
    };
    acceptedAt: string;
  };
  errors: MachineParkError[];
  residuals: MachineParkResiduals;
  createdAt: string;
  updatedAt: string;
  parkedAt?: string;
  restoredAt?: string;
  cancelledAt?: string;
}

export interface Run {
  /** Opaque revision of accounting inputs on a run detail response. */
  costAccountingRevision?: string;
  /** New PR-completion consumers; retained runs keep their frozen contracts. */
  acceptanceContractVersion?: 1;
  acceptanceExecutionContract?: AcceptanceExecutionContract;
  /** ADR-062: immutable original criteria plus validated source-linked appends. */
  acceptanceRegistration?: AcceptanceRegistration;
  /** Gateway-stamped at creation. Absence identifies retained pre-cutover runs; never backfilled. */
  recordedEvidenceContractVersion?: number;
  /** Append-only gateway-authorised human exceptions; engine evidence stays immutable. */
  claimOverrideReceipts?: import('../recipe/claim-overrides.js').ClaimUntestableOverrideReceipt[];
  visualJudgmentReceipts?: import('../recipe/claim-reviews.js').RecipeVisualJudgmentReceipt[];
  /** Append-only gateway-authorised before-only attempt attestations (ADR-062 Amendment 21). */
  beforeAttemptAttestations?: import('../recipe/claim-overrides.js').BeforeAttemptAttestation[];
  /** ADR-069 provisional inputs. These never claim an execution receipt. */
  sourcePlan?: import('../sources/contracts.js').RunSourcePlan;
  /** Gateway-owned caller choices for revalidation before source-dependent effects. */
  dispatchRequest?: import('../rpc/run.js').RunCreateParams;
  /** Immutable ADR-069 inputs. Absence on historical runs retains unknown legacy provenance. */
  sourceProvenance?: import('../sources/contracts.js').RunSourceProvenance;
  /** Gateway-owned, opaque reviewer admission receipts. Replay must retain these. */
  reviewRoundAdmissions?: string[];
  /** Gateway-owned update-branch run ID by admission receipt; absent receipts retain PR scope. */
  reviewRoundOwners?: Record<string, string>;
  /** Gateway-owned pending, verdict and no-verdict dispositions; copied with admissions. */
  reviewRoundSettlements?: Record<string, ReviewRoundSettlement>;
  /** Gateway-authorized scoped grants; copied with admissions when a PR scope is shared. */
  reviewBudgetExtensions?: ReviewBudgetExtension[];
  /** Run cleanup preserved resources whose ownership could not be proven. */
  slotTeardownSkipped?: string;
  /** The latest result decision a person made on this run (ADR-065 Amendment 7). */
  resultDecisionReceipt?: ResultDecisionReceipt;
  /** Gateway-owned automatic QA opt-in and durable follow-up status. */
  qaAfterReview?: import('./qa.js').QaAfterReview;
  /** Effective direct-dispatch policy retained from admission or its queued request. */
  workflowExecution?: import('./pr-monitoring.js').PRExecutionProfile;
  id: string;
  /** Authenticated creator, retained for background actions that touch another run's resources. */
  createdByPrincipalId?: string;
  /** Identity generation of the authenticated creator; omission means zero. */
  createdByPrincipalGeneration?: number;
  /**
   * Admin person who delegated this static review to its native owner. Audit
   * only: it authorizes no later action. Gateway-derived, never accepted from a request.
   */
  requestedByPrincipalId?: string;
  /** Requester identity generation; omission means zero. */
  requestedByPrincipalGeneration?: number;
  /** Omission preserves the existing tmux execution path. */
  transport?: WorkerTransport;
  /** Trusted gateway stamp. Native background execution uses this persisted owner. */
  nativeOwnerPrincipalId?: string;
  nativeProfile?: import('../rpc/native-profile.js').NativeProfileReference;
  prWork?: import('./pr-monitoring.js').PRWorkReference;
  prPublications?: import('./pr-monitoring.js').PRPublicationRecord[];
  familyId: string;
  parentRunId?: string | null;
  familyRootTicketOrPr?: string;
  /** Run policy bucket: production, validation, or comparison. Not a flow type and not an eval identity. */
  lane: RunLane;
  /** Required only for comparison-lane sibling attempts; never a mode. */
  variant?: string | null;
  /** Selected project-owned worker template version for this run. */
  taskTemplate?: TaskTemplateSelection;
  /** Exact shared-catalog template id requested for this run. */
  executionTemplateId?: string;
  /** Portable snapshot selected and revalidated by the gateway. */
  executionTemplate?: import('./execution-templates.js').ExecutionTemplateReference;
  /** Validated per-run local Skills source override (comparison / eval isolation). */
  skillsSourceOverride?: import('./execution-templates.js').RunSkillsSourceOverride;
  /** Optional accepted-attempt debrief receipt. Its artifact is stored beside the sealed bundle. */
  taskDebrief?: import('./task-debrief.js').ManagedTaskDebrief;
  priorTaskDebriefBundles?: Record<string, RunArtifactBundleRef>;
  /** Superseded accepted debriefs projected by the gateway run view. */
  priorTaskDebriefs?: import('./task-debrief.js').StaleTaskDebrief[];
  /** Frozen workflow migration provenance and farm-selected QA skill inputs. */
  reviewQaContract?: import('./qa.js').ReviewQaContract;
  qa?: import('./qa.js').QaProfileSelection;
  /** Provider commits frozen before task generation for PR-bound QA. */
  qaSource?: { baseSha: string; headSha: string };
  /** Worker pipeline/template carrier. Eval candidates may use dev as a carrier while taskProfile stores rubric semantics. */
  flowType: FlowType;
  /** Operator/autonomy behavior preset. mode='validation' implies lane='validation' and is not used for comparison siblings. */
  mode?: 'interactive' | 'autonomous' | 'validation';
  /** Dev-only interactive policy. Keeps flowType='dev' while allowing flexible human-steered runs. */
  devInteractiveProfile?: DevInteractiveProfile;
  status: RunStatus;
  project: string;
  ticketOrPr: string;
  app?: string;
  /** Operator note frozen at create and appended to the generated TASK.md. */
  taskNote?: string;
  /**
   * Named domain overlay carried by this run. Free-form and project-defined —
   * threaded into prepare/fixture sync as the `DOMAIN` compose variable and
   * the `{{domain}}` template placeholder.
   */
  domain?: string;
  /** Named prepare profile requested for this run (ADR-037). */
  prepareProfile?: string;
  /**
   * Dispatch-time resource posture preset (ADR-054). Presets the gate choice for
   * every durable operator wait of this run; an explicit gate choice still wins.
   */
  waitPolicy?: ResourcePostureWaitPolicy;
  /**
   * Branch-update strategy for `update-branch` runs (rebase | merge |
   * project-default). Ignored for other flows. Rendered into the worker task
   * as the `BRANCH_UPDATE_STRATEGY` template var (see tasks/writer.ts); the
   * worker applies it. `project-default` defers to project policy at runtime.
   * (Distinct from the prepare-time ADR-042 `merge_main_strategy`.)
   */
  branchUpdateStrategy?: BranchUpdateStrategy;
  effort?: string;
  /** Explicit built-in harness profile id requested at creation (absent for default receipts). */
  requestedHarnessProfile?: string;
  /** Deterministic harness capability snapshot stamped when the run's runner is resolved. */
  harnessProfile?: HarnessProfile;
  /** Worker scripted-runner config when metrics.runner='scripted'. */
  scripted?: ScriptedRunnerConfig;
  slotId: string | null;
  /** Caller pin, independent of the engine's current placement. Absent on older runs. */
  requestedSlotId?: string | null;
  /** A cancelled replay hold was released on demand for another run, preserving its record. */
  slotReclaimed?: { slotId: string; byRunId: string; at: string };
  /**
   * Canonical retained-work receipts recorded before checkout mutation. Prior work is not a replay checkpoint.
   * Immutable slot/run/snapshot refs keep the commits and saved index/worktree state reachable.
   */
  parkedCommits?: ParkedRunCommits[];
  /**
   * The checkout an artifact-only run left on its slot when COMPLETE released the slot's
   * ownership. A later ownerless return to idle parks only this exact head.
   */
  releasedCheckout?: { slotId: string; branch: string; headSha: string; at: string };
  /** The run's latest slot release that freed the slot, timed from its start to its settlement. */
  slotRelease?: {
    slotId: string;
    startedAt: string;
    durationMs: number;
    /** A finished-run release's wall time per phase; phases need not add up to `durationMs`. */
    phasesMs?: Record<string, number>;
    /** Run-bundle lock time the release itself took, when it measured its own. */
    bundleLock?: import('../recipes/step-io.js').CompleteStepTiming['bundleLock'];
    /** Processes the release started, by kind. */
    exec?: import('../recipes/step-io.js').CompleteStepTiming['exec'];
  };
  /** Explicit workspace placement, mutually exclusive with a slot binding. */
  reviewWorkspaceTarget?: import('./review-workspace.js').ReviewWorkspaceTarget;
  /** Trusted runtime-owned checkout and output locations. Requires slotId=null. */
  reviewWorkspace?: import('./review-workspace.js').ReviewWorkspaceBinding;
  reviewWorkspaceSubject?: import('./review-workspace.js').ReviewWorkspaceSubject;
  /** Retained cleanup failure; capacity stays reserved until owned process closure is confirmed. */
  reviewWorkspaceCleanupError?: string;
  reviewPublication?: {
    direct?: import('./review-publication.js').DirectReviewPublication;
    /** Explicit gate choice, separate from the immutable dispatch policy. */
    gate?: {
      decisionId: string;
      publication: import('./review-publication.js').DirectReviewPublication;
    };
    receipt?: import('./review-publication.js').ReviewPublicationReceipt;
    error?: string;
    checkedAt: string;
  };
  branch: string | null;
  /** Completion pipeline side effects. Separate requested review publication uses prWork.publication. */
  completionPolicy?: RunCompletionPolicy;
  /** `none` turns this artifact-only run's pipeline review off (`pipelineReviewOffReason`). */
  pipelineReview?: RunPipelineReviewPolicy;
  /** Local retained output; viewing or acknowledging it never changes the verdict. */
  output?: RunOutput;
  /** Most recent explicit retained capture. Historical decisions keep their own refs. */
  artifactBundle?: RunArtifactBundleRef;
  /** Principal-stamped one-dispatch pressure override requested for this run.
   * Bound to one machine + pressure generation; dispatch execution recomputes
   * the admission decision and rejects the override when the generation moved. */
  pressureOverride?: import('./pressure-admission.js').PressureOverrideAudit;
  /** Preview identity of the admitted pressure decision this run was created
   * against (client-rendered preview, or FIND_SLOT's selected decision for
   * automatic runs). Execution rejects with PRESSURE_PREVIEW_STALE when it no
   * longer matches freshly recomputed evidence. */
  pressureAdmissionRef?: import('./pressure-admission.js').PressureAdmissionReference;
  /** Requested/resolved base ref for artifact-only comparison replay runs. */
  startRef?: RunStartRefProvenance | null;
  /**
   * The build on the slot for `startRef`: installed and verified by a pinned prepare
   * (`enforced: true`), or observed on an excluded eval trial (`enforced: false`).
   * Cleared when a prepare starts.
   */
  prepareArtifact?: RunPrepareArtifact | null;
  /** Stack position when this run builds on another run's published PR. */
  stack?: RunStack;
  /** Gateway-captured template provenance for the rendered worker task. */
  templateProvenance?: TemplateProvenance | null;
  taskFile: string | null;
  activeTaskFile?: string; // currently active task md (TASK.md, REVIEW.md, REVIEW-FIX.md)
  agentContexts?: AgentContext[];
  /** All known pipeline conversations, retained across context replacement and replay. */
  sessionUsage?: RunnerSessionUsage[];
  prNumber?: number;
  /**
   * Merge outcome for `prNumber`, recorded by ci-watch when it observes the PR
   * reach a terminal state. Work-graph `merged` edges gate on this: without a
   * persisted observation, a downstream node can never learn that its upstream
   * shipped, because the observation itself lives only inside the CI monitor.
   */
  prState?: 'OPEN' | 'CLOSED' | 'MERGED';
  /** ISO timestamp GitHub reports for the merge; absent unless prState is MERGED. */
  mergedAt?: string | null;
  steps: RunStep[];
  decisions: RunDecision[];
  /** Number of retired rows in the append-only journal beside this run record. */
  decisionHistoryCount?: number;
  reviewResult?: RunReviewResult;
  metrics: RunMetrics;
  createdAt: string;
  /** When the dispatch-queue item that created this run was queued; absent for direct runs. */
  queuedAt?: string;
  /** Timestamp when the supervised run lifecycle started. */
  startedAt?: string;
  updatedAt: string;
  /** When `status` last changed, stamped by the gateway store; absent on older runs. */
  statusChangedAt?: string;
  /** Present on archived run records so archive-aware readers can suppress them from active timelines. */
  archivedAt?: string;
  ticketData?: RunTicketData;
  /** Person-requested scope refreshes, retained across package failures and retries. */
  ticketRefreshes?: RunTicketRefresh[];
  grade?: RunGrade;
  humanGrade?: HumanGrade;
  links?: RunLink[];
  /** Operator-added Jira keys only; covered source keys are derived without rewriting ticketData. */
  linkedTicketRefs?: string[];
  /** Operator-curated labels for demo/review collections. Normalized with normalizeRunTags. */
  tags?: string[];
  summary?: string; // LLM-generated 1-line description
  reviewTier?: string; // forced tier for review-pr: '' (auto — LLM picks strategy) | 'light' (→ smoke) | 'standard' (→ smoke|targeted) | 'full' (→ targeted|full-qa)
  /** Code breadth for review-pr. Independent from runtime validation depth. */
  /** Explicitly finish static review without waiting for operator questions/publication. */
  reviewAutoFinish?: boolean;
  reviewMode?: ReviewMode;
  reviewContext?: ReviewRequestContext;
  /** Static by default; full-live is an explicit operator escalation. */
  reviewValidationDepth?: ReviewValidationDepth;
  /** Frozen provenance for a repeated review of the same canonical PR. */
  repeatReviewContext?: RepeatReviewContext;
  safetyTier?: SafetyTier; // runner execution safety tier (ADR-023). undefined on legacy runs.
  /**
   * Slots the run is allowed to land on, resolved from the UI's global filters
   * (e.g. machines, future filter dimensions) at dispatch time. `null` = unrestricted.
   * Honored by FIND_SLOT, affinity reuse, and chained runs. Strictly narrower than
   * the project-wide pool but wider than `slotId`, which pins a single slot.
   */
  allowedSlots?: string[] | null;
  /** Internal backlog handoff link, persisted so backlog delete/reconcile can find runs. */
  backlogItemId?: string;
  /**
   * Failed runs of this run's multi-PR backlog item that its handoff archived before creating it
   * (ADR-044 Amendment 2), so a failed night stays traceable from the next one.
   */
  archivedPriorRunIds?: string[];
  /**
   * Durable write-ahead marker for an operator-requested backlog/run repair.
   * Startup clears it after the backlog projection is persisted.
   */
  backlogReconcilePending?: boolean;
  /** Work graph node that scheduled this run via backlog/queue. */
  workGraphId?: string;
  workNodeId?: string;
  /** Backlog launch-plan linkage for baseline/comparison candidate sets (ADR-044). */
  launchPlanId?: string;
  launchCandidateId?: string;
  launchGroupId?: string;
  launchSlotPolicy?: import('./backlog.js').BacklogLaunchSlotPolicy['kind'];
  /** Monotonic per-candidate launch attempt, inherited from the queue item; lets run
   * observations tell a legitimate takeover from a stale echo of a superseded run. */
  launchAttempt?: number;
  /** ADR-039 Amendment 10 trace fields, written when the run records them. */
  gradedOutput?: RunGradedOutput;
  /** Worktree head when the run finished; the PR head when it was published; the merge commit. */
  finalHead?: string;
  prHead?: string;
  mergeSha?: string;
  /** The acceptance ledger at completion, when no ready gate recorded one. */
  completionAcceptance?: AcceptanceStatusLedger;
  attemptLog?: RunAttemptLogEntry[];
  completedAt?: string;
  error?: string;
  /**
   * When set, this run was cancelled because the engine forked it into another run
   * (e.g. the collision → comparison-lane redirect at WRITE_TASK). UI surfaces this as
   * an info banner with a link to the successor instead of treating the run as a failure.
   */
  redirectedToRunId?: string | null;
  monitorState?: RunMonitorState;
  /** Monitor-validated dependency; the worker signal remains the authority. */
  waitingForOperator?: RunOperatorWait;
  /** CI-watch inline-fix dedup + counters. Persisted so the circuit breaker survives gateway restart (ADR-027). */
  ciWatchState?: RunCiWatchState;
  /** Run-engine runtime flags + replay generation counter. Persisted so warm-recovery hints
   * and stale-loop guards survive gateway restart (ADR-027). */
  engineState?: RunEngineState;
  /** Provenance-aware live recipe context used by slot-view/dev harness surfaces. */
  liveRecipeContext?: LiveRecipeContext | null;
  recoveryAttempts?: RunReplayStep[];
  recoveryProposal?: RunRecoveryRuntimeProposal;
  autoRecoveryDisabled?: boolean;
  /**
   * Set once when the run's terminal analytics record has been written to the
   * decoupled analytics sink. Guards emit-once idempotency across the updateRun
   * hook and the archive/delete catch-alls (see runs/analytics.ts).
   */
  analyticsEmittedAt?: string;
  /** Present when this run record was imported from a portable bundle (ADR-039). */
  importProvenance?: RunImportProvenance;
  /** Durable machine-scoped pause/release/restore state. */
  park?: MachineParkRecord | null;
  /** ADR-075 Phase 2: true while a parked `ci-watching` run is observed off-slot. */
  detachedCiWatch?: boolean;
  /** ADR-075 Phase 2: actionable CI failure or review feedback detected while parked. */
  detachedWatchDelta?: DetachedWatchDelta;
  /** Gateway-owned effective resource posture and last transition (ADR-054). */
  resourcePosture?: RunResourcePostureState;
  /** Imported reference-only runs must not be re-dispatched or activated on slot. */
  readOnly?: boolean;
  /** Slot HEAD SHA captured at dispatch (after prepare) — base for per-run iteration diff. */
  worktreeHeadAtDispatch?: string | null;
  /**
   * The slot HEAD this run was FIRST dispatched from, written once and never
   * rewritten (ADR-062 Amendment 19).
   *
   * `worktreeHeadAtDispatch` is the current dispatch baseline and a later
   * prepare overwrites it with whatever HEAD is then, so after a re-dispatch it
   * can name a commit that already contains the run's own fix. Recorded
   * evidence needs a base no later work can move: before evidence may match
   * this, while matching a moved dispatch head would let a post-fix capture
   * pass as the baseline. Absent on runs first dispatched before this existed.
   */
  preWorkBaseSha?: string | null;
}

export type { RunImportProvenance } from './run-bundles.js';

export function isLightweightInteractiveDevRun(
  run: Pick<Run, 'flowType' | 'mode' | 'devInteractiveProfile'>,
): boolean {
  return isInteractiveDevRun(run) && run.devInteractiveProfile === DEFAULT_DEV_INTERACTIVE_PROFILE;
}

/** A scripted command run has no worker; with artifact-only completion, its command's result is its proof. */
export function isArtifactOnlyScriptedCommandRun<
  T extends Pick<Run, 'scripted' | 'completionPolicy'> & {
    metrics?: Pick<Run['metrics'], 'runner'>;
  },
>(run: T): run is T & { scripted: Extract<ScriptedRunnerConfig, { mode: 'command' }> } {
  return (
    run.metrics?.runner === 'scripted' &&
    run.scripted?.mode === 'command' &&
    run.completionPolicy === 'artifact-only'
  );
}

export function isInteractiveDevRun(run: Pick<Run, 'flowType' | 'mode'>): boolean {
  return run.flowType === 'dev' && run.mode === 'interactive';
}

/** Persisted run-engine state — see ADR-027. */
/** Capabilities FIND_SLOT requires of a slot: the run.create `requiredCapabilities`
 * plus, after a replay, the device providers of the slot it left (`sourceSlotId`).
 * This is placement intent, not an authored proof plan or authorization to acquire a
 * device. */
export interface RunSlotCapabilityRequirements {
  /** Unset until a replay captures the device providers of the slot it is leaving. */
  sourceSlotId?: string;
  capabilityIds: string[];
}

/**
 * Start of the dispatch that began the current task identity. A dispatch replay that
 * resumes the same task keeps it; a new task or a fresh dispatch replaces it. QA
 * evidence must not predate it.
 */
export interface RunTaskExecution {
  taskFile: string;
  startedAt: string;
}

/** Durable execution and adopted-commit state for the optional `hooks.post_pr_create` hook. */
export interface PostPrCreateHookState {
  /** Durable execution status across crashes and finalize replays. */
  status: 'pending' | 'completed';
  /** Approved package HEAD SHA the hook runs against. */
  approvedHeadSha: string;
  /** PR number opened by this publication flow once assigned. */
  prNumber?: number;
  /** ISO timestamp once `hooks.post_pr_create` finished for this PR creation. */
  completedAt?: string;
  /** Verified changelog-only descendant commit adopted from the hook, if the branch advanced. */
  adoptedHeadSha?: string;
}

export interface RunEngineState {
  slotCapabilityRequirements?: RunSlotCapabilityRequirements;
  /**
   * The one automatic COMPLETE send-back a run gets for stale CI receipts
   * (961d55d3). A completion replay drops resolved decisions; this survives it.
   */
  staleReceiptSendBack?: { decisionId: string; sentAt: string };
  /**
   * The findings the last review verdict left open when any is a blocker or major
   * (961d55d3). A replay clears REVIEW's outputs; a refused review launch reads these
   * so open blockers never reach COMPLETE. The next review verdict replaces them.
   */
  openReviewFindings?: ReviewIssue[];
  /**
   * The engine generation a workspace review's DISPATCH admitted its reviewer
   * round under, so its MONITOR settles that attempt after a monitor-only replay
   * (ADR-063 Amendment 2).
   */
  workspaceReviewDispatchGeneration?: number;
  /**
   * What the last passing review (pipeline review or a publication review)
   * judged on the slot: HEAD, the evidence manifest and the evidence files. When
   * any of them changes, review must run again before publication is
   * approved; the PR description is not part of it. Records taken while the
   * description was still included keep matching until HEAD or evidence changes,
   * except that a description edit on such a record re-runs review once.
   * `rerunFor` is the changed state review already ran again for, so it runs
   * once per change.
   */
  reviewedInputs?: { fingerprint: string; recordedAt: string; rerunFor?: string };
  /** The same fingerprint, taken when the latest review document was written. */
  reviewInputsAtLaunch?: string;
  /** Full inputs at the latest review launch, including description and report, for empty-fix detection. */
  reviewFullInputsAtLaunch?: string;
  /** Monotonic fix handoff number; recovery retains it, a new handoff increments it. */
  reviewFixAttempt?: number;
  /** Full input listing immediately before this fix attempt, used only to detect empty fixes. */
  reviewFixInputsAtLaunch?: { attempt: number; fingerprint: string };
  /** The exact review-mode obligations included in the generated request. */
  /** Persisted before branch mutations. A matching false value proves an early
   * prepare failure never reached branch setup; absent historical state is unknown. */
  prepareBranch?: { slotId: string; branch: string; started: boolean };
  /** Write-task leaves this task pending; the node initializes it on the prepared
   * checkout (ADR-068 Amendment 7). Absent on tasks initialized at write-task. */
  taskInit?: { taskFile: string; status: 'pending' | 'initialized' };
  /** Runtime hints set by dispatch UI (e.g. skipPrepare) or engine (warmRecovery on crash resume).
   * `nudgeReuse` is set when the operator picks "Nudge worker" in the dispatch wizard or the
   * branch-affinity decision card; FIND_SLOT honors it to bind the busy slot, and DISPATCH
   * routes through `nudgeDispatch` (skip PREPARE, send-keys to existing tmux session) instead
   * of `dispatchExecute` (kill + relaunch). `freshReuse` replaces either that busy
   * branch-affinity worker or an unowned warm runner. FIND_SLOT hard-kills it BEFORE PREPARE
   * so git reset / checkout / dependency install don't race a still-writing worker.
   * `warmSessionReuse` is set on CI-watch chained follow-ups (pr-complete / update-branch)
   * when the parent kept its worker warm through finalize; DISPATCH tries handoff into that
   * session and falls back to fresh `dispatchExecute` when the process is dead or not nudgeable. */
  flags?: {
    skipPrepare?: boolean;
    warmRecovery?: boolean;
    nudgeReuse?: boolean;
    freshReuse?: boolean;
    /** Opt-in integrate-main during review-pr prepare (merge commit, soft-fail on conflict). */
    mergeMain?: boolean;
    /**
     * CI-watch chain handoff: attempt to reuse the parent's still-alive worker session
     * instead of killing and relaunching. Distinct from `nudgeReuse` (busy mid-task branch
     * affinity) — warm handoff targets held/ci-watch slots with an idle agent status.
     */
    warmSessionReuse?: boolean;
    /**
     * True only when DISPATCH actually handed off into the warm parent session.
     * False when warmSessionReuse was requested but fell back to fresh dispatch.
     * Soft budget baselines use this — not the request flag alone.
     */
    warmHandoffSucceeded?: boolean;
  };
  /** Start of the current task identity's execution; see {@link RunTaskExecution}. */
  taskExecution?: RunTaskExecution;
  /** Monotonic replay generation counter; startRun bails if the run has been superseded. */
  generation?: number;
  /** Operator `run.forceComplete` on a failed run. Replay must not treat this as ordinary done. */
  operatorForceCompleted?: true;
  /** Multi-surface validation matrix suggested at dispatch (farmslot profile-fit). */
  validationPlan?: ValidationPlanStep[];
  profileFitSuggestion?: ProfileFitSuggestion;
  autoRecoveryDeadLetter?: string;
  intelligenceAuditDegraded?: boolean;
  /** Local-first publication gate metadata. Stored on the run JSON snapshot; no DB migration. */
  publishGate?: {
    /**
     * The prepared package a human-gate replay found the worker's evidence refused against. While
     * it is still `packageId`, the gate and inspection rebuild instead of reusing that package.
     */
    refusedEvidencePackageId?: string;
    maintainedSnapshot?: BranchMaintenanceCheckpoint;
    humanPublicationAdoption?: import('./human-publication.js').HumanPublicationAdoptionReceipt;
    packageId?: string;
    packageHash?: string;
    packageInputHash?: string;
    reviewSubjectHash?: string;
    packageArtifactPath?: string;
    approvedPackageHash?: string;
    approvedAt?: string;
    publicationTarget?: PublicationTarget;
    publicationStatus?: PublicationStatus;
    prNumber?: number | null;
    reviewPolicy?: ReviewPolicy;
    reviewSequence?: ReviewSequence;
    reviewSequenceContext?: ReviewRequestContext;
    /** Creation time for the current pending plan, used to ignore reviews from earlier work orders. */
    reviewSequenceRequestedAt?: string;
    reviews?: ReviewStatus[];
    /** Latest recoverable refusal to launch a publication reviewer. */
    reviewLaunchRejection?: PublicationReviewLaunchRejection;
    supersededPackageIds?: string[];
    feedbackArtifactPath?: string;
    /** Send back to agent repairs, oldest first; the last non-completed one is active. */
    visualRepairs?: VisualRepairRecord[];
    /** Bounded restart watcher state for an in-flight publication reviewer. */
    reviewRecovery?: {
      status: 'watching' | 'recovered' | 'operator-required';
      attempts: number;
      startedAt: string;
      updatedAt: string;
      nextRetryAt?: string;
      lastError?: string;
    };
    /** Consolidated gate narrative snapshot, persisted so historical redisplay needs no recompute. */
    gateSummary?: GateSummary;
    /** Durable execution and adopted-commit state for `hooks.post_pr_create`, enabling safe finalize replay. */
    postPrCreateHook?: PostPrCreateHookState;
  };
  /** Artifact-first experiment trial linkage for artifact-only reference/template regression candidates. */
  evalExperiment?: {
    /** Gateway-owned frozen local candidate; never registered in the project catalog. */
    candidateTemplate?: {
      path: string;
      reference: import('./execution-templates.js').ExecutionTemplateReference;
    };
    /** Trial-level judging opt-out, retained across retries and resumes. */
    review?: false;
    /** Resolved trial judge override, retained across retries and resumes. */
    reviewRunner?: string;
    reviewModel?: string;
    blind?: import('./evals.js').EvalBlindTrial;
    /** Matrix/suite-wide cap group for eval queue accounting across per-case experiments. */
    capGroupId?: string;
    suiteId?: string;
    experimentId: string;
    experimentKey: string;
    experimentManifestPath: string;
    packagePath: string;
    candidateStrategyFingerprint: string;
    trialId: string;
  };
  /** Interactive dev operator workflow metadata and terminal action history. */
  interactiveDev?: {
    profile?: DevInteractiveProfile;
    initialContext?: string;
    checklist?: string[];
    terminalActions?: DevInteractiveActionRecord[];
  };
}

/** CI-watch gates that can auto-dispatch, and so offer "Keep holding" while a PR is held. */
export type CIHoldGate =
  | 'merge_conflict'
  | 'ci_failed'
  | 'review_comments'
  | 'review_comments_early';

/**
 * Per-run CI-watch inline-fix state — persisted on {@link Run} so dedup signatures
 * and attempt counters survive gateway restart (ADR-027).
 */
export interface RunCiWatchState {
  /** Scope refusals stop automatic CI fix retries. */
  fixScopeRefusal?: string;
  /**
   * When a replay that re-ran ci-watch handed the PR back to automation. An
   * operator hold is derived from `Run.decisions` (a `wait` at
   * `inline_fix_blocked` while that gate offered a dispatch); replay keeps those
   * resolved decisions, so a hold resolved before this time no longer applies.
   */
  holdReleasedAt?: string;
  /**
   * Per held gate (`merge_conflict`, `ci_failed`, `review_comments`,
   * `review_comments_early`), the last time a complete GitHub read showed that
   * gate's state clear while the PR was held. A "Keep holding" answered at or
   * before it no longer quiets the gate, so a state that clears and returns asks
   * again, across a gateway restart too.
   */
  holdClearedAt?: Partial<Record<CIHoldGate, string>>;
  branchMaintenanceOperation?: BranchMaintenanceOperation;
  /** Last successfully-dispatched fix fingerprint (bot-comment signature + HEAD sha). */
  dedup?: { signature: string; commitSha: string };
  /** When the current no-progress timeout window started. */
  timeoutWindowStartedAt?: string;
  /** Last observed progress in watched CI status or PR head. */
  lastProgressAt?: string;
  /** Human-readable reason for the last progress reset. */
  lastProgressReason?: string;
  /** Last watched-check status fingerprint used to detect progress. */
  lastCheckFingerprint?: string;
  /** Last observed actionable feedback, retained so restart does not invent progress. */
  lastActionableFingerprint?: string;
  /** Last observed local PR head SHA used to detect new commits. */
  lastHeadSha?: string | null;
  /** Consecutive-failure counter; resets on success. Gates consecutive fallback (MAX_INLINE_CI_FIX_ATTEMPTS). */
  consecutiveAttempts: number;
  /** Lifetime attempt counter; never resets. Gates hard ceiling (MAX_INLINE_CI_FIX_TOTAL). */
  totalAttempts: number;
  /** Count of dedup-filtered skips, surfaced in step outputs. */
  skips: number;
}

export type FamilyDiffProvenanceSource = 'artifact' | 'legacy-step-output' | 'unavailable';

export type FamilyDiffKind = 'contribution' | 'review-input' | 'legacy' | 'iteration';

export interface FamilyDiffProvenance {
  /** Intake inventory is the current PR contribution; correctness scope is pinned separately. */
  reviewInputScope?: 'contribution';
  source: FamilyDiffProvenanceSource;
  available: boolean;
  files: number;
  additions: number;
  deletions: number;
  partialStat?: DiffStat;
  kind: FamilyDiffKind;
  filter?: 'source-code';
  artifactPath?: string;
  baseRef?: string;
  baseSha?: string;
  headRef?: string;
  headSha?: string;
  capturedAt?: string;
  configSource?: 'project' | 'gateway-default';
  configFallbackReason?: string;
  configFallbackError?: string;
  missingReason?: string;
  error?: string;
  repository?: string;
  prNumber?: number;
  reviewMode?: ReviewMode;
}

export function isFamilyDiffProvenance(value: unknown): value is FamilyDiffProvenance {
  if (!value || typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  const isCount = (candidate: unknown) =>
    typeof candidate === 'number' && Number.isFinite(candidate) && candidate >= 0;
  const isOptionalString = (candidate: unknown) =>
    candidate == null || typeof candidate === 'string';
  const partial = rec.partialStat;
  const hasValidPartial =
    partial == null ||
    (typeof partial === 'object' &&
      partial !== null &&
      isCount((partial as Record<string, unknown>).files) &&
      isCount((partial as Record<string, unknown>).additions) &&
      isCount((partial as Record<string, unknown>).deletions));
  if (rec.available === true && rec.missingReason != null) return false;
  if (rec.source === 'unavailable' && rec.available !== false) return false;
  return (
    (rec.source === 'artifact' ||
      rec.source === 'legacy-step-output' ||
      rec.source === 'unavailable') &&
    (rec.kind === 'contribution' ||
      rec.kind === 'review-input' ||
      rec.kind === 'legacy' ||
      rec.kind === 'iteration') &&
    typeof rec.available === 'boolean' &&
    isCount(rec.files) &&
    isCount(rec.additions) &&
    isCount(rec.deletions) &&
    hasValidPartial &&
    isOptionalString(rec.artifactPath) &&
    isOptionalString(rec.baseRef) &&
    isOptionalString(rec.baseSha) &&
    isOptionalString(rec.headRef) &&
    isOptionalString(rec.headSha) &&
    (rec.reviewMode == null || isReviewMode(rec.reviewMode)) &&
    (rec.reviewInputScope == null || rec.reviewInputScope === 'contribution') &&
    isOptionalString(rec.capturedAt) &&
    isOptionalString(rec.configFallbackReason) &&
    isOptionalString(rec.configFallbackError) &&
    isOptionalString(rec.missingReason) &&
    isOptionalString(rec.error) &&
    isOptionalString(rec.repository) &&
    (rec.prNumber == null || isCount(rec.prNumber))
  );
}

export interface FamilyInputCommitMetadata {
  /** Intake inventory is the current PR contribution; correctness scope is pinned separately. */
  reviewInputScope?: 'contribution';
  repository?: string;
  prNumber?: number;
  baseRef?: string;
  baseSha?: string;
  headRef?: string;
  headSha?: string;
  reviewMode?: ReviewMode;
  capturedAt: string;
  source: 'github-pr' | 'local-git' | 'unavailable';
  missingReason?: string;
  error?: string;
}

export interface FamilyReviewSignalSummary {
  total: number;
  real: number;
  fixed: number;
  botAddressed: number;
  humanReviewersRequestingChanges: number;
  humanCommentsAddressed: number;
  unknownSource: number;
}

export interface FamilyArtifactBucketSummary {
  key: string;
  count: number;
  bytes: number;
}

export interface FamilyArtifactFootprint {
  count: number;
  bytes: number;
  byPurpose: FamilyArtifactBucketSummary[];
  bySource: FamilyArtifactBucketSummary[];
  byExtension: FamilyArtifactBucketSummary[];
}

export interface FamilyObservabilityArtifact {
  runId: string;
  familyId: string;
  sourceRunId?: string;
  sourceFamilyId?: string;
  stepName?: string | null;
  path: string;
  purpose: string;
  sha256?: string;
  sizeBytes?: number;
  maxFps?: number;
  timelinePath?: string;
  timelineUnavailableReason?: string;
  source:
    | 'artifact-manifest'
    | 'step-output'
    | 'task-artifact'
    | 'task-input'
    | 'inherited-context'
    | 'recovered-provenance';
}

export interface FamilyChangeLedgerEntry {
  runId: string;
  familyId: string;
  parentRunId?: string | null;
  familyRootTicketOrPr: string;
  lane: RunLane;
  variant?: string | null;
  flowType: FlowType;
  project: string;
  ticketOrPr: string;
  branch: string | null;
  prNumber: number | null;
  createdAt: string;
  completedAt?: string;
  changeKind: 'contribution' | 'review-input' | 'follow-up' | 'legacy' | 'none';
  contributionDiff: FamilyDiffProvenance;
  /** Code delta produced during this run only (dispatch HEAD → complete HEAD). */
  iterationDiff?: FamilyDiffProvenance;
  inputDiff?: FamilyDiffProvenance;
  legacyDiffFallback?: FamilyDiffProvenance;
  inputCommit?: FamilyInputCommitMetadata;
  reviewSignals?: FamilyReviewSignalSummary;
  artifactFootprint: FamilyArtifactFootprint;
  taskInputArtifacts: FamilyObservabilityArtifact[];
  missingData: string[];
}

export interface FamilyChangeLedgerSummary {
  /** Runs with any captured contribution or reviewed-input diff. A run counts once even when both kinds are present. */
  runsWithDiff: number;
  /** Runs with neither contribution diff nor reviewed-input provenance; explicit empty/unavailable review input is counted in review-input buckets instead. */
  runsMissingDiff: number;
  /** Runs with available contribution diff stats, including oversized diffs with partial numstat totals. */
  runsWithContributionDiff: number;
  runsWithReviewInputDiff: number;
  runsWithEmptyReviewInputDiff: number;
  runsWithUnavailableReviewInputDiff: number;
  totalContributionFiles: number;
  totalContributionAdditions: number;
  totalContributionDeletions: number;
  reviewRounds: number;
  bugbotFindingsAddressed: number;
  humanReviewersRequestingChanges: number;
  humanCommentsAddressed: number;
  artifactFootprint: FamilyArtifactFootprint;
}

export interface FamilyChangeLedger {
  summary: FamilyChangeLedgerSummary;
  entries: FamilyChangeLedgerEntry[];
}

export type FlowType = 'fix-bug' | 'review-pr' | 'qa' | 'dev' | 'pr-complete' | 'update-branch';
export type RunLane = 'production' | 'validation' | 'comparison';

/**
 * Explicit branch-update strategy for the `update-branch` follow-up flow.
 * Kept off the flow name (the flow is "update this PR branch against its base";
 * how we do it is policy). Chained update-branch runs default to `rebase`;
 * `project-default` defers to the project's `merge_main_strategy` (ADR-042).
 * The worker resolves rebase-vs-merge against project force-push policy at
 * runtime and uses `--force-with-lease` for rebase pushes.
 */
export type BranchUpdateStrategy = 'rebase' | 'merge' | 'project-default';

/** The flow owns its pipeline; acceptance evidence never adds a reviewer. */
export function pipelineStepsForRun(
  run: Pick<Run, 'flowType' | 'acceptanceContractVersion'> & Partial<Pick<Run, 'engineState'>>,
): PipelineStep[] {
  const steps = FLOW_STEPS[run.flowType];
  if (run.flowType === 'qa' && run.engineState?.evalExperiment?.blind?.proof) {
    const measured = [...steps];
    measured.splice(measured.indexOf(PipelineSteps.MONITOR) + 1, 0, PipelineSteps.REVIEW);
    return measured;
  }
  return steps;
}

export const BRANCH_UPDATE_STRATEGIES: readonly BranchUpdateStrategy[] = [
  'rebase',
  'merge',
  'project-default',
];

export function isBranchUpdateStrategy(value: unknown): value is BranchUpdateStrategy {
  return (
    typeof value === 'string' && (BRANCH_UPDATE_STRATEGIES as readonly string[]).includes(value)
  );
}

/**
 * Map legacy/persisted flow-type strings onto the current public {@link FlowType}
 * union. Applied at every load/migration boundary so pre-rename records (and any
 * legacy `feature` runs) never surface the old name in the UI:
 *   - `merge-main` → `update-branch` (branch-maintenance flow rename)
 *   - `feature`    → `dev`
 * Unknown values pass through unchanged so a genuinely new flow is not silently
 * rewritten.
 */
export function normalizeFlowType(value: string | null | undefined): FlowType {
  switch (value) {
    case 'merge-main':
      return 'update-branch';
    case 'feature':
      return 'dev';
    default:
      return (value ?? 'fix-bug') as FlowType;
  }
}

/**
 * Normalize a persisted CI-watch decision action id so pre-rename records
 * resolve to the current action without ever rendering the old label.
 * `dispatch-merge-main` → `dispatch-update-branch`; all other ids pass through.
 */
export function normalizeCiActionId(actionId: string): string {
  return actionId === 'dispatch-merge-main' ? 'dispatch-update-branch' : actionId;
}

export type DevInteractiveProfile = 'lightweight' | 'reviewed';

export const DEFAULT_DEV_INTERACTIVE_PROFILE: DevInteractiveProfile = 'lightweight';

export type DevInteractiveCompletionAction =
  | 'done-no-pr'
  | 'detect-pr-and-ci-watch'
  | 'link-pr-and-ci-watch'
  | 'link-pr-and-pr-complete'
  | 'run-review'
  | 'blocked'
  | 'failed'
  | 'abort';

export interface DevInteractiveActionRecord {
  action: DevInteractiveCompletionAction;
  source: 'operator';
  timestamp: string;
  reason?: string;
  prRef?: string;
}

/** Pipeline step names — single source of truth. Use these instead of string literals. */
export const PipelineSteps = {
  GRADE: 'grade',
  FIND_SLOT: 'find-slot',
  WRITE_TASK: 'write-task',
  PREPARE: 'prepare',
  DISPATCH: 'dispatch',
  MONITOR: 'monitor',
  REVIEW: 'review',
  COMPLETE: 'complete',
  HUMAN_GATE: 'human-gate',
  FINALIZE: 'finalize',
  CI_WATCH: 'ci-watch',
} as const;

export type PipelineStep = (typeof PipelineSteps)[keyof typeof PipelineSteps];

const S = PipelineSteps;

export const FLOW_STEPS: Record<FlowType, PipelineStep[]> = {
  qa: [S.FIND_SLOT, S.WRITE_TASK, S.PREPARE, S.DISPATCH, S.MONITOR, S.HUMAN_GATE, S.COMPLETE],
  'fix-bug': [
    S.FIND_SLOT,
    S.GRADE,
    S.WRITE_TASK,
    S.PREPARE,
    S.DISPATCH,
    S.MONITOR,
    S.REVIEW,
    S.COMPLETE,
    S.HUMAN_GATE,
    S.FINALIZE,
    S.CI_WATCH,
  ],
  'review-pr': [
    S.FIND_SLOT,
    S.WRITE_TASK,
    S.PREPARE,
    S.DISPATCH,
    S.MONITOR,
    S.HUMAN_GATE,
    S.COMPLETE,
  ],
  dev: [
    S.FIND_SLOT,
    S.WRITE_TASK,
    S.PREPARE,
    S.DISPATCH,
    S.MONITOR,
    S.REVIEW,
    S.COMPLETE,
    S.HUMAN_GATE,
    S.FINALIZE,
    S.CI_WATCH,
  ],
  'pr-complete': [
    S.FIND_SLOT,
    S.WRITE_TASK,
    S.PREPARE,
    S.DISPATCH,
    S.MONITOR,
    S.COMPLETE,
    S.FINALIZE,
    S.CI_WATCH,
  ],
  'update-branch': [
    S.WRITE_TASK,
    S.DISPATCH,
    S.MONITOR,
    S.REVIEW,
    S.COMPLETE,
    S.FINALIZE,
    S.CI_WATCH,
  ],
};

/**
 * Worker report artifact filename(s) per flow type, ordered by preference.
 * The retrospective decision reads the first non-empty match.
 *
 * - `fix-bug` / `dev` workers write `pr-description.md` (PR body + run summary)
 * - `pr-complete` worker writes `comments-report.md` (triage table, replies, fix commit)
 * - `review-pr` worker writes `review.md` (verdict + line comments)
 *
 * Adding a new flow = add an entry. Adding a new artifact = prepend to the list.
 * Falls back to `report.md` for any flow not listed.
 */
export const FLOW_WORKER_REPORT_ARTIFACTS: Record<FlowType, string[]> = {
  qa: ['report.html', 'qa-report.md', 'report.md'],
  'fix-bug': ['pr-description.md', 'report.md'],
  'review-pr': ['review.md', 'report.md'],
  dev: ['pr-description.md', 'report.md'],
  'pr-complete': ['comments-report.md', 'report.md'],
  'update-branch': ['report.md'],
};

/** Default branch fallback. Projects should set `default_branch` in project.json. */
export const DEFAULT_BRANCH = 'main';

/** Default worker task directory (relative to repo root). Projects can override via `task_dir` in project.json. */
export const DEFAULT_TASK_DIR = '.task';

/** Default Claude model used when no slot/task/project/user override is set.
 * Changing this value alters defaults across the dispatch wizard and gateway
 * dispatch path — verify all `DEFAULT_CLAUDE_MODEL` callers when touching it. */
export const DEFAULT_CLAUDE_MODEL = 'opus';

/** Claude CLI `--effort` levels. Review admission and native launch share this list. */
export const CLAUDE_CLI_EFFORTS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max'];

/** Default Codex model used when no slot/task/project/user override is set. */
export const DEFAULT_CODEX_MODEL = 'gpt-6.2-sol';

/** Reasoning efforts exposed by the Codex CLI, including max and ultra. */
export const CODEX_REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
export type CodexReasoningEffort = (typeof CODEX_REASONING_EFFORTS)[number];

/** Model capabilities from the Codex CLI catalog. Unknown models keep the legacy levels. */
export function codexReasoningEfforts(model?: string | null): readonly CodexReasoningEffort[] {
  switch (model) {
    case 'gpt-6.2-astra':
    case 'gpt-6.2-sol':
    case 'gpt-6-astra':
    case 'gpt-6.1-sol':
    case 'gpt-6-sol':
    case 'gpt-5.6-sol':
    case 'gpt-5.6-terra':
      return CODEX_REASONING_EFFORTS;
    case 'gpt-6-luna':
    case 'gpt-5.6-luna':
      return ['low', 'medium', 'high', 'xhigh', 'max'];
    default:
      return ['low', 'medium', 'high', 'xhigh'];
  }
}

/** Resolve a requested level; `auto` leaves the transport's default in control. */
export function resolveCodexReasoningEffort(
  effort?: string | null,
  model?: string | null,
): CodexReasoningEffort | undefined {
  const normalized = effort?.trim().toLowerCase();
  if (normalized === 'auto') return undefined;
  const effective = normalized || DEFAULT_CODEX_EFFORT;
  const supported = codexReasoningEfforts(model).find((candidate) => candidate === effective);
  if (!supported)
    throw new Error(`Invalid Codex reasoning effort: ${effort} for ${model ?? 'default model'}`);
  return supported;
}

/** Default Codex reasoning effort when dispatch/launch omits effort. */
export const DEFAULT_CODEX_EFFORT = 'high';

/** Default Cursor Agent model used when no slot/task/project/user override is set. */
export const DEFAULT_CURSOR_MODEL = 'claude-opus-5-5-high';

/** Default Grok model used when no slot/task/project/user override is set. */
export const DEFAULT_GROK_MODEL = 'grok-4.7';

/** Default Grok reasoning effort when dispatch/launch omits effort. */
export const DEFAULT_GROK_EFFORT = 'xhigh';

/** Default PI coding-agent model (Consensys LiteLLM DeepSeek V4.1 Flash). */
export const DEFAULT_PI_MODEL = 'litellm/deepseek-v4p1-flash';

/** PI `--thinking` levels. Harness-wide, not Grok-specific; models may clamp. */
export const PI_THINKING_LEVELS = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;
export type PiThinkingLevel = (typeof PI_THINKING_LEVELS)[number];

/** Default PI thinking when a dispatch omits effort. */
export const DEFAULT_PI_THINKING = 'high' satisfies PiThinkingLevel;

export function isPiThinkingLevel(value: string): value is PiThinkingLevel {
  return (PI_THINKING_LEVELS as readonly string[]).includes(value);
}

export type DecisionType =
  | 'collision_check'
  | 'plan_confirmation'
  | 'retrospective'
  | 'review_posting'
  | 'blocked_alert'
  | 'review_comments'
  | 'improvement'
  | 'recipe_strategy'
  | `engine_${string}`
  | `monitor_${string}`
  | `ci_${string}`;

/** Lightweight run summary for contextual display (e.g. decision cards). Derived from Run + RunMetrics. */
export interface RunMeta {
  runId: string;
  familyId?: string;
  flowType: FlowType;
  ticketOrPr: string;
  prNumber?: number;
  branch?: string;
  runner?: string;
  model?: string;
  summary?: string;
}

export interface PendingDecision {
  id: string;
  type: DecisionType;
  slotId: string | null;
  title: string;
  description: string;
  context: Record<string, unknown>;
  actions: DecisionAction[];
  createdAt: string;
  runMeta?: RunMeta;
  payload?: RunDecisionPayload;
}

export interface DecisionAction {
  id: string;
  label: string;
  style: 'primary' | 'secondary' | 'danger';
  /** Optional one-line explanation of what this action does and when to pick it. Renders as
   *  hover tooltip + inline subtext under the button so operators don't have to guess. */
  description?: string;
}

// ─── Script Output ───

export interface ScriptOutput {
  requestId: string;
  stream: 'stdout' | 'stderr';
  data: string;
  timestamp: number;
}

export interface ScriptComplete {
  requestId: string;
  exitCode: number;
  duration: number;
  error?: string;
  artifactRoot?: string;
}
