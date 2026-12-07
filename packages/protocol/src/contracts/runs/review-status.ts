import type { PipelineVisualReviewerBinding } from '../../recipe/claim-reviews.js';
import type { PipelineRepairApplicability } from '../../recipe/pipeline-visual-judgments.js';
import type { RecipeRepairScope } from '../../recipe/repair.js';
import type { ReviewIssue } from '../../recipes/step-io.js';
import type { WorkerSignalChecklistTiming } from '../../transport/signal.js';

import type {
  ReviewDiffSnapshot,
  ReviewFixDeltaSnapshot,
  ReviewMode,
  ReviewSessionTrace,
  ReviewValidationDepth,
} from './review-policy.js';
import type { RunnerSessionUsage } from './session-usage.js';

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
  settledFindings?: import('../../recipe/claim-reviews.js').ReviewFindingSettlement[];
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
  principalSubject: import('../../rpc/principal.js').PrincipalSubject;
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

export interface EvidenceRefreshOverrideRecord {
  at: string;
  operator: string | null;
  restampedReviewIds: string[];
  oldReviewSubjectHashes: string[];
  newReviewSubjectHash: string;
}
