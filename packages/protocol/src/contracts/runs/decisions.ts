import type { ReviewIssue } from '../../recipes/step-io.js';
import type { ProviderFallbackDecisionPayload } from '../privacy-tier.js';
import type {
  EvidenceAttestationApprover,
  EvidencePolicyAttestation,
  GateReviewFinding,
  RunGatePrerequisiteReason,
} from '../run-gate-readiness.js';

import type {
  CommentsTriageSummary,
  FeedbackCandidate,
  FeedbackCandidateSummary,
  LearningsDraftPayload,
} from './feedback.js';
import type { FlowType } from './flows.js';
import type {
  AppBindingMismatchPayload,
  BranchAffinityNudgePayload,
  NoChangeGatePayload,
  OutputReviewPayload,
  ReadyGatePayload,
  ReviewGatePayload,
  SlotPickerPayload,
} from './gate-payloads.js';
import type { GateSummary } from './gate-summary.js';
import type { RepeatReviewContext } from './review-policy.js';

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
  debriefAdmission?: import('../task-debrief.js').TaskDebriefAdmission;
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

export type ResultDecisionActionId = 'send-back' | 'accept-result' | 'close-result';

/** One label per result-decision action, for the gateway, the CLI and both clients. */
export const RESULT_DECISION_ACTION_LABELS: Record<ResultDecisionActionId, string> = {
  'send-back': 'Send back for another fix',
  'accept-result': 'Accept and close without publishing',
  'close-result': 'Close',
};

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
  | ResultDecisionPayload
  | ProviderFallbackDecisionPayload;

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

export interface DecisionAction {
  id: string;
  label: string;
  style: 'primary' | 'secondary' | 'danger';
  /** Optional one-line explanation of what this action does and when to pick it. Renders as
   *  hover tooltip + inline subtext under the button so operators don't have to guess. */
  description?: string;
}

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

export interface RunDecision {
  id: string;
  type: DecisionType;
  title: string;
  description: string;
  actions: DecisionAction[];
  createdAt: string;
  resolvedAt?: string;
  resolvedAction?: RetrospectiveResolvedAction | (string & {});
  /** Authenticated principal that resolved this decision; gateway-derived, never client-supplied. */
  resolvedByPrincipalId?: string;
  /** Identity generation of the resolving principal; omission means zero. */
  resolvedByPrincipalGeneration?: number;
  /** Authoritative human policy waiver, stamped only by the gateway. */
  evidenceAttestation?: EvidencePolicyAttestation;
  /** The gate's reason when an adopted human publication resolved it. */
  publicationAdoption?: {
    receiptId: string;
    match: import('../human-publication.js').PublicationAdoptionMatch;
    reason: string;
  };
  /** Normal publication authority, retained on the resolution rather than the frozen package. */
  publicationApproval?: {
    principalId: string;
    displayName: string;
    subjectKind: import('../../rpc/principal.js').Principal['subject']['type'];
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
  /** Payload or context keys omitted by a summary projection (`decision.list({ view: 'summary' })`). */
  payloadTrimmed?: string[];
}
