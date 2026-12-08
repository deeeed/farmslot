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
  proposal?: import('../review-rules.js').ReviewRuleProposal;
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
  domain?: string;
  source: 'vars.knowledge_destination' | 'recipe_library' | 'static_review';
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
