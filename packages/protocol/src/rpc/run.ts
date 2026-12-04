import type {
  FlowType,
  IntelligenceActionsSummary,
  OkResult,
  RecipeRunArtifactGroup,
  RetrospectiveActionId,
  Run,
  RunFamilyReadinessSummary,
  RunListSummaryMeta,
  RunProjectAnalyticsSummary,
  RunStatus,
  SlotRunHistoryEntry,
} from '../contracts/index.js';
import type { RecipeFlowUpdate, RecipeInvocationTree } from '../recipe/common.js';
import type { RunListRow } from '../runs/list-row.js';
import type { WorkerSignalProbeResult } from '../transport/signal.js';

import { Methods } from './registry.js';

export const RunMethods = {
  create: Methods.RUN_CREATE,
  createNative: Methods.RUN_CREATE_NATIVE,
  get: Methods.RUN_GET,
  searchArtifacts: Methods.RUN_SEARCH_ARTIFACTS,
  list: Methods.RUN_LIST,
  slotHistory: Methods.RUN_SLOT_HISTORY,
  contextBundle: Methods.RUN_CONTEXT_BUNDLE,
  recoveryProposal: Methods.RUN_RECOVERY_PROPOSAL,
  cancel: Methods.RUN_CANCEL,
  forceComplete: Methods.RUN_FORCE_COMPLETE,
  pause: Methods.RUN_PAUSE,
  resume: Methods.RUN_RESUME,
  adopt: Methods.RUN_ADOPT,
  replayStep: Methods.RUN_REPLAY_STEP,
  activateOnSlot: Methods.RUN_ACTIVATE_ON_SLOT,
  autoRecoveryStop: Methods.RUN_AUTO_RECOVERY_STOP,
  ciWatchPoke: Methods.RUN_CI_WATCH_POKE,
  refreshReviewGate: Methods.RUN_REFRESH_REVIEW_GATE,
  refreshPublishPackage: Methods.RUN_REFRESH_PUBLISH_PACKAGE,
  extendReviewBudget: Methods.RUN_EXTEND_REVIEW_BUDGET,
  refreshPublishedEvidence: Methods.RUN_REFRESH_PUBLISHED_EVIDENCE,
  refreshMirror: Methods.RUN_REFRESH_MIRROR,
  rehydratePrNumber: Methods.RUN_REHYDRATE_PR_NUMBER,
  adoptPublishedPr: Methods.RUN_ADOPT_PUBLISHED_PR,
  interactiveDevResolve: Methods.RUN_INTERACTIVE_DEV_RESOLVE,
  forSlot: Methods.RUN_FOR_SLOT,
  resolveDecision: Methods.RUN_RESOLVE_DECISION,
  overrideClaim: Methods.RUN_OVERRIDE_CLAIM,
  attestBeforeAttempt: Methods.RUN_ATTEST_BEFORE_ATTEMPT,
  reviewVisualClaim: Methods.RUN_REVIEW_VISUAL_CLAIM,
  probeWorkerSignal: Methods.RUN_PROBE_WORKER_SIGNAL,
  sessionCommand: Methods.RUN_SESSION_COMMAND,
  grade: Methods.RUN_GRADE,
  getGrade: Methods.RUN_GET_GRADE,
  recordExternalGrade: Methods.RUN_GRADE_EXTERNAL_RECORD,
  recordInterview: Methods.RUN_INTERVIEW_RECORD,
  recaptureEpisodes: Methods.RUN_EPISODE_RECAPTURE,
  proposeImprovement: Methods.RUN_PROPOSE_IMPROVEMENT,
  delete: Methods.RUN_DELETE,
  archive: Methods.RUN_ARCHIVE,
  bulkDelete: Methods.RUN_BULK_DELETE,
  cleanup: Methods.RUN_CLEANUP,
  setTags: Methods.RUN_TAGS_SET,
  setLinkedTickets: Methods.RUN_LINKED_TICKETS_SET,
  listTags: Methods.RUN_TAGS_LIST,
  backfillSummaries: Methods.RUN_BACKFILL_SUMMARIES,
  recipeRunsForSlot: Methods.RUN_RECIPE_RUNS_FOR_SLOT,
  recipeRunsForRun: Methods.RUN_RECIPE_RUNS_FOR_RUN,
} as const;

// Run RPC also exposes adjacent run-facing params owned by chat/decisions so
// callers can import one run RPC contract module.
export type {
  RunContextBundleParams,
  RunContextBundleResult,
  RunRecoveryProposalParams,
  RunRecoveryProposalResult,
} from './chat.js';
export type { DecisionListResult, DecisionResolveParams } from './decisions.js';

// ─── Run param/result types ───

/** Adopt a same-repository PR whose change vs its base matches the run's reviewed patch. */
export interface RunAdoptPublishedPrByContentParams {
  runId: string;
  prRef: string;
  reason?: string;
  headSha?: never;
  attestReviewedPublication?: never;
}

/** The human override: adopt an attested head of a same-repository PR whatever its content. */
export interface RunAdoptPublishedPrAttestedParams {
  runId: string;
  prRef: string;
  headSha: string;
  reason: string;
  attestReviewedPublication: true;
}

export type RunAdoptPublishedPrParams =
  | RunAdoptPublishedPrByContentParams
  | RunAdoptPublishedPrAttestedParams;

export interface RunAdoptPublishedPrResult {
  run: Run;
  archived: boolean;
  receipt: import('../contracts/human-publication.js').HumanPublicationAdoptionReceipt;
  target: { repository: string; prNumber: number };
  continuation: 'archived' | 'waiting' | 'resumed' | 'refused';
  refusals: import('../contracts/run-gate-readiness.js').RunGatePrerequisiteReason[];
}

export interface RunCreateParams {
  /** Atomic run-scoped selections, resolved before executable source planning. */
  sourceSelections?: import('../sources/pins.js').SourceSelection[];
  /** Farm preset and skill inputs, resolved and frozen at admission. */
  qaProfileId?: string;
  qaInputs?: Record<string, import('../contracts/qa.js').QaInput>;
  flowType: FlowType;
  project: string;
  ticketOrPr: string;
  familyId?: string;
  parentRunId?: string;
  familyRootTicketOrPr?: string;
  lane?: import('../contracts/index.js').RunLane;
  variant?: string | null;
  /** Selected project-owned worker template version for this run. */
  taskTemplate?: import('../contracts/index.js').TaskTemplateSelection;
  /** Exact shared-catalog template id. Valid only for configured projects. */
  executionTemplateId?: string;
  /**
   * Optional per-run local Skills checkout/worktree path or structured `{ path?, ref? }`
   * override for comparison / eval isolation without mutating `METAMASK_SKILLS_DIR`.
   */
  skillsSourceOverride?:
    | string
    | import('../contracts/execution-templates.js').SkillsSourceOverride;
  /** Optional local Skills git ref shorthand (mutually validated with `skillsSourceOverride.ref`). */
  skillsRef?: string;
  /** Static-review machine selection, mutually exclusive with slot placement. */
  reviewWorkspaceTarget?: import('../contracts/review-workspace.js').ReviewWorkspaceTarget;
  slotId?: string;
  /** New requests require an absolute caller-resolved path. Stored legacy paths remain readable. */
  taskFile?: string;
  branch?: string;
  /** Pre-fetched/manual ticket payload used by the worker task renderer. */
  ticketData?: import('../contracts/index.js').RunTicketData;
  /** Initial engine linkage/state that must exist before the run engine starts. */
  engineState?: import('../contracts/index.js').RunEngineState;
  completionPolicy?: import('../contracts/index.js').RunCompletionPolicy;
  /** `none` skips the pipeline review; only for an artifact-only dev or fix-bug run. */
  pipelineReview?: import('../contracts/index.js').RunPipelineReviewPolicy;
  /**
   * Artifact-only comparison replay base. V1 accepts this only for
   * flowType='dev' or 'fix-bug' + lane='comparison' + explicit variant +
   * completionPolicy='artifact-only'.
   */
  startRef?: string;
  startRefSource?: import('../contracts/index.js').RunStartRefSource;
  /**
   * Known PR number at dispatch time. PR-bound flows derive this from
   * owner/repo#number input so run-family and review surfaces can link the
   * PR before completion/CI-watch learns any produced PR.
   */
  prNumber?: number;
  model?: string;
  runner?: string;
  /**
   * Optional built-in harness profile id for this run (e.g. `"pi-stock"`, `"pi-farmslot-v1"`,
   * `"pi-farmslot-v1+subagent"`). Must match `runner` when both are provided.
   */
  harnessProfile?: string;
  /** Opt in to structured execution without changing runner/model identity. Defaults to tmux. */
  transport?: import('../contracts/index.js').WorkerTransport;
  /** Optional configuration for this runner; another reviewer runner keeps its own default. */
  nativeProfile?: import('./native-profile.js').NativeProfileReference;
  /** Worker scripted-runner config when runner='scripted'. */
  scripted?: import('../contracts/index.js').ScriptedRunnerConfig;
  effort?: string;
  app?: string;
  /**
   * Named domain overlay for this run. Free-form and project-defined — the
   * framework only threads it through prepare/fixture sync as the `DOMAIN`
   * compose variable and the `{{domain}}` template placeholder. Unset = no
   * domain overlay (existing single-domain behavior).
   */
  domain?: string;
  mode?: 'interactive' | 'autonomous' | 'validation';
  /** Skip slot prepare entirely — operator owns slot state (ADR-037 §5). */
  skipPrepare?: boolean;
  /**
   * Gateway-internal: set by run.create after verifying slot HEAD matches startRef.
   * External callers must not set this — use skipPrepare + slotId and let run.create verify.
   */
  startRefSkipPrepareVerified?: boolean;
  /** Named prepare profile from the project's prepare.profiles (ADR-037). */
  prepareProfile?: string;
  /** ADR-054 resource posture preset for every durable operator wait of this run. */
  waitPolicy?: import('../contracts/index.js').ResourcePostureWaitPolicy;
  /**
   * Branch-update strategy for `update-branch` runs (rebase | merge |
   * project-default). Ignored for other flows. Persisted on the run and
   * rendered into the worker task as the `BRANCH_UPDATE_STRATEGY` template var
   * (not the prepare-time ADR-042 `merge_main_strategy`).
   */
  branchUpdateStrategy?: import('../contracts/index.js').BranchUpdateStrategy;
  /** Branch-affinity nudge — operator picked "Nudge worker" in the dispatch wizard for a
   * busy slot already on this PR's branch. Engine binds `slotId`, skips PREPARE, and routes
   * DISPATCH through `nudgeDispatch` (send-keys into the existing tmux session) instead of
   * relaunching. Requires `slotId` to be set in the same request. */
  nudgeReuse?: boolean;
  /** Fresh replacement — operator picked a busy branch-affinity worker or an unowned warm
   * slot. Engine binds `slotId`, hard-kills the prior worker BEFORE PREPARE so git reset /
   * checkout / dependency install don't race the worker writing in the same worktree, then
   * proceeds with normal PREPARE + DISPATCH. Requires `slotId`; mutually exclusive with
   * `nudgeReuse`. */
  freshReuse?: boolean;
  /** Force a review tier for review-pr flow. '' or omitted = auto (LLM picks strategy).
   * light → smoke; standard → smoke|targeted; full → targeted|full-qa. */
  reviewTier?: string;
  /** Code breadth for review-pr. Omitted review-pr runs default to full. */
  publishReview?: boolean;
  reviewTeamId?: string;
  /** Explicitly finish static review without waiting for operator questions/publication. */
  reviewAutoFinish?: boolean;
  reviewMode?: import('../contracts/index.js').ReviewMode;
  /** Runtime validation depth for review-pr. Omitted review-pr runs default to static-code. */
  reviewValidationDepth?: import('../contracts/index.js').ReviewValidationDepth;
  /** Fix-bug local-first publication gate review depth requested at dispatch time. */
  reviewPolicy?: import('../contracts/index.js').ReviewPolicy;
  /** Ordered independent review loops to run before the first ready gate is shown. */
  reviewSequence?: import('../contracts/index.js').ReviewSequence;
  reviewContext?: import('../contracts/index.js').ReviewRequestContext;
  reviewSequenceContext?: import('../contracts/index.js').ReviewRequestContext;
  /** Runner execution safety tier (ADR-023). Overrides runner/project defaults. */
  safetyTier?: import('../contracts/index.js').SafetyTier;
  /** Deliberate one-dispatch pressure override. The gateway stamps the
   * authenticated principal into the audit record; execution recomputes the
   * decision and rejects the override when the pressure generation moved. */
  pressureOverride?: import('../contracts/index.js').PressureDispatchOverride;
  /** Preview identity from the admitted decision the client rendered.
   * Execution recomputes and rejects with PRESSURE_PREVIEW_STALE when the
   * machine/generation no longer matches current evidence. */
  pressureAdmissionRef?: import('../contracts/index.js').PressureAdmissionReference;
  /**
   * Restrict FIND_SLOT (and any affinity reuse) to this set of slot IDs. The UI
   * resolves its filters against the live fleet before dispatch so the server
   * has no filter semantics to grow as new UI filter dimensions appear. Empty /
   * omitted means the whole project-wide pool is eligible.
   */
  allowedSlots?: string[];
  /**
   * Runtime capability ids every selected slot must provide (deduplicated). A run
   * that names one also asks for a physical device slot under the project's
   * `slot_selection.physical_devices: on-request`.
   */
  requiredCapabilities?: string[];
  /** Internal backlog handoff link. Public run.create rejects this; backlog.enqueue owns it. */
  backlogItemId?: string;
  /** Internal work-graph handoff link. Public run.create rejects this; workGraph.schedulerTick owns it. */
  workGraphId?: string;
  workNodeId?: string;
  /** Internal backlog launch-plan linkage. Public run.create rejects this; backlog.enqueue owns it. */
  launchPlanId?: string;
  launchCandidateId?: string;
  launchGroupId?: string;
  launchSlotPolicy?: import('../contracts/index.js').BacklogLaunchSlotPolicy['kind'];
  /** Monotonic per-candidate launch attempt; backlog.enqueue owns it so run
   * observations can tell a legitimate takeover from a stale echo of a superseded run. */
  launchAttempt?: number;
  /** Dev-only interactive policy. Defaults to lightweight for interactive dev runs. */
  devInteractiveProfile?: import('../contracts/index.js').DevInteractiveProfile;
  /** Shared normalized tags for planning/execution filtering. */
  tags?: string[];
  /** Operator's initial context before the gateway normalizes it into a local DEV-* identity. */
  initialContext?: string;
  /** Optional operator-owned checklist rendered beside TASK.md for lightweight dev. */
  devChecklist?: string[];
  /**
   * Text appended to the generated TASK.md as one `## Note` section.
   * Ignored when blank. Refused when `taskFile` is set, because that file is
   * not generated.
   */
  taskNote?: string;
}

export interface RunCreateResult {
  run: Run;
}

/** Distinct operation so an older gateway cannot silently launch a terminal worker. */
export interface RunCreateNativeParams extends RunCreateParams {
  transport?: 'native';
}

export interface RunGetParams {
  runId: string;
  /** Stored display data without live reconciliation. Never verifies action readiness. */
  view?: 'snapshot';
}

export interface RunGetResult {
  run: Run;
  /** Version of the stored list row before presentation-only enrichment. */
  listVersion?: string;
  recoveryHints?: string[];
  /** Set when the run's retained artifacts sit on an unmounted archive volume; the run stays readable. */
  retainedArtifactsOffline?: string;
}

export interface RunListParams {
  status?: RunStatus;
  active?: boolean;
  limit?: number;
  flowType?: FlowType;
  project?: string;
  prNumber?: number;
  familyId?: string;
  lane?: import('../contracts/index.js').RunLane;
  variant?: string | null;
  outcome?: string;
  dateFrom?: string;
  dateTo?: string;
  search?: string;
  tags?: string[];
  sort?: 'newest' | 'oldest' | 'duration' | 'grade';
  /** Include page-scoped, metadata-only family readiness summaries for the returned runs. */
  includeFamilySummaries?: boolean;
  /** Include page-scoped, metadata-only per-project analytics summaries for the returned runs. */
  includeProjectAnalytics?: boolean;
  /**
   * Version list: every live run's `{ id, version }`, plus totals and summaries, ignoring every
   * filter, `limit`, `sort` and `ids`. Archived runs are excluded. Summary flags still apply,
   * computed over every live run.
   */
  versions?: true;
  /**
   * Catch-up page: these runs' rows in the order asked, skipping ids with no live run, up to 2 MB
   * of UTF-8 JSON. The first row is always served. Other filters, `limit` and `sort` are ignored.
   */
  ids?: string[];
}

/** A live run's opaque row version: unchanged while its served row is unchanged, across restarts. */
export interface RunListVersion {
  id: string;
  version: string;
}

export interface RunListResult {
  /** `[]` in a versions reply. */
  runs: RunListRow[];
  /** Matching runs before `limit`. Versions reply: every live run. Ids page: the rows it served. */
  totalCount: number;
  /** Summary metadata is present only when a summary flag was requested. */
  summaryMeta?: RunListSummaryMeta;
  /** Page-scoped family summaries for the returned runs; absent unless includeFamilySummaries is true. */
  familySummaries?: RunFamilyReadinessSummary[];
  /** Page-scoped project analytics for the returned runs; absent unless includeProjectAnalytics is true. */
  projectAnalytics?: RunProjectAnalyticsSummary[];
  /**
   * Versions reply: every live run, in the gateway's base order, which sort ties follow. That order
   * can change across a gateway restart. Ids page: the version of each row it served, in `runs` order.
   */
  versions?: RunListVersion[];
}

export interface SlotRunHistoryParams {
  slotId: string;
  /** Defaults to 25; must be a positive finite integer. Gateway caps excessive values to keep modal opens cheap. */
  limit?: number;
}

export interface SlotRunHistoryResult {
  slotId: string;
  /** False when the requested slot is absent from the current fleet snapshot; retained history can still be returned. */
  slotExists: boolean;
  runs: SlotRunHistoryEntry[];
  totalCount: number;
}

export interface RunCancelParams {
  runId: string;
  reason?: string;
}

/**
 * Per-effect result of a cancel's cross-aggregate fan-out (ADR-053). A cancel can
 * reach its terminal state while an advisory effect — settling the backlog,
 * ticking the work graph, releasing the slot — fails. Callers that only read
 * `run` would report unqualified success for a partially-applied cancel.
 */
export interface RunCancelEffect {
  name: string;
  status: 'ok' | 'skipped' | 'failed';
  detail?: string;
}

export interface RunCancelResult {
  run: Run;
  /** Additive: omitted by older gateways. Non-`ok` entries mean partial application. */
  effects?: RunCancelEffect[];
}

/**
 * The effects that actually failed. Every human-facing caller must report these —
 * a cancel whose slot release or backlog settle failed is terminal but only
 * partially applied, and saying "cancelled" alone hides a still-claimed slot.
 */
export function failedRunCancelEffects(effects?: RunCancelEffect[]): RunCancelEffect[] {
  return (effects ?? []).filter((effect) => effect.status === 'failed');
}

export interface RunForceCompleteParams {
  runId: string;
  /** Optional PR number to persist when force-completing a failed run. */
  prNumber?: number;
}

export interface RunForceCompleteResult {
  run: Run;
  /** Additive: omitted by older gateways. Non-`ok` entries mean partial application after the run is already `done`. */
  effects?: RunCancelEffect[];
}

export interface RunPauseParams {
  runId: string;
}

export interface RunPauseResult {
  run: Run;
}

export interface RunResumeParams {
  runId: string;
  /** Explicit confirmation of legacy cleanup after checking unrecorded descendants. */
  confirmStopped?: boolean;
}

export interface RunAdoptParams {
  runId: string;
  tmux: string;
  confirmStopped?: boolean;
}
export interface RunAdoptResult {
  run: Run;
}

export interface RunResumeResult {
  run: Run;
}

export interface RunReplayStepParams {
  runId: string;
  stepName: string;
  /** Replace the run's runner before replaying this step, preserving task and worktree state. */
  runner?: string;
  /** Model paired with `runner`; defaults to that runner's configured default when omitted. */
  model?: string;
  /** True skips preparation without health gating (operator-owned state, ADR-037 §5); false forces preparation over retained warm reuse. */
  skipPrepare?: boolean;
  /** Persist and apply this profile unless skipPrepare is true. A later chained replay setting neither field reuses the warm slot. */
  prepareProfile?: string;
  /** Explicitly start a fresh native task, or abandon a retained terminal handoff. Dispatch only. */
  freshDispatch?: boolean;
  triggeredBy?: 'operator' | 'auto-recovery';
  intelligenceActionId?: string;
}

export interface RunAutoRecoveryStopParams {
  runId: string;
}
export interface RunAutoRecoveryStopResult {
  run: Run;
}

export interface SlotFixtureRefreshParams {
  slotId: string;
  requestId?: string;
  flowType?: FlowType;
  app?: string;
  /** Named domain overlay — forwarded to fixture sync as the `DOMAIN` compose variable. */
  domain?: string;
}
export interface SlotFixtureRefreshResult {
  ok: true;
  requestId: string;
  logPath: string;
}

export interface IntelligenceActionsSummaryParams {
  limit?: number;
  /** Inclusive lower bound on action decidedAt ISO timestamp. */
  dateFrom?: string;
  /** Inclusive upper bound on action decidedAt ISO timestamp. */
  dateTo?: string;
}
export interface IntelligenceActionsSummaryResult {
  summary: IntelligenceActionsSummary;
}

export interface RunReplayStepResult {
  run: Run;
}

/**
 * Re-bind an existing run onto a slot and re-drive PREPARE→DISPATCH with the
 * cheapest warm prepare profile, instead of creating a fresh run (ADR-024
 * Activate-on-Slot addendum). Used to switch between hot runs across slots.
 *
 * RPC/CLI-only: no UI button calls this (re-driving a gate-held run is a
 * footgun — it relaunches the worker and destroys gate state). The UI's
 * "Load slot with run" affordance uses the bind-only `slot.prepare` path, which
 * does NOT re-drive the pipeline. Reach for this only to re-run a terminal run,
 * move a run to another slot, or recover a dead worker.
 */
export interface RunActivateOnSlotParams {
  runId: string;
  /** Target slot. Defaults to the run's current `slotId` when omitted. */
  slotId?: string;
  /** Prepare profile for the re-bind; defaults to `attach` (cheapest warm reuse). */
  prepareProfile?: string;
}

export interface RunActivateOnSlotResult {
  run: Run;
}

export interface RunCIWatchPokeParams {
  runId: string;
}

export type RunCIWatchPokeResult = { ok: true; woken: boolean } | { ok: false; reason: string };

export interface RunRefreshReviewGateParams {
  runId: string;
}

export interface RunRefreshReviewGateResult {
  run: Run;
}

/** Start a new review round on the PR's current head for a blocked or finished review-pr run. */
export interface RunRereviewLatestHeadParams {
  runId: string;
}

export interface RunRereviewLatestHeadResult {
  /**
   * `warm-handoff`: a chained review-pr run was started on the same slot and
   * the follow-up was handed to the still-alive reviewer session (`runId`).
   * `review-intake`: the session is gone; a continuity round was submitted
   * through the review queue (`submission` / `intent`).
   */
  mode: 'warm-handoff' | 'review-intake';
  runId?: string;
  /** PR head the warm re-review targets. */
  headSha?: string;
  submission?: import('../contracts/index.js').PRReviewSubmission;
  intent?: import('../contracts/index.js').PRReviewIntent;
  schedulerError?: string;
}

export interface RunExtendReviewBudgetParams {
  runId: string;
  requestId: string;
  expectedLimit: number;
  limit: number;
  headSha: string;
  scopeBrief: string;
  /** For a failed run whose slot was released: the slot whose checkout is its branch at headSha. */
  slotId?: string;
}

export interface RunExtendReviewBudgetResult {
  run: Run;
  receipt: import('../contracts/index.js').ReviewBudgetExtension;
  budget: import('../contracts/index.js').ReviewRoundBudget;
}

/**
 * How long the gateway waits for an owned worker that is still making progress (a compaction,
 * or the last turn after its completion signal) before it refreshes a publication package. The
 * ready gate's own package build and `run.refreshPublishPackage` share it.
 */
export const OWNED_WORKER_IDLE_WAIT_MS = 15 * 60_000;

/** A `run.refreshPublishPackage` caller outlasts the worker wait and the refresh after it. */
export const RUN_REFRESH_PUBLISH_PACKAGE_TIMEOUT_MS = OWNED_WORKER_IDLE_WAIT_MS + 5 * 60_000;

export interface RunRefreshPublishPackageParams {
  runId: string;
  /** Authenticated person action: reload ticket scope and re-register acceptance before capture. */
  refreshTicket?: boolean;
  decisionId?: string;
  selectedEvidenceKeys?: string[];
  publicationTarget?: import('../contracts/index.js').PublicationTarget;
}

export interface RunRefreshPublishPackageResult {
  run: Run;
  packageId: string;
  packageHash: string;
  packageHeadSha?: string;
  packageInputHash?: string;
  reviewSubjectHash?: string;
  preservedEvidenceKeys: string[];
  droppedEvidence: { key: string; reason: string }[];
  droppedEvidenceKeys: string[];
  addedEvidenceKeys: string[];
}

export interface RunRefreshMirrorParams {
  runId: string;
}

export interface RunRefreshPublishedEvidenceParams {
  runId: string;
  /** Defaults to all media explicitly named by the current mirrored manifest. */
  selectedEvidenceKeys?: string[];
}

export interface RunRefreshPublishedEvidenceResult {
  runId: string;
  prNumber: number;
  ciRepo: string;
  selectedEvidenceKeys: string[];
  artifactUrls: Record<string, string>;
  bodyHash: string;
  publishedAt: string;
}

export type RunRefreshMirrorResult = { ok: true; copied: number } | { ok: false; reason: string };

export interface RunRehydratePrNumberParams {
  runId: string;
  /** Operator-supplied PR ref for interactive/manual dev runs where auto-detect is not enough. */
  prRef?: string;
}

export type RunRehydratePrNumberResult =
  | { ok: true; prNumber: number; run: Run; reason?: string }
  | { ok: false; reason: string };

export interface RunInteractiveDevResolveParams {
  runId: string;
  action: import('../contracts/index.js').DevInteractiveCompletionAction;
  prRef?: string;
  reason?: string;
}

export type RunInteractiveDevResolveResult =
  | { ok: true; run: Run; prNumber?: number; chainedRunId?: string; reason?: string }
  | { ok: false; run?: Run; reason: string; needsPr?: boolean };

export interface RunForSlotParams {
  slotId: string;
}

export interface RunForSlotResult {
  run: Run | null;
}

export interface RunRecipeRunsForSlotParams {
  slotId: string;
}

export interface RunRecipeRunsForSlotResult {
  recipeRuns: RecipeRunArtifactGroup[];
  selectedRecipeRunId: string | null;
}

export interface RunRecipeRunsForRunParams {
  runId: string;
  /** Load validated metadata for only this displayed recipe group. No media bytes. */
  includeRecordedEvidence?: boolean;
  recipeRunId?: string;
  /** Select an execution from captured evidence, independently of display-group discovery. */
  recordedRecipeRunId?: string;
  /** Bind gate/PR-preview metadata to the decision's captured package, never latest artifacts. */
  decisionId?: string;
  evidenceSnapshotHash?: string;
  /** Pin retained evidence metadata to an exact captured bundle digest. */
  bundleDigest?: string;
}

export interface RunRecordedEvidenceReview {
  /** Source revisions from a retained ready package for this exact checked execution. */
  comparisonSnapshot?: Pick<
    import('../contracts/runs.js').ReviewDiffSnapshot,
    'baseSha' | 'headSha'
  >;
  visualReviewAuthority?: import('../recipe/claim-reviews.js').RecipeVisualReviewAuthority;
  /** Frozen source identity for the authenticated human writer; never a latest pointer. */
  visualReviewContext?: { snapshotIdentity: string; decisionId?: string };

  /** 0 identifies retained pre-cutover runs; newer/unknown contracts cannot become Legacy. */
  contractVersion: number;
  failureCode?: import('../recipe/run-contract.js').RecordedEvidenceReadFailureCode;
  /** Checked gateway authority for display; never supplied by task/recipe files. */
  claimOverrideAuthority?: import('../recipe/index.js').ClaimOverrideAuthority;
  /** Display path relative to run artifacts, independent of media transport. */
  packagePath?: string;
  /** Full retained report inventory; run-list projections deliberately omit it. */
  report?: Pick<
    import('../contracts/runs.js').RunOutput,
    'reportPath' | 'manifestDigest' | 'artifactManifest' | 'artifactBundle'
  >;
  input?: import('../recipe/index.js').RecordedEvidencePackageInput;
  /** Package-relative refs map to the existing selected-root artifact endpoint. */
  artifactPrefix: string;
  errors: string[];
}

export interface RunRecipeRunsForRunResult {
  /** Validated transient flow for the run's active, gateway-owned recipe attempt. */
  pendingFlow?: {
    tree: RecipeInvocationTree;
    update: RecipeFlowUpdate;
  };
  recordedEvidence?: RunRecordedEvidenceReview;
  recipeRuns: RecipeRunArtifactGroup[];
  selectedRecipeRunId: string | null;
}

export interface RunResolveDecisionParams {
  runId: string;
  decisionId: string;
  /**
   * Action to apply to the decision. Retrospective decisions accept `'accept'`,
   * `'rework'`, `'dismiss'`, and `'batch-extracted'` (bulk curation closeout that
   * skips `improvement-engine.analyzeAndPropose()`).
   */
  actionId: RetrospectiveActionId | (string & {});
  /** Explicit written evidence consent for evidence-attested or combined findings approval. */
  evidenceAttestationReason?: string;
  /**
   * Written reason for a result decision (`accept-result` requires one) or for accepting
   * review findings (`approve-publish-unresolved` requires one).
   */
  reason?: string;
  /**
   * The gate readiness `findingsDigest` the client showed. `approve-publish-unresolved`
   * requires it and is refused when the head's open findings differ (ADR-065 Amendment 8).
   */
  findingsDigest?: string;
  /** Optional completed failure-triage assessment consulted for this choice. */
  triageAssessmentId?: string;
  selectionData?: Record<string, unknown>;
  /**
   * Operator resource-posture choice for the wait this decision ends (ADR-054).
   * Typed rather than free-form selectionData so clients cannot invent a policy;
   * copied into `selectionData.resourcePosture` for the run engine to read.
   */
  resourcePosture?: import('../contracts/index.js').ResourcePostureGateChoice;
}

/** Mark one selected claim untestable without resolving the human gate. */
export interface RunOverrideClaimParams {
  runId: string;
  decisionId: string;
  claimId: string;
  recipeRunId: string;
  snapshotIdentity: string;
  reason: string;
}

/** Admit one same-run recipe attempt as before-only evidence without resolving the gate. */
export interface RunAttestBeforeAttemptParams {
  runId: string;
  decisionId: string;
  /** Task-local attempt path under `artifacts/recipe-runs/`: `<id>` or the harness's `attempts/<id>`. */
  recipeRunId: string;
  /** The displayed gate package, when the gate has one; checked only at commit. */
  packageHash?: string;
  reason: string;
}

export interface RunAttestBeforeAttemptResult {
  run: Run;
  attestation: import('../recipe/claim-overrides.js').BeforeAttemptAttestation;
}

/** Record evidence meaning without resolving a gate or changing the original package. */
export interface RunReviewVisualClaimParams {
  runId: string;
  decisionId?: string;
  claimId: string;
  recipeRunId: string;
  snapshotIdentity: string;
  verdict: 'confirmed' | 'rejected';
  /** Optional only for authenticated person confirmation. */
  reason?: string;
  kind?: Exclude<
    import('../recipe/claim-reviews.js').RecipeVisualJudgmentKind,
    'pipeline-reviewed'
  >;
}

export interface RunReviewVisualClaimResult {
  run: Run;
  receipt: import('../recipe/claim-reviews.js').RecipeVisualJudgmentReceipt;
}

export interface RunOverrideClaimResult {
  run: Run;
  receipt: import('../recipe/claim-overrides.js').ClaimUntestableOverrideReceipt;
}

export interface RunResolveDecisionResult {
  run: Run;
  /**
   * ADR-054 `free-slot`: the gate park this resolution had to restore before it
   * could consume the decision. Present only when a restore actually ran, so a
   * client can tell "answered a live gate" from "brought the run back, then
   * answered it". A refused restore never reaches this result — it surfaces as
   * a typed error and leaves the decision pending.
   */
  gateParkRestore?: {
    runId: string;
    /** The original slot the run was restored into. */
    slotId: string;
    /** Generation after the restore; unchanged when the gate loop was still alive. */
    restoredGeneration: number;
    /** The persisted runner session that was reloaded, with structured acceptance. */
    reloadedSessionId: string;
  };
  /**
   * ADR-075: set when a `free-slot` parked run could not claim a compatible slot
   * immediately, so the restore (and pending decision delivery) was queued on the
   * dispatch queue's `restore` priority lane instead of failing with `RESTORE_SLOT_TAKEN`.
   */
  restored?: boolean;
  restoreQueued?: boolean;
  queueItemId?: string;
}

export interface RunProbeWorkerSignalParams {
  runId: string;
}

export interface RunProbeWorkerSignalResult extends WorkerSignalProbeResult {
  /**
   * Set on a blocked run: true when this signal lets `run resume` continue it (a
   * later attempt, or the blocked attempt finishing without `./mark start`).
   */
  resumable?: boolean;
}

export interface RunSessionCommandParams {
  runId: string;
  /**
   * Exact agent context to reopen. Preferred over `role`: several contexts can
   * share one role (reviewer loops), and only the id identifies which session
   * the caller means.
   */
  contextId?: string;
  /** Agent context role to reopen. Defaults to the run's primary worker role. */
  role?: import('../contracts/index.js').AgentRole;
}

/**
 * Structured runner liveness for the persisted session's pane. `unknown` means
 * the probe could not decide (unreachable machine, tmux query failure) — it is
 * never derived from rendered pane text.
 */
export type RunSessionLiveness = 'live' | 'dead' | 'unknown';

export type RunSessionCommandUnsupportedReason =
  | 'no-agent-context'
  | 'no-slot'
  | 'unknown-runner'
  | 'session-reload-unsupported'
  | 'session-not-captured';

export interface RunSessionCommandSupportedResult {
  supported: true;
  runId: string;
  role: import('../contracts/index.js').AgentRole;
  contextId: string;
  runner: string;
  model: string | null;
  sessionId: string;
  sessionPath: string;
  capturedAt: string | null;
  slotId: string;
  machine: string;
  tmuxTarget: string | null;
  /**
   * True when `tmuxTarget` came from scanning the slot's tmux session rather
   * than the agent context. A reopened session usually lives in a new window,
   * because dispatch destroys a role window when its runner exits.
   */
  rediscoveredTarget?: true;
  /**
   * Who owns the slot this session runs on. `owned` means the requesting run
   * still holds the slot, so a rediscovered target may be written back to its
   * agent context. `transferred` means a warm handoff moved the session to
   * `ownerRunId`: the command and liveness are still reported, but nothing is
   * rebound, because steering a successor run's pane from a historical run is
   * exactly the accident this guards.
   */
  ownership?: 'owned' | 'transferred' | 'unknown';
  /** The run that now owns the slot, when `ownership` is `transferred`. */
  ownerRunId?: string;
  /** Exact tmux pane that owns the session, when rediscovery proved one. */
  paneId?: string;
  /**
   * The runner's own declared graceful-exit input, from the runner capability
   * registry. Null when the runner declares none. Callers that need to stop the
   * session use this instead of hardcoding runner-specific text.
   */
  interrupt: { command: string; submitDelayMs?: number } | null;
  /** Built by the gateway runner layer. Clients never assemble runner CLI syntax. */
  reopenCommand: string;
  attachCommand: string | null;
  liveness: RunSessionLiveness;
  /** Why liveness is `unknown`, when the probe could not decide. */
  livenessReason?: string;
}

export interface RunSessionCommandUnsupportedResult {
  supported: false;
  runId: string;
  role: import('../contracts/index.js').AgentRole | null;
  reason: RunSessionCommandUnsupportedReason;
  detail: string;
}

export type RunSessionCommandResult =
  | RunSessionCommandSupportedResult
  | RunSessionCommandUnsupportedResult;

export interface RunGradeParams {
  runId: string;
  grade: import('../contracts/index.js').HumanGrade;
}

export interface RunGradeResult {
  run: import('../contracts/index.js').Run;
}

export interface RunGetGradeParams {
  runId: string;
}

export interface RunGetGradeResult {
  grade: import('../contracts/index.js').HumanGrade | null;
}

// ─── Run cleanup param/result types ───

export interface RunDeleteParams {
  runId: string;
}

export interface RunDeleteResult {
  ok: boolean;
}

export interface RunTagsSetParams {
  runId: string;
  tags: string[];
}

export interface RunTagsSetResult {
  run: Run;
}

export interface RunTagsListResult {
  tags: Array<{ tag: string; count: number }>;
}

export interface RunArchiveParams {
  runId: string;
}

export interface RunArchiveResult {
  ok: boolean;
}

export interface RunBulkDeleteParams {
  runIds: string[];
}

export interface RunBulkDeleteResult {
  deleted: number;
}

export interface RunCleanupParams {
  dryRun?: boolean;
}

export interface RunCleanupResult {
  /** Retired execution caches removed, or proposed by dry-run. Retained evidence is preserved. */
  cacheDirsRemoved?: string[];
  taskDirsRemoved: string[];
  runsArchived: string[];
  syntheticRunsDeleted: string[];
}

export interface RunProposeImprovementParams {
  runId: string;
  rationale?: string;
}

/**
 * Fire-and-forget: the real improvement decision arrives later via a
 * `run.decision.new` event once the LLM analysis completes. UI should show
 * an "analyzing" state until a decision with `type === 'improvement'` lands.
 */
export type RunProposeImprovementResult = OkResult;

export interface FamilyObservabilityGetParams {
  familyId: string;
  project?: string;
}

export interface FamilyObservabilityGetResult {
  snapshot: import('../contracts/index.js').FamilyObservabilitySnapshot;
}

export interface FamilyReportGenerateParams {
  familyId: string;
  project?: string;
  forceRefresh?: boolean;
}

export interface FamilyReportGenerateResult {
  snapshot: import('../contracts/index.js').FamilyObservabilitySnapshot;
  report: import('../contracts/index.js').FamilyReport;
}

export interface RunBundleExportParams {
  runId?: string;
  runIds?: string[];
  familyId?: string;
  profile?: import('../contracts/run-bundles.js').RunBundleProfile;
  outputPath: string;
}

export interface RunBundleImportParams {
  bundlePath: string;
  mode?: import('../contracts/run-bundles.js').RunBundleImportMode;
  force?: boolean;
}

/** ADR-039 Amendment 10: one external grade line, appended to the run's grade sidecar. */
export interface RunGradeExternalRecordParams {
  runId: string;
  /** The evaluation that produced the grade (a dataset or phase id). */
  source: string;
  /** Who or what judged: a person, a model id or a script. */
  grader: string;
  /** Allowed verdicts, best first; `verdict` must be one of them. */
  scale: string[];
  verdict: string;
  rubric?: { point: string; verdict: string }[];
  reason?: string;
  /** When the judgement was made; defaults to when it is recorded. */
  gradedAt?: string;
}

export interface RunExternalGrade extends Required<
  Pick<RunGradeExternalRecordParams, 'source' | 'grader' | 'scale' | 'verdict' | 'gradedAt'>
> {
  rubric?: RunGradeExternalRecordParams['rubric'];
  reason?: string;
  /** The principal that recorded it, which may differ from the grader. */
  recordedBy: string;
  recordedAt: string;
}

export interface RunGradeExternalRecordResult {
  grade: RunExternalGrade;
}

export type RunInterviewKind = 'why' | 'debrief' | 'note';

export interface RunInterviewRecordParams {
  runId: string;
  kind: RunInterviewKind;
  text: string;
}

export interface RunInterviewRecordResult {
  /** File name in the run's interview folder, `<n>-<kind>.md`. */
  file: string;
}

export interface RunEpisodeRecaptureParams {
  since: string;
  until?: string;
}

export interface RunEpisodeRecaptureResult {
  /** Ended runs in the range whose episodes are being rewritten. */
  queued: number;
}

export interface RunBundleRetainParams {
  runId: string;
}

export interface RunBundleListParams {
  bundlePath: string;
}

export interface RunLinkedTicketsSetParams {
  runId: string;
  linkedTicketRefs: string[];
}
export interface RunLinkedTicketsSetResult {
  run: Run;
}

const ARTIFACT_SEARCH_TEXT_EXTENSIONS: ReadonlySet<string> = new Set([
  'log',
  'txt',
  'md',
  'markdown',
  'json',
  'jsonl',
]);

/** Shared client/server eligibility, applied before either side's file cap. */
export function isRunArtifactSearchablePath(path: string): boolean {
  return ARTIFACT_SEARCH_TEXT_EXTENSIONS.has(path.split('.').at(-1)?.toLowerCase() ?? '');
}

/** Bounded literal search of a run's retained text artifacts. */
export interface RunArtifactSearchParams {
  runId: string;
  query: string;
  paths: string[];
  /** Existing artifact-link versions, scoped by path. */
  versions?: Record<string, string>;
  bundleDigest?: string;
  recipeRunId?: string;
  decisionId?: string;
}
export interface RunArtifactSearchResult {
  runId: string;
  bundleDigest: string;
  files: Array<{ path: string; sha256: string; hits: Array<{ line: number; text: string }> }>;
  searchedFiles: number;
  skippedFiles: number;
  partial: boolean;
}
