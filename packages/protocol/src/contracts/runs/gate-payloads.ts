import type { AcceptanceStatusLedger } from '../acceptance.js';
import type { TemplateProvenance } from '../evals.js';
import type { EvidenceQualityReport, RecipeQualityArtifact } from '../recipes.js';
import type { RunArtifactBundleRef } from '../run-bundles.js';
import type { RunGateReadiness } from '../run-gate-readiness.js';
import type { SlotHealth } from '../slots.js';
import type { DeterministicChecklistCheck } from '../worker-terminal.js';

import type { DiffStat, EvidenceManifestEntry } from './artifacts.js';
import type { GatePolicy, GateSummary } from './gate-summary.js';
import type {
  PublicationStatus,
  PublicationTarget,
  ReviewDemotedCommentWarning,
  ReviewDiffSnapshot,
  ReviewLineageOption,
  ReviewLineComment,
  ReviewPolicy,
  ReviewSessionTrace,
} from './review-policy.js';
import type {
  EvidenceRefreshOverrideRecord,
  PublicationReviewLaunchRejection,
  ReviewRoundBudget,
  ReviewStatus,
} from './review-status.js';
import type { WorkerTerminalDisposition, WorkerTerminalEvidence } from './status.js';
import type { RunTicketData } from './tickets-grading.js';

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
  /** Structured warnings for well-formed inline comments relocated into reviewMd because their line fell outside the RIGHT-side diff. */
  demotedLineComments?: ReviewDemotedCommentWarning[];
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
  viewedFiles?: import('../review-publication.js').ReviewViewedFilesResult;
}

/** Review evidence retained independently of the decision to publish it. */
export type RunReviewResult = Pick<
  ReviewGatePayload,
  | 'recommendation'
  | 'session'
  | 'reviewMd'
  | 'lineComments'
  | 'demotedLineComments'
  | 'reviewSnapshot'
  | 'artifactManifest'
  | 'reviewInputArtifactPaths'
> & {
  /** The review skill's round that produced this result (ADR-058 Amendment 4). */
  reviewTask?: { round: number; mode: 'cold' | 'warm'; changedFiles?: string[] };
};

/** ADR-082: the evidence bundle a package was prepared with; approving the package approves it. */
export interface ReadyGateEvidenceReview {
  /** `sha256:<hex>` of the frozen bundle. */
  bundleId: string;
  mode: import('../evidence-publish.js').EvidencePublishMode;
  /** The recipe run's own result; the bundle holds verdicts only. */
  runPassed: boolean;
  /** Digest of the resolved `evidence.publish` policy, names only: a changed sink needs a new package. */
  policyDigest: string;
}

export interface ReadyGatePrPackage {
  evidenceReview?: ReadyGateEvidenceReview;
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

export interface NoChangeGatePayload {
  kind: 'no-change';
  gateReadiness?: RunGateReadiness;
  disposition: WorkerTerminalDisposition;
  reason?: string;
  evidence?: WorkerTerminalEvidence;
  workerReport?: string;
  artifactManifest?: EvidenceManifestEntry[];
}

/**
 * The busy slots a run is queued behind. Each frees without an operator: another run is
 * actively working in it, or the gateway is releasing or servicing it.
 */
export interface SlotQueueWait {
  /** Capped by the gateway so a run.list row always carries it; `total` counts them all. */
  slots: Array<{ slotId: string; runId?: string }>;
  total: number;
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
  /** Set only while the run is queued for a busy slot; absent when an operator has to act. */
  queue?: SlotQueueWait;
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
