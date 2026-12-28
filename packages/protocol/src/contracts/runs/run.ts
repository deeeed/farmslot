import type { AcceptanceStatusLedger } from '../acceptance.js';
import type {
  AcceptanceExecutionContract,
  AcceptanceRegistration,
} from '../acceptance-registration.js';
import type { AgentContext, SafetyTier, ScriptedRunnerConfig, WorkerTransport } from '../agents.js';
import type { AutoFailoverPolicy } from '../auto-failover.js';
import type { TaskTemplateSelection, TemplateProvenance } from '../evals.js';
import type { HarnessProfile } from '../harness-profile.js';
import type { PrivacyTier, ProviderFallbackReceipt } from '../privacy-tier.js';
import type { ResourcePostureWaitPolicy, RunResourcePostureState } from '../resource-posture.js';
import type { RunArtifactBundleRef, RunImportProvenance } from '../run-bundles.js';

import type { LiveRecipeContext, RunGradedOutput, RunOutput } from './artifacts.js';
import type { ResultDecisionReceipt, RunDecision } from './decisions.js';
import type { RunEngineState } from './engine-state.js';
import type {
  BranchUpdateStrategy,
  DevInteractiveProfile,
  FlowType,
  RunCompletionPolicy,
  RunLane,
  RunPipelineReviewPolicy,
} from './flows.js';
import type { RunReviewResult } from './gate-payloads.js';
import type { DetachedWatchDelta, MachineParkRecord } from './machine-park.js';
import type {
  RunAttemptLogEntry,
  RunCiWatchState,
  RunMonitorState,
  RunOperatorWait,
  RunRecoveryRuntimeProposal,
  RunReplayStep,
} from './monitoring.js';
import type {
  RepeatReviewContext,
  ReviewMode,
  ReviewRequestContext,
  ReviewValidationDepth,
} from './review-policy.js';
import type { ReviewBudgetExtension, ReviewRoundSettlement } from './review-status.js';
import type { LiveSessionUsage, RunMetrics, RunnerSessionUsage } from './session-usage.js';
import type { RunStatus, RunStep } from './status.js';
import type {
  HumanGrade,
  ParkedRunCommits,
  RunGrade,
  RunLink,
  RunPrepareArtifact,
  RunStack,
  RunStartRefProvenance,
  RunTicketData,
  RunTicketRefresh,
} from './tickets-grading.js';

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
  claimOverrideReceipts?: import('../../recipe/claim-overrides.js').ClaimUntestableOverrideReceipt[];
  visualJudgmentReceipts?: import('../../recipe/claim-reviews.js').RecipeVisualJudgmentReceipt[];
  /** Append-only gateway-authorised before-only attempt attestations (ADR-062 Amendment 21). */
  beforeAttemptAttestations?: import('../../recipe/claim-overrides.js').BeforeAttemptAttestation[];
  /** People who took control of the run's device (ADR-081 §4.4). Append-only. */
  humanInterventions?: import('../device-control.js').HumanIntervention[];
  /** ADR-069 provisional inputs. These never claim an execution receipt. */
  sourcePlan?: import('../../sources/contracts.js').RunSourcePlan;
  /** Gateway-owned caller choices for revalidation before source-dependent effects. */
  dispatchRequest?: import('../../rpc/run.js').RunCreateParams;
  /** Immutable ADR-069 inputs. Absence on historical runs retains unknown legacy provenance. */
  sourceProvenance?: import('../../sources/contracts.js').RunSourceProvenance;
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
  qaAfterReview?: import('../qa.js').QaAfterReview;
  /** Effective direct-dispatch policy retained from admission or its queued request. */
  workflowExecution?: import('../pr-monitoring.js').PRExecutionProfile;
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
  /** ADR-080 Part A: Verified native session that created this run, written once at `run.create`. */
  origin?: import('../workbench.js').RunOrigin;
  nativeProfile?: import('../../rpc/native-profile.js').NativeProfileReference;
  prWork?: import('../pr-monitoring.js').PRWorkReference;
  prPublications?: import('../pr-monitoring.js').PRPublicationRecord[];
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
  executionTemplate?: import('../execution-templates.js').ExecutionTemplateReference;
  /** Validated per-run local Skills source override (comparison / eval isolation). */
  skillsSourceOverride?: import('../execution-templates.js').RunSkillsSourceOverride;
  /** Optional accepted-attempt debrief receipt. Its artifact is stored beside the sealed bundle. */
  taskDebrief?: import('../task-debrief.js').ManagedTaskDebrief;
  priorTaskDebriefBundles?: Record<string, RunArtifactBundleRef>;
  /** Superseded accepted debriefs projected by the gateway run view. */
  priorTaskDebriefs?: import('../task-debrief.js').StaleTaskDebrief[];
  /** Frozen workflow migration provenance and farm-selected QA skill inputs. */
  reviewQaContract?: import('../qa.js').ReviewQaContract;
  qa?: import('../qa.js').QaProfileSelection;
  qaMode?: import('../qa.js').QaMode;
  priorQa?: import('../qa-delta.js').PriorQaReference;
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
  /**
   * A cancelled replay hold was released, preserving the run's record: on demand for another run
   * (`byRunId`), or automatically once it expired or its work had merged (`reason`).
   */
  slotReclaimed?: { slotId: string; byRunId?: string; reason?: 'expired' | 'merged'; at: string };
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
    bundleLock?: import('../../recipes/step-io.js').CompleteStepTiming['bundleLock'];
    /** Processes the release started, by kind. */
    exec?: import('../../recipes/step-io.js').CompleteStepTiming['exec'];
  };
  /** Explicit workspace placement, mutually exclusive with a slot binding. */
  reviewWorkspaceTarget?: import('../review-workspace.js').ReviewWorkspaceTarget;
  /** Trusted runtime-owned checkout and output locations. Requires slotId=null. */
  reviewWorkspace?: import('../review-workspace.js').ReviewWorkspaceBinding;
  reviewWorkspaceSubject?: import('../review-workspace.js').ReviewWorkspaceSubject;
  /** Retained cleanup failure; capacity stays reserved until owned process closure is confirmed. */
  reviewWorkspaceCleanupError?: string;
  reviewPublication?: {
    direct?: import('../review-publication.js').DirectReviewPublication;
    /** Explicit gate choice, separate from the immutable dispatch policy. */
    gate?: {
      decisionId: string;
      publication: import('../review-publication.js').DirectReviewPublication;
    };
    receipt?: import('../review-publication.js').ReviewPublicationReceipt;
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
  pressureOverride?: import('../pressure-admission.js').PressureOverrideAudit;
  /** Preview identity of the admitted pressure decision this run was created
   * against (client-rendered preview, or FIND_SLOT's selected decision for
   * automatic runs). Execution rejects with PRESSURE_PREVIEW_STALE when it no
   * longer matches freshly recomputed evidence. */
  pressureAdmissionRef?: import('../pressure-admission.js').PressureAdmissionReference;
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
  /** Provisional live usage for currently active sessions, keyed by sessionKey; removed on final receipt. */
  liveSessionUsage?: Record<string, LiveSessionUsage>;
  /** Which account paid for each session, keyed by session, recorded as its usage arrives. */
  accountUsage?: Record<string, import('../../runs/account-usage.js').AccountUsageSegment[]>;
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
  /** When the latest step replay restarted the run; absent on a run never replayed. */
  replayStartedAt?: string;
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
  /** Explicitly finish static review without waiting for operator questions/publication. */
  reviewAutoFinish?: boolean;
  reviewMode?: ReviewMode;
  reviewContext?: ReviewRequestContext;
  /** Static by default; full-live is an explicit operator escalation. */
  reviewValidationDepth?: ReviewValidationDepth;
  /** Frozen provenance for a repeated review of the same canonical PR. */
  repeatReviewContext?: RepeatReviewContext;
  safetyTier?: SafetyTier; // runner execution safety tier (ADR-023). undefined on legacy runs.
  /** Narrows the project's tier for provider fallback; children inherit it. */
  privacyTier?: PrivacyTier;
  /** Overrides the project's `auto_failover`; children inherit it. Absent on both means `ask`. */
  autoFailover?: AutoFailoverPolicy;
  /** Every provider fallback offered to the operator, oldest first. */
  providerFallbacks?: ProviderFallbackReceipt[];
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
  launchSlotPolicy?: import('../backlog.js').BacklogLaunchSlotPolicy['kind'];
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
