import type { ReviewIssue } from '../../recipes/step-io.js';

import type { DiffStat, EvidenceManifestEntry } from './artifacts.js';

export interface ReviewLineComment {
  path: string;
  line: number;
  body: string;
  severity: string;
}

export interface ReviewDemotedCommentWarning {
  path: string;
  line: number;
  severity: string;
  reason: 'outside-right-diff';
  appendedToBody: boolean;
}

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
  compaction?: import('../../rpc/native-session.js').NativeContextCompactionRecord;
}

/** Recorded generation display values, projected by the gateway from retained review records. */
export interface ReviewChainMetrics {
  durationMs?: number | null;
  costUsd?: number | null;
  costReason?: string;
  /** Cumulative USD cost across the review chain through this generation, when complete. */
  chainTotalCostUsd?: number | null;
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
