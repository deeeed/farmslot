import type { ReviewIssue } from '../../recipes/step-io.js';
import type { ProfileFitSuggestion, ValidationPlanStep } from '../validation-plan.js';

import type { DevInteractiveActionRecord, DevInteractiveProfile } from './flows.js';
import type { GateSummary } from './gate-summary.js';
import type {
  BranchMaintenanceCheckpoint,
  PublicationStatus,
  PublicationTarget,
  ReviewPolicy,
  ReviewRequestContext,
  ReviewSequence,
} from './review-policy.js';
import type {
  PublicationReviewLaunchRejection,
  ReviewStatus,
  VisualRepairRecord,
} from './review-status.js';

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

/**
 * The retained output a blind trial's evidence was verified on: that one capture and its bundle.
 * Any later capture replaces it, even of the same files.
 */
export interface RetainedTrialEvidence {
  capturedAt: string;
  manifestDigest: string;
  bundleDigest: string;
}

/** Persisted run-engine state — see ADR-027. */
export interface RunEngineState {
  slotCapabilityRequirements?: RunSlotCapabilityRequirements;
  /**
   * The one automatic COMPLETE send-back a run gets for stale CI receipts
   * (961d55d3). A completion replay drops resolved decisions; this survives it.
   */
  staleReceiptSendBack?: { decisionId: string; sentAt: string };
  /**
   * COMPLETE's hold belongs to that automatic send-back, not yet to a person. Written with
   * the hold, so a restart finishes the send-back (`isStaleReceiptSendBackHold`). Any hold a
   * person decides clears it. `evidence`: the retained output a blind trial's evidence was
   * verified on. The trial fails instead of waiting when its worker never got the send-back,
   * but only while that output is still the current one and keeps every byte.
   */
  staleReceiptHold?: { evidence?: RetainedTrialEvidence };
  /**
   * A refused blind trial failed to free `slotId`, and its worker stop and slot cleanup are
   * still owed. Written with the failure; cleared once the slot is no longer the run's.
   * Restart recovery finishes that teardown instead of resetting the slot.
   */
  refusedTrialCleanup?: { slotId: string };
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
  /** The accepted fix turn REVIEW waits on and the automatic passes charged so far; a restart
   * resumes from it. */
  reviewFixRetry?: { attempt: number; retryCount: number; turnToken?: string };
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
    humanPublicationAdoption?: import('../human-publication.js').HumanPublicationAdoptionReceipt;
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
      reference: import('../execution-templates.js').ExecutionTemplateReference;
    };
    /** Trial-level judging opt-out, retained across retries and resumes. */
    review?: false;
    /** Resolved trial judge override, retained across retries and resumes. */
    reviewRunner?: string;
    reviewModel?: string;
    /** Opt-in worker fix rounds (1 to 5) after the judge reports issues; absent means none. */
    reviewMaxRetries?: number;
    /** Read-only debrief once the trial is frozen, graded and off its slot; absent when opted out. */
    postFreezeDebrief?: true;
    /** Trial-only recipe library selection; absent when the worker gets its domain's libraries. */
    recipeLibraries?: import('../eval-recipe-libraries.js').EvalRecipeLibrarySelection;
    /** Operator screens only; worker, capsule and judge inputs must never read it. */
    display?: import('../eval-run-display.js').EvalRunDisplay;
    blind?: import('../evals.js').EvalBlindTrial;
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
  } & Partial<import('./lead-driven.js').LeadDrivenRunState>;
}
