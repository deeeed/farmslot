// methods/run.ts — run CRUD, lifecycle, grading, cleanup
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  acceptReviewFindingsAvailable,
  advancingGateAction,
  APPROVE_PUBLISH_EVIDENCE_ATTESTED_ACTION,
  assertReviewCurationFresh,
  type AssessmentRecord,
  captureQaAfterReview,
  DEFAULT_DEV_INTERACTIVE_PROFILE,
  type DevInteractiveActionRecord,
  type DevInteractiveProfile,
  Events,
  type EvidenceAttestationApprover,
  evidenceAttestationAvailable,
  evidenceAttestationReason,
  type EvidencePolicyAttestation,
  EXECUTION_CHECKLIST_DOCUMENT,
  type ExecutionTemplateReference,
  failedRunCancelEffects,
  failureTriageCause,
  type GateReviewFinding,
  INTERACTIVE_HANDOFF_EXTEND_ACTION,
  interactiveHandoffAllowsExtend,
  isAllowedRunDecisionAction,
  isEvalProofInput,
  isEvidencePolicyReason,
  isGateParkInFlightOrFreed,
  isHeldForResultDecision,
  isInteractiveDevRun,
  isPrerequisiteGatePayload,
  isSlotFreedByPark,
  isTerminalRunStatus,
  MachineParkEligibilityCodes,
  NATIVE_WORKER_RESUME_ACTION,
  needsGateParkRestore,
  parseGitHubRef,
  pipelineReviewPolicyError,
  PipelineSteps,
  pipelineStepsForRun,
  PR_BOUND_FLOW_TYPES,
  primaryRoleForFlow,
  PUBLICATION_REVIEW_LAUNCH_REJECTION_CODES,
  type QaInput,
  type QaProfileSelection,
  type QueueItem,
  type ReadyGatePayload,
  type ReadyGatePrPackage,
  resolvePRWorkflowDefaults,
  RETROSPECTIVE_BATCH_EXTRACTED_ACTION,
  ReviewQaConfigurationError,
  type ReviewQaDispatchSelection,
  type ReviewStatus,
  type Run,
  type RunCancelParams,
  runClaimOverrideSnapshotIdentity,
  type RunCreateParams,
  type RunCreateResult,
  type RunDecision,
  type RunInteractiveDevResolveParams,
  type RunInteractiveDevResolveResult,
  type RunProbeWorkerSignalParams,
  type RunProbeWorkerSignalResult,
  type RunRehydratePrNumberParams,
  type RunRehydratePrNumberResult,
  type RunResolveDecisionParams,
  type RunResolveDecisionResult,
  type SafetyTier,
  sameEvidenceAttestationApprover,
  SEND_BACK_TO_AGENT_ACTION,
} from '@farmslot/protocol';
import {
  assertReviewPolicy,
  assertReviewRequestPayload,
  assertReviewSequence,
  assertWarmReviewContext,
  parseReviewRequestContext,
  reviewSequenceFromRequest,
} from '@farmslot/review-dispatch';
import { currentProjectSources } from '@farmslot/slot-config';

import { selectAgentContext } from '../agents/contexts.js';
import { digest, RUBRIC_VERSION } from '../assessment/failure-triage/packet.js';
import { assessmentRecord } from '../assessment/store.js';
import {
  isValidManualBacklogRunHandoff,
  linkDirectRunToMatchingBacklog,
} from '../backlog/store.js';
import { resolveCIDecision } from '../ci-monitor/service.js';
import { getProjectField, loadProjectVars, loadSlotVars, SlotConfigError } from '../core/config.js';
import { execOnSlot } from '../core/exec.js';
import { GatewayMethodError } from '../core/method-error.js';
import { assertGatewayStorageAvailable } from '../core/storage-volume.js';
import { shellQuote } from '../core/tmux.js';
import { buildFollowUpLineage, isFollowUpFlow } from '../family-observability/context.js';
import { findFollowUpParentRun } from '../family-observability/state.js';
import { loadFleetStatus, loadProjectConfig } from '../fleet/state.js';
import {
  assertSkillsOverrideDisjointFromSlotRepo,
  assertSkillsOverrideSlotHostCompatible,
  localSkillsOverrideAllowedSlots,
  normalizeSkillsSourceOverrideInput,
  resolveSkillsSourceOverrideForPlacement,
  type RunSkillsSourceOverride,
  verifyResolvedSkillsSourceOverride,
} from '../host-services/skills-source-override.js';
import { readTriagePolicy } from '../intelligence/triage/policy.js';
import { admittedFailureSnapshot } from '../intelligence/triage/snapshot.js';
import type { MachineParkGateRestoreResult } from '../machine-parking/service.js';
import { assertStartRefSkipPrepareEligible } from '../projects/start-ref-policy.js';
import { captureRunResources, publishRunResources } from '../resources/run-changes.js';
import {
  assertReviewRoundAvailable,
  prepareReviewRoundAvailabilityCheck,
} from '../review/review-round-budget.js';
import { captureDirectReviewPublication } from '../review-publication/direct.js';
import {
  assertReviewWorkspaceAdmitted,
  assertReviewWorkspacePlacement,
  inspectReviewWorkspaceTarget,
  resolveWorkspaceReviewTemplate,
  type ReviewWorkspaceAdmission,
} from '../review-workspaces/admission.js';
import { resolveDirectWorkflowDefaults } from '../review-workspaces/direct-defaults.js';
import { configuresReviewSkill } from '../review-workspaces/skills.js';
import { useReviewWorkspaceStorage } from '../review-workspaces/storage-use.js';
import {
  assertReadyGatePackageInputsCurrent,
  isArtifactOnlyRun,
  isPublishedStatus,
  publicationStatusForRun,
  requiresPublicationApproval,
} from '../run-completion/orchestrator.js';
import {
  assertLiveHeadMatchesPackage,
  packageChangedError,
  readReadyGatePreparedPackage,
  readyGateCurrentDescription,
  verifyReadyGatePackageHash,
  verifyReadyGateSelectedEvidenceFiles,
} from '../run-completion/ready-gate-package.js';
import { buildCIWatchChainedRunParams } from '../run-engine/ci-watch-chain.js';
import { pendingDecisionForRun } from '../run-engine/decision-projection.js';
import {
  isHumanGateReviewRequestAction,
  isResumeCarriedHumanGateAction,
} from '../run-engine/decision-replay.js';
import {
  hasEngineDecisionWaiter,
  recordDecisionResolution,
  resolveEngineDecision,
} from '../run-engine/engine-decisions.js';
import {
  APPROVE_PUBLISH_EVIDENCE_REFRESH_ACTION,
  APPROVE_PUBLISH_SNAPSHOT_UNAVAILABLE_ACTION,
  APPROVE_PUBLISH_UNRESOLVED_ACTION,
  assertEvidenceRefreshOverrideAvailable,
  assertPublicationReviewPolicySatisfied,
  assertUnavailableSnapshotOverrideAvailable,
  isGateDecision,
  isPublishApprovalAction,
  publicationReviewBlockingReason,
  supersedeStaleHumanGateDecisions,
  validatePackageApprovalSelection,
} from '../run-engine/gate-policy.js';
import { assertRunGateReady, runGateDefinitionActions } from '../run-engine/gate-prerequisites.js';
import {
  applyChainedRunEngineFlags,
  bumpRunGeneration,
  cancelRunEngine,
  setRunFlags,
  startRun,
} from '../run-engine/orchestrator.js';
import { recordPublicationApproval } from '../run-engine/publication-finalization.js';
import { publicationReviewPolicyForRun } from '../run-engine/publication-policy.js';
import {
  normalizeExhaustedReviewContinuationsForRun,
  projectExhaustedReviewContinuationsForRun,
} from '../run-engine/recover-inflight-reviews.js';
import { assertReviewLaunchStateForSlot } from '../run-engine/review-launch-gate.js';
import {
  assertPrimaryReviewContext,
  assertWarmReviewRequestAvailable,
} from '../run-engine/review-plan.js';
import { runSupersededSince } from '../run-engine/run-generation.js';
import { refreshRunLinks } from '../run-engine/run-links.js';
import {
  persistMonitorWindowStart,
  probeWorkerSignalForRun,
  readFreshTerminalSignalForRun,
  resolveMonitorDecision,
} from '../run-engine/run-monitor.js';
import {
  activeVisualRepair,
  admitVisualRepair,
  reserveVisualRepair,
  type VisualRepairAdmission,
} from '../run-engine/visual-repair.js';
import {
  CANCEL_RUN_ACTION,
  REPLAY_STEP_ACTION,
  WORKER_LEFT_RUNNING_DECISION,
} from '../run-engine/worker-left-running.js';
import { WORKER_QUESTION_CLOSED_ACTION } from '../run-engine/worker-question.js';
import {
  assertSupportedRunnerSpelling,
  normalizeRunner,
  resolveRequestedHarnessProfile,
  runnerSupportsModel,
} from '../runners/registry.js';
import { assertScriptedRunnerConfig } from '../runners/scripted-config.js';
import { resolveStrictAccountDispatchModel } from '../runners/visible-models.js';
import {
  createRun,
  getAllRuns,
  getAllRunsWithArchived,
  getRun,
  listRuns,
  normalizeRunClassification,
  persistRunNow,
  updateRun,
  updateRunStep,
  withTaskAdmission,
} from '../runs/store.js';
import {
  assertNativeRunOwner,
  resolveStaticReviewOwner,
  type StaticReviewDelegation,
  type StaticReviewOwner,
} from '../security/native-worker-owner.js';
import { currentSessionOriginator, currentSessionPrincipal } from '../security/work-originator.js';
import { captureRunCreationRequest } from '../sources/creation-request.js';
import {
  SourceAdmissionRefusal,
  type SourceCreationSeal,
  withSourceCreationPlan,
  withSourcePlanning,
} from '../sources/runtime.js';
import { resolveConfiguredExecutionTemplateForRunSlot } from '../tasks/execution-template-catalog.js';
import { resolveWorkerTemplateSelectionForRun } from '../tasks/worker-template-options.js';

import { assertAllowedSlotSelection } from './dispatch/slot-scoring.js';
import { resolveDispatchTargetBranch } from './dispatch/target-branch.js';
import {
  assertTicketRefMatchesProjectRepo,
  normalizeTicketRef,
  resolvePrBoundTicketRef,
  resolvePrRef,
  validateTicketRef,
} from './dispatch/ticket-ref.js';
import { applyComparisonBranchPolicy } from './run/comparison-branch-policy.js';
import { runCancel } from './run/lifecycle-control.js';
import { triggerImprovementAnalysis } from './run/propose-improvement.js';
import { blockedRunResumableSignal, runReplayStep } from './run/replay-step.js';
import { assertValidTicketData } from './run/ticket-data-validation.js';
import {
  buildLocalDevRef,
  isInternalArtifactOnlyEvalTicket,
  isManualBacklogRef,
  isValidTicketForFlow,
  jiraTicketDataForCreate,
} from './run/ticket-policy.js';
import { normalizeRunCreateMode } from './run-create-mode.js';

type Emit = (event: string, payload: unknown) => void;

export function assertDuplicateRunAllowed(
  params: Pick<
    RunCreateParams,
    | 'ticketOrPr'
    | 'project'
    | 'flowType'
    | 'lane'
    | 'variant'
    | 'familyId'
    | 'parentRunId'
    | 'completionPolicy'
    | 'startRef'
    | 'startRefSource'
  >,
  existing: Run[],
): void {
  const sameTicket = existing.filter(
    (r) => r.ticketOrPr === params.ticketOrPr && r.project === params.project,
  );
  if (sameTicket.length === 0) return;
  if (params.lane !== 'comparison') {
    const duplicate = sameTicket[0];
    throw new Error(
      `Active run already exists for ${params.ticketOrPr}: ${duplicate.id.slice(0, 8)} (status=${duplicate.status}). ${isTerminalRunStatus(duplicate.status) ? 'Archive it first.' : 'Cancel it first.'}`,
    );
  }
  if (!params.familyId) {
    throw new Error('Comparison lane duplicates require an explicit familyId.');
  }
  const conflicting = sameTicket.find((r) => {
    if (r.lane === 'comparison') {
      return r.familyId !== params.familyId || (r.variant ?? null) === (params.variant ?? null);
    }
    if (
      r.lane === 'production' &&
      (r.id === params.familyId ||
        r.id === params.parentRunId ||
        (r.familyId === params.familyId && r.id === r.familyId))
    ) {
      return false;
    }
    return true;
  });
  if (conflicting) {
    throw new Error(
      `Comparison duplicate blocked for ${params.ticketOrPr}: conflicting active run ${conflicting.id.slice(0, 8)} ` +
        `(lane=${conflicting.lane}, family=${conflicting.familyId.slice(0, 8)}, variant=${conflicting.variant ?? 'none'}).`,
    );
  }
}

/**
 * Resolve the run's safety tier from dispatch params and project policy.
 * Runner-level fallback is applied later in createRun once the runner is known.
 * Pure helper — exported for unit testing.
 */
export function resolveCreateSafetyTier(
  paramsTier: SafetyTier | undefined,
  projectDefault: SafetyTier | undefined,
): SafetyTier | undefined {
  return paramsTier ?? projectDefault;
}

function interactiveDevProfileFor(
  params: Pick<RunCreateParams, 'flowType' | 'mode' | 'devInteractiveProfile'>,
): DevInteractiveProfile | undefined {
  if (params.flowType !== 'dev' || params.mode !== 'interactive') return undefined;
  return params.devInteractiveProfile ?? DEFAULT_DEV_INTERACTIVE_PROFILE;
}

function buildManualTicketData(
  initialContext: string,
  existing?: RunCreateParams['ticketData'],
): NonNullable<RunCreateParams['ticketData']> {
  return {
    title: existing?.title?.trim() || initialContext.trim(),
    description: existing?.description?.trim() || initialContext.trim(),
    acceptanceCriteria: existing?.acceptanceCriteria ?? [],
    affectedArea: existing?.affectedArea ?? '',
    stepsToReproduce: existing?.stepsToReproduce ?? [],
    screenshots: existing?.screenshots ?? [],
    labels: existing?.labels ?? [],
    comments: existing?.comments ?? [],
    linkedTickets: existing?.linkedTickets ?? [],
    source: existing?.source ?? 'manual',
  };
}

export interface QueuedQaExpectation {
  profileId: string;
  templateId: string;
  inputs: Record<string, QaInput>;
  profile?: QaProfileSelection['profile'];
}

/** Internal handoff metadata is captured from the validated queue row, never RPC input. */
export function queuedQaExpectation(
  item: Pick<QueueItem, 'flowType' | 'qaProfileId' | 'executionTemplateId' | 'qaInputs'>,
): QueuedQaExpectation | undefined {
  if (item.flowType !== 'qa') return undefined;
  if (!item.qaProfileId || !item.executionTemplateId || item.qaInputs === undefined)
    throw new ReviewQaConfigurationError(
      'Queued QA lacks its admitted profile, template or inputs',
    );
  return {
    profileId: item.qaProfileId,
    templateId: item.executionTemplateId,
    inputs: structuredClone(item.qaInputs),
  };
}

export function assertExpectedQaSelection(
  current: ReviewQaDispatchSelection | undefined,
  expected: QueuedQaExpectation | undefined,
): void {
  if (!expected) return;
  if (
    current?.flowType !== 'qa' ||
    current.qa.profile.id !== expected.profileId ||
    current.qa.profile.template_id !== expected.templateId ||
    !isDeepStrictEqual(current.qa.inputs, expected.inputs) ||
    (expected.profile !== undefined && !isDeepStrictEqual(current.qa.profile, expected.profile))
  )
    throw new ReviewQaConfigurationError(
      'QA selection changed while queued; review the current profile and inputs, then requeue',
    );
}

export interface RunCreateInternalOptions {
  sourcePlanningPurpose?: 'run' | 'preview' | 'queue';
  /** Static-review delegation: only live admin RPCs and stamped queue rows set it. */
  reviewDelegation?: StaticReviewDelegation;
  sourceCallerRequest?: RunCreateParams;
  sourceCreationSeal?: SourceCreationSeal;
  /** Reserved by source planning, never accepted from the wire. */
  sourceCreationRunId?: string;
  sourceCreationPins?: import('../sources/authority.js').PreparedSourcePins;
  /** Revalidate an existing provisional run without treating it as a competing dispatch. */
  replanningRunId?: string;
  /** Carry and verify the original Skills override binding across source replans. */
  expectedSkillsSourceOverride?: RunSkillsSourceOverride;
  prWork?: Run['prWork'];
  expectedQa?: QueuedQaExpectation;
  reviewQaContract?: import('@farmslot/protocol').ReviewQaContract;
  workflowExecution?: import('@farmslot/protocol').PRExecutionProfile;
  beforeCreateAsync?: () => Promise<void>;
  expectedExecutionTemplate?: ExecutionTemplateReference;
  /**
   * Called synchronously immediately before durable store createRun.
   * Used by the dispatch queue claim protocol to re-validate exclusive
   * ownership after runCreate's own awaits (config/ticket/template work).
   */
  beforeCreate?: () => void;
  /**
   * When true, await the run JSON write before returning so queue handoff can
   * drop the row only after create is on disk (crash-safe claim protocol).
   */
  awaitPersist?: boolean;
  /**
   * Called synchronously immediately after in-memory createRun, before any
   * awaitPersist. Queue dispatch stamps runId on the claim row here so concurrent
   * cancel/replay cannot treat the row as reclaimable mid-persist.
   */
  afterCreateSync?: (run: import('@farmslot/protocol').Run) => void;
  /**
   * Optional async barrier after afterCreateSync and before persistRunNow when
   * awaitPersist is set. Queue handoff uses this to await a durable queue stamp
   * so a crash mid-run-persist still leaves a stamped row for restart reconcile.
   */
  durableStamp?: (run: import('@farmslot/protocol').Run) => void | Promise<void>;
}

export function assertExpectedExecutionTemplate(
  current: ExecutionTemplateReference | undefined,
  expected: ExecutionTemplateReference | undefined,
): void {
  if (!expected) return;
  if (
    !current ||
    current.id !== expected.id ||
    current.sourceId !== expected.sourceId ||
    current.sha256 !== expected.sha256 ||
    current.skillsSourceOverride?.digest !== expected.skillsSourceOverride?.digest
  ) {
    const actual = current
      ? `${current.id} from ${current.sourceId} at ${current.sha256}`
      : 'no configured execution template';
    throw new Error(
      `Execution template changed while queued: expected ${expected.id} from ${expected.sourceId} at ${expected.sha256}, got ${actual}. Queue the dispatch again.`,
    );
  }
}

export async function runCreate(
  params: RunCreateParams,
  emit: Emit,
  options: RunCreateInternalOptions = {},
): Promise<RunCreateResult> {
  assertValidTicketData(params.ticketData);
  if ('sourceProvenance' in params) throw new Error('Source provenance is gateway-owned');
  assertGatewayStorageAvailable();
  return useReviewWorkspaceStorage(() =>
    withTaskAdmission(params.taskFile, () =>
      withSourceCreationPlan(params, options, (plan, seal, runId) =>
        runCreateWithSources(
          params,
          emit,
          { ...options, sourceCreationSeal: seal, sourceCreationRunId: runId },
          plan,
        ),
      ),
    ),
  );
}

export interface RunCreationPlan {
  params: RunCreateParams;
  workflowExecution: Awaited<ReturnType<typeof resolveDirectWorkflowDefaults>>['execution'];
  reviewQa: ReviewQaDispatchSelection | undefined;
  qaAfterReview: ReturnType<typeof captureQaAfterReview> | undefined;
  directReviewPublication: ReturnType<typeof captureDirectReviewPublication> | undefined;
  executionTemplateSnapshot: ExecutionTemplateReference | undefined;
  skillsSourceOverride?: RunSkillsSourceOverride;
  workspaceAdmission: ReviewWorkspaceAdmission | undefined;
  staticReviewOwner: StaticReviewOwner | undefined;
}

/**
 * An existing task file skips write-task, so create never renders CHECKLIST.md.
 * Refuse before the run is stored. Find-slot and prepare have not started.
 */
async function assertTaskChecklist(taskFile: string): Promise<void> {
  const checklist = path.join(path.dirname(taskFile), EXECUTION_CHECKLIST_DOCUMENT);
  try {
    await access(checklist, constants.R_OK);
    if ((await stat(checklist)).isFile()) return;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES') throw error;
  }
  throw new Error(
    `Task dir has no CHECKLIST.md: ${checklist}. Use --ticket with --execution-template, or provide CHECKLIST.md.`,
  );
}

/** One config-derived planner serves creation and queued source revalidation. */
export async function planRunCreation(
  params: RunCreateParams,
  options: RunCreateInternalOptions = {},
): Promise<RunCreationPlan> {
  if (params.taskFile !== undefined && !path.isAbsolute(params.taskFile)) {
    throw new Error(
      'taskFile must be an absolute path resolved by the caller. Upgrade the Farmslot CLI on every node, then upgrade the gateway; older CLIs send relative task paths. Retry with the upgraded CLI or supply an absolute taskFile through RPC.',
    );
  }
  if (params.taskFile !== undefined) {
    try {
      await access(params.taskFile, constants.R_OK);
      if (!(await stat(params.taskFile)).isFile()) throw new Error('Task path is not a file');
    } catch (error) {
      throw new Error(
        `taskFile is not a readable file on the gateway: ${params.taskFile}. Make the task available on the gateway filesystem before creating the run.`,
        { cause: error },
      );
    }
    await assertTaskChecklist(params.taskFile);
  }
  const proof = params.engineState?.evalExperiment?.blind?.proof;
  if (
    proof &&
    (!isEvalProofInput(proof) ||
      params.flowType !== 'qa' ||
      params.lane !== 'comparison' ||
      params.completionPolicy !== 'artifact-only')
  )
    throw new Error('Proof eval metadata requires a valid artifact-only comparison QA run.');
  // Gateway-internal — clients must not forge HEAD verification.
  delete params.startRefSkipPrepareVerified;
  if ('expectedQa' in params)
    throw new Error('QA admission expectations cannot be supplied in run parameters');
  if ('workflowExecution' in params)
    throw new Error('Workflow execution snapshots cannot be supplied in run parameters');
  if ('reviewPublication' in params || 'directReviewPublication' in params)
    throw new Error('Publication authority cannot be supplied in run parameters');
  if (params.engineState?.publishGate?.humanPublicationAdoption)
    throw new Error('Human publication adoption receipts are gateway-owned');
  if ('qaAfterReview' in params)
    throw new Error('Automatic QA snapshots cannot be supplied in run parameters');
  if (params.reviewSequence) assertReviewSequence(params.reviewSequence, { maxRows: 5 });
  assertPrimaryReviewContext(params);
  if (params.reviewPolicy) assertReviewPolicy(params.reviewPolicy);
  if (params.reviewSequenceContext) {
    const context = parseReviewRequestContext(
      params.reviewSequenceContext,
      params.reviewSequence?.length ?? 0,
    );
    if (context.freshChain)
      throw new Error('A fresh review chain applies only to a new review-pr request');
  }
  if (params.reviewSequence)
    assertWarmReviewContext(params.reviewSequence, params.reviewSequenceContext);

  // Normalize ticketOrPr: extract key from Jira/GitHub URLs, then validate the
  // shape fits the requested flow so we fail fast before slot allocation instead
  // of crashing deep in the write-task step with a cryptic "Invalid PR ref".
  if (!params.project) throw new Error('Missing required field: project');
  if (params.harnessProfile !== undefined) {
    assertSupportedRunnerSpelling(params.runner);
    const requestedHarness = resolveRequestedHarnessProfile(params.runner, params.harnessProfile);
    if (requestedHarness && !params.runner?.trim()) {
      params = { ...params, runner: requestedHarness.runner };
    }
  }
  params.ticketOrPr = normalizeTicketRef(params.ticketOrPr);

  // Load project config once — used for PR-ref resolution and safety-tier default.
  const projectConfig = await loadProjectConfig(params.project);
  if (currentProjectSources() && params.runner !== 'none') {
    const { resolveWorkerDispatchPrompt } = await import('../runners/worker-prompt.js');
    try {
      await resolveWorkerDispatchPrompt(params.project, { taskFile: params.taskFile ?? 'TASK.md' });
    } catch (error) {
      throw new SourceAdmissionRefusal((error as Error).message, { cause: error });
    }
  }
  // Resolve PR references before selecting static workspace placement.
  if (PR_BOUND_FLOW_TYPES.has(params.flowType))
    params.ticketOrPr = await resolvePrBoundTicketRef(
      params.ticketOrPr,
      params.flowType,
      async () => projectConfig?.ci?.repo,
    );
  // Rule, submission and repair work (prWork) never delegates authorship.
  const reviewOwner = () =>
    resolveStaticReviewOwner(options.prWork ? undefined : options.reviewDelegation);
  const staticReviewOwner =
    params.flowType === 'review-pr' && params.reviewValidationDepth !== 'full-live'
      ? reviewOwner()
      : undefined;
  const workflowDefaults = await resolveDirectWorkflowDefaults(params, projectConfig, {
    purpose: options.sourcePlanningPurpose ?? 'run',
    execution: options.workflowExecution,
    excludingRunId: options.replanningRunId,
    ...(staticReviewOwner ? { ownerId: staticReviewOwner.ownerId } : {}),
  });
  params = workflowDefaults.params;
  if (
    (params.publishReview === true || params.reviewTeamId) &&
    (params.flowType !== 'review-pr' || params.reviewValidationDepth === 'full-live')
  )
    throw new Error('Publication flags require static review-pr');
  const publicationOwner = options.prWork ? undefined : staticReviewOwner?.ownerId;
  const directPublication = publicationOwner
    ? captureDirectReviewPublication(params, projectConfig, publicationOwner)
    : undefined;

  const reviewQa = workflowDefaults.reviewQa;
  if (reviewQa && options.reviewQaContract)
    reviewQa.contract = structuredClone(options.reviewQaContract);
  const initialContext = params.ticketOrPr;
  assertReviewWorkspacePlacement(params);
  let workspaceAdmission: ReviewWorkspaceAdmission | undefined;
  if (params.reviewWorkspaceTarget) {
    if (!params.runner || !params.model)
      throw new GatewayMethodError(
        'REVIEW_WORKSPACE_NEEDS_CONFIGURATION',
        'Workspace Review requires an explicit runner and model',
      );
    workspaceAdmission =
      workflowDefaults.admission ??
      (await inspectReviewWorkspaceTarget(
        {
          project: params.project,
          machine: params.reviewWorkspaceTarget.machine,
          runner: params.runner,
          model: params.model,
          effort: params.effort,
          transport: params.transport,
          nativeProfile: params.nativeProfile,
          domain: params.domain,
        },
        reviewOwner().ownerId,
        options.replanningRunId,
      ));
    params.executionTemplateId =
      params.executionTemplateId ?? workspaceAdmission.project.staticReview!.templateId;
    if (params.executionTemplateId !== workspaceAdmission.project.staticReview!.templateId)
      throw new GatewayMethodError(
        'REVIEW_WORKSPACE_NEEDS_CONFIGURATION',
        'Select the configured static-review template',
      );
    params.completionPolicy = 'artifact-only';
  }
  const pipelineReviewError = pipelineReviewPolicyError(params);
  if (pipelineReviewError) throw new Error(pipelineReviewError);
  const devInteractiveProfile = interactiveDevProfileFor(params);
  if (devInteractiveProfile) params.devInteractiveProfile = devInteractiveProfile;

  // Safety-tier resolution (ADR-023 §3): explicit dispatch param > project
  // policy > runner intrinsic fallback. Applied before createRun so the run
  // persists the resolved tier and chained runs inherit it.
  params.safetyTier = resolveCreateSafetyTier(params.safetyTier, projectConfig?.defaultSafetyTier);

  await normalizeRunCreateMode(params, projectConfig);
  if (!projectConfig?.executionTemplates && params.executionTemplateId) {
    throw new Error(
      'executionTemplateId is only valid for a project with execution_templates configured.',
    );
  }
  if (projectConfig?.executionTemplates && params.taskTemplate) {
    throw new Error(
      'Configured execution-template projects require executionTemplateId, not taskTemplate.',
    );
  }
  const skillsOverrideInput = normalizeSkillsSourceOverrideInput(params);
  if (params.taskFile !== undefined && skillsOverrideInput) {
    throw new Error(
      'skillsSourceOverride cannot be combined with a pre-authored taskFile: authored and retained tasks skip write-task and cannot stamp per-run Skills override provenance into both handoff records.',
    );
  }
  let skillsSourceOverride: RunSkillsSourceOverride | undefined;
  let loadedSlotVars: Awaited<ReturnType<typeof loadSlotVars>> | undefined;
  if (options.expectedSkillsSourceOverride) {
    if (!skillsOverrideInput) {
      throw new Error(
        'Skills source override disappeared during source revalidation; refusing replan fail-closed.',
      );
    }
    skillsSourceOverride = await verifyResolvedSkillsSourceOverride(
      options.expectedSkillsSourceOverride,
    );
    if (params.slotId) {
      loadedSlotVars = await loadSlotVars(params.slotId);
    }
  } else if (skillsOverrideInput) {
    if (params.slotId) loadedSlotVars = await loadSlotVars(params.slotId);
    skillsSourceOverride = await resolveSkillsSourceOverrideForPlacement(skillsOverrideInput, {
      project: params.project,
      allowedSlots: params.allowedSlots,
      slotVars: loadedSlotVars,
    });
  }
  if (skillsSourceOverride) {
    if (loadedSlotVars) {
      assertSkillsOverrideSlotHostCompatible(loadedSlotVars, skillsSourceOverride);
      await assertSkillsOverrideDisjointFromSlotRepo(
        loadedSlotVars.remoteRepo,
        skillsSourceOverride,
      );
    } else if (!params.slotId && options.expectedSkillsSourceOverride) {
      const { hasProjectSlots, localSlotIds } = await localSkillsOverrideAllowedSlots(
        params.project,
        params.allowedSlots,
      );
      if (hasProjectSlots && localSlotIds.length === 0) {
        throw new Error(
          `Local skillsSourceOverride (${skillsSourceOverride.resolvedPath}) requires a slot on the gateway host, but project "${params.project}" has no eligible local slots.`,
        );
      }
    }
  }
  let executionTemplateSnapshot: Run['executionTemplate'];
  if (
    workspaceAdmission &&
    !configuresReviewSkill(workspaceAdmission.project.staticReview?.support, params.domain)
  ) {
    executionTemplateSnapshot = await resolveWorkspaceReviewTemplate({
      project: params.project,
      pool: workspaceAdmission.pool,
      mode: params.mode ?? 'autonomous',
      domain: params.domain,
      executionTemplateId: params.executionTemplateId,
    });
  }
  if (projectConfig?.executionTemplates && params.slotId) {
    const [projectVars, slotVars] = await Promise.all([
      loadProjectVars(params.project),
      loadedSlotVars ? Promise.resolve(loadedSlotVars) : loadSlotVars(params.slotId),
    ]);
    executionTemplateSnapshot = (
      await resolveConfiguredExecutionTemplateForRunSlot(projectVars, slotVars, {
        flowType: params.flowType,
        mode: params.mode,
        domain: params.domain,
        executionTemplateId: params.executionTemplateId,
        candidateTemplate: params.engineState?.evalExperiment?.candidateTemplate,
        skillsSourceOverride,
      })
    ).reference;
  }
  assertExpectedExecutionTemplate(executionTemplateSnapshot, options.expectedExecutionTemplate);

  const { lane, variant } = normalizeRunClassification(params);
  params.lane = lane;
  params.variant = variant ?? undefined;

  let normalizedTaskTemplate: RunCreateParams['taskTemplate'];
  const shouldResolveImplicitInteractiveTemplate =
    params.mode === 'interactive' &&
    (params.flowType === 'dev' || params.flowType === 'pr-complete');
  if (
    !projectConfig?.executionTemplates &&
    (params.taskTemplate || shouldResolveImplicitInteractiveTemplate)
  ) {
    const projectVars = await loadProjectVars(params.project);
    const selectedTemplate = await resolveWorkerTemplateSelectionForRun(
      projectVars,
      params.flowType,
      params.mode,
      params.taskTemplate,
      params.domain,
    ).catch((err) => {
      if (
        !params.taskTemplate &&
        params.flowType === 'pr-complete' &&
        params.mode === 'interactive' &&
        /Worker template not found/.test((err as Error).message)
      ) {
        return null;
      }
      throw err;
    });
    if (
      selectedTemplate &&
      (params.taskTemplate ||
        selectedTemplate.selectionSource === 'implicit-interactive-dev' ||
        selectedTemplate.selectionSource === 'implicit-interactive-pr-complete')
    ) {
      normalizedTaskTemplate = {
        fileName: selectedTemplate.fileName,
        variant: selectedTemplate.variant,
      };
    }
  }

  if (params.flowType === 'qa') {
    validateTicketRef(params.ticketOrPr, params.flowType);
    if (!parseGitHubRef(params.ticketOrPr))
      params.ticketData = buildManualTicketData(
        params.initialContext ?? params.ticketOrPr,
        params.ticketData,
      );
    else
      assertTicketRefMatchesProjectRepo(params.ticketOrPr, params.project, projectConfig?.ci?.repo);
  } else if (!isInternalArtifactOnlyEvalTicket(params)) {
    if (
      params.flowType === 'dev' &&
      params.mode === 'interactive' &&
      !isManualBacklogRef(params.ticketOrPr) &&
      !isValidTicketForFlow(params.ticketOrPr, params.flowType)
    ) {
      params.initialContext = params.initialContext || initialContext;
      params.ticketData = buildManualTicketData(initialContext, params.ticketData);
      params.ticketOrPr = buildLocalDevRef(initialContext);
      params.familyRootTicketOrPr = params.familyRootTicketOrPr ?? params.ticketOrPr;
    } else if (
      params.ticketData?.source === 'manual' &&
      isManualBacklogRef(params.ticketOrPr) &&
      !PR_BOUND_FLOW_TYPES.has(params.flowType) &&
      isValidManualBacklogRunHandoff(
        (params as RunCreateParams & { backlogItemId?: string }).backlogItemId,
        params.ticketOrPr,
        params.project,
      )
    ) {
      params.familyRootTicketOrPr = params.familyRootTicketOrPr ?? params.ticketOrPr;
    } else {
      if (!PR_BOUND_FLOW_TYPES.has(params.flowType))
        validateTicketRef(params.ticketOrPr, params.flowType);
      assertTicketRefMatchesProjectRepo(params.ticketOrPr, params.project, projectConfig?.ci?.repo);
    }
  }

  assertSupportedRunnerSpelling(params.runner);
  const normalizedRunner = params.runner ? normalizeRunner(params.runner) : undefined;
  assertScriptedRunnerConfig({
    runner: normalizedRunner,
    scripted: params.scripted,
    projectName: params.project,
    projectConfig,
  });

  // Runner+model compat. Codex on a ChatGPT account rejects Anthropic model
  // names with HTTP 400; the symmetric mismatch will bite Claude eventually
  // too. Throwing here means the caller (UI dispatch wizard, CLI, replay)
  // gets a clear synchronous error instead of a worker that fails on first
  // request. We deliberately do NOT auto-rewrite the model — silent rewrites
  // mask the bug class where the picker UI sends a bad combo.
  if (params.runner && params.model && !runnerSupportsModel(params.runner, params.model)) {
    throw new Error(
      `runner '${params.runner}' does not support model '${params.model}' — ` +
        `pick a compatible model in the dispatch UI or fix the call site.`,
    );
  }
  if (normalizedRunner) {
    const strictModel = resolveStrictAccountDispatchModel(normalizedRunner, params.model, {
      hasNativeProfile: Boolean(params.nativeProfile),
    });
    if (strictModel && (!params.model || params.model === 'unknown')) {
      params = { ...params, model: strictModel };
    }
  }
  // Auto-link follow-up flows to the prior fix-bug/dev/feature run on the same
  // PR/ticket so materializeInheritedContext can copy artifacts (notably
  // recipe.json — see family-context.ts FAMILY_ARTIFACT_SPECS). UI dispatches
  // never set parentRunId explicitly; without this lookup, every UI-dispatched
  // pr-complete starts an orphan family with HAS_RECIPE=no and the worker
  // falls back to the perps smoke fallback even when a tested recipe exists.
  // Only lineage fields are inherited — lane/variant stay as the caller set
  // them so explicit comparison-lane dispatches keep their classification.
  if (isFollowUpFlow(params.flowType) && !params.parentRunId) {
    const prMatch = params.ticketOrPr.match(/#(\d+)$/);
    const prNumber = prMatch ? parseInt(prMatch[1], 10) : null;
    const fleet = params.branch ? null : await loadFleetStatus();
    const resolvedFollowUpBranch =
      params.branch ??
      (await resolveDispatchTargetBranch(
        {
          project: params.project,
          flowType: params.flowType,
          ticketOrPr: params.ticketOrPr,
          targetBranch: params.branch,
        },
        { fleetSlots: fleet?.slots, logPrefix: 'run-create' },
      ));
    if (!params.branch && resolvedFollowUpBranch) params.branch = resolvedFollowUpBranch;
    const parent = findFollowUpParentRun(getAllRuns(), {
      ticketOrPr: params.ticketOrPr,
      prNumber,
      branch: resolvedFollowUpBranch,
      project: params.project,
    });
    if (parent) {
      Object.assign(params, buildFollowUpLineage(parent));
      console.log(
        `[run-create] auto-linked ${params.flowType} to parent ${parent.id.slice(0, 8)} (${parent.flowType}) on ${params.ticketOrPr}`,
      );
    }
  }

  applyComparisonBranchPolicy(params);

  let startRefSkipPrepareVerified = false;
  if (params.startRef?.trim() && params.skipPrepare) {
    await assertStartRefSkipPrepareEligible(params);
    startRefSkipPrepareVerified = true;
  }

  // Guard: reject if there's already an active run for the same ticket
  const { runs: existing } = listRuns({ active: true });
  assertDuplicateRunAllowed(
    params,
    existing.filter((run) => run.id !== options.replanningRunId),
  );

  // Branch-affinity nudge guardrail: nudgeReuse only makes sense when the operator already
  // picked the busy slot in the dispatch wizard. Without slotId the engine has nothing to
  // bind and would silently fall through to fresh-slot scoring — surface the misuse loudly
  // so the wizard / CLI can fix the call site instead of producing a confusing run record.
  if (params.nudgeReuse && !params.slotId) {
    throw new Error(
      'nudgeReuse requires slotId — pick the busy branch-matched slot in the wizard before requesting a nudge',
    );
  }
  if (params.nudgeReuse && !PR_BOUND_FLOW_TYPES.has(params.flowType)) {
    throw new Error(
      `nudgeReuse only supports PR-bound flows (${[...PR_BOUND_FLOW_TYPES].join(', ')}); got ${params.flowType}`,
    );
  }
  // Fresh replacement always requires an explicit slot pin. The selected row
  // may be a PR branch-affinity worker or an unowned warm runner on any flow.
  if (params.freshReuse && !params.slotId) {
    throw new Error(
      'freshReuse requires slotId — pick a replaceable warm or branch-matched slot before requesting fresh dispatch',
    );
  }
  if (params.nudgeReuse && params.freshReuse) {
    throw new Error('nudgeReuse and freshReuse are mutually exclusive — pick one mode');
  }

  const createParams = {
    ...(normalizedTaskTemplate ? { ...params, taskTemplate: normalizedTaskTemplate } : params),
    ...(startRefSkipPrepareVerified ? { startRefSkipPrepareVerified: true as const } : {}),
  };
  // Last ownership check at the durable create boundary (after all awaits above).
  if (options.beforeCreateAsync) await options.beforeCreateAsync();
  if (workspaceAdmission && params.reviewWorkspaceTarget) {
    workspaceAdmission = await inspectReviewWorkspaceTarget(
      {
        project: params.project,
        machine: params.reviewWorkspaceTarget.machine,
        runner: params.runner!,
        model: params.model!,
        effort: params.effort,
        transport: params.transport,
        nativeProfile: params.nativeProfile,
        domain: params.domain,
      },
      reviewOwner().ownerId,
      options.replanningRunId,
    );
  }
  if (publicationOwner) {
    const currentPublication = captureDirectReviewPublication(
      params,
      await loadProjectConfig(params.project),
      publicationOwner,
    );
    if (!isDeepStrictEqual(currentPublication, directPublication))
      throw new Error('Publication policy changed during admission; create the run again');
  }
  const qaAfterReview =
    params.flowType === 'review-pr' && projectConfig?.qa?.after_review?.enabled
      ? captureQaAfterReview(
          projectConfig.qa,
          resolvePRWorkflowDefaults({ workflow: 'qa', farm: projectConfig.workflowDefaults }),
        )
      : undefined;
  return {
    params: createParams,
    workflowExecution: options.workflowExecution ?? workflowDefaults.execution,
    reviewQa,
    qaAfterReview,
    directReviewPublication: directPublication,
    executionTemplateSnapshot,
    skillsSourceOverride,
    workspaceAdmission,
    staticReviewOwner,
  };
}

async function runCreateWithSources(
  params: RunCreateParams,
  emit: Emit,
  options: RunCreateInternalOptions,
  preparedPlan?: RunCreationPlan,
): Promise<RunCreateResult> {
  const dispatchRequest = captureRunCreationRequest(options.sourceCallerRequest ?? params);
  const expectedQa = options.expectedQa ? structuredClone(options.expectedQa) : undefined;
  const plan = preparedPlan ?? (await planRunCreation(params, options));
  params = { ...plan.params, ...(preparedPlan ? { slotId: params.slotId } : {}) };
  // Read once, after the planner's local checks; the planner also runs per
  // candidate slot and on source replans.
  const ticketData = await jiraTicketDataForCreate(params);
  if (ticketData !== params.ticketData) params = { ...params, ticketData };
  const createRecord = (): Run => {
    options.beforeCreate?.();
    // The ticket read awaited after the planner's duplicate check.
    assertDuplicateRunAllowed(params, listRuns({ active: true }).runs);
    if (plan.workspaceAdmission) assertReviewWorkspaceAdmitted(plan.workspaceAdmission);
    assertExpectedQaSelection(plan.reviewQa, expectedQa);
    // Defer background persist on the claim handoff path so the Run file cannot
    // appear on disk before durableStamp writes the queue runId (restart would
    // otherwise redispatch an unstamped row while the Run already exists).
    let run = createRun(params, {
      runId: options.sourceCreationRunId,
      dispatchRequest,
      deferBackgroundPersist: Boolean(options.awaitPersist),
      workflowExecution: plan.workflowExecution,
      reviewQa: plan.reviewQa,
      qaAfterReview: plan.qaAfterReview,
      directReviewPublication: plan.directReviewPublication,
      ...(plan.skillsSourceOverride ? { skillsSourceOverride: plan.skillsSourceOverride } : {}),
      ...(plan.staticReviewOwner?.requester
        ? { delegatedReviewOwner: plan.staticReviewOwner.ownerId }
        : {}),
    });
    if (run.sourcePlan && options.sourceCallerRequest) {
      run.slotId = options.sourceCallerRequest.slotId ?? null;
    }
    // Apply the resolved execution-template snapshot before the first durable
    // handoff write so a crash cannot leave a stamped Run without the queue-time
    // template hash (find-slot would then accept a later template change).
    // On the awaitPersist path, mutate in-memory only — do not use updateRun,
    // which schedules a background persist that can land before the queue stamp.
    if (plan.executionTemplateSnapshot) {
      if (options.awaitPersist) {
        run.executionTemplate = plan.executionTemplateSnapshot;
        run.updatedAt = new Date().toISOString();
      } else {
        run = updateRun(run.id, { executionTemplate: plan.executionTemplateSnapshot });
      }
    }
    // Stamp runId / handoff marker before any await so concurrent reclaim sees
    // that create already succeeded (claim re-validation alone is not enough).
    options.afterCreateSync?.(run);
    return run;
  };
  let run = options.sourceCreationSeal
    ? await options.sourceCreationSeal(createRecord)
    : createRecord();
  if (options.awaitPersist) {
    // Durable queue stamp before run file: crash between these two still leaves
    // a stamped row that restart drops against the Run (live or terminal).
    await options.durableStamp?.(run);
    // Queue claim handoff: ensure the run file (including template snapshot) is
    // on disk before the caller drops the queue row.
    await persistRunNow(run, 'create-queue-handoff');
  }
  if (options.sourceCreationRunId) {
    if (!options.awaitPersist) await persistRunNow(run, 'source-selected-create');
    const { completeRunSourceCreation } = await import('../sources/runtime.js');
    await completeRunSourceCreation(run.id);
  }
  // Soft-link AFTER durable queue handoff so backlog mutation/persist cannot
  // sit between afterCreateSync and durableStamp (crash would leave the queue
  // row's runId in memory only). Queue-claimed creates already pass
  // backlogItemId and link via markBacklogRunStarted — skip those.
  // On awaitPersist a second run-file write stamps backlogItemId after handoff.
  if (!params.backlogItemId) {
    const link = await linkDirectRunToMatchingBacklog(run);
    if (link.action === 'linked') {
      const existingContext = run.engineState?.interactiveDev?.initialContext?.trim();
      const backlogContext = link.initialContext.trim();
      const initialContext = existingContext?.includes(backlogContext)
        ? existingContext
        : existingContext && backlogContext.includes(existingContext)
          ? backlogContext
          : [backlogContext, existingContext].filter(Boolean).join('\n\n');
      const linkedState: Pick<Run, 'backlogItemId' | 'engineState'> = {
        backlogItemId: link.itemId,
        engineState: {
          ...run.engineState,
          interactiveDev: {
            ...run.engineState?.interactiveDev,
            ...(initialContext ? { initialContext } : {}),
          },
        },
      };
      if (options.awaitPersist) {
        Object.assign(run, linkedState);
        run.updatedAt = new Date().toISOString();
        // A read since creation can share this millisecond: advance the revision as updateRun does.
        publishRunResources(captureRunResources(run));
        await persistRunNow(run, 'create-soft-link');
      } else {
        run = updateRun(run.id, linkedState);
      }
    }
  }
  // The pipeline refreshes links only when it fetches the ticket itself, so a
  // ticket the caller supplied would otherwise show no link until completion.
  await refreshRunLinks(run.id);
  run = getRun(run.id) ?? run;
  // Set runtime flags (not persisted)
  if (params.skipPrepare) {
    setRunFlags(run.id, { skipPrepare: true });
  }
  if (params.nudgeReuse) {
    // nudgeReuse implies skipPrepare — the worker is mid-task with deps + branch already
    // loaded. Setting both flags keeps the run-engine's existing skipPrepare branch in
    // PREPARE happy and lets DISPATCH route through nudgeDispatch instead of dispatchExecute.
    setRunFlags(run.id, { nudgeReuse: true, skipPrepare: true });
  }
  if (params.freshReuse) {
    // freshReuse does NOT imply skipPrepare — the whole point is "kill the prior worker,
    // then run a normal PREPARE". FIND_SLOT honors the flag by tearing down the prior
    // worker (terminalize prior Run + kill the runner process) BEFORE PREPARE runs, so the
    // worktree is quiescent when git reset / dependency install begin.
    setRunFlags(run.id, { freshReuse: true });
  }
  emit(Events.RUN_CREATED, { run });
  if (
    process.env.NODE_TEST_CONTEXT === '1' &&
    process.env.FARMSLOT_DISABLE_RUN_ENGINE_START === '1'
  ) {
    return { run };
  }
  // Fire-and-forget: engine drives the run through its lifecycle
  startRun(run.id).catch((err) => {
    console.error(`[run-engine] run ${run.id.slice(0, 8)} failed: ${(err as Error).message}`);
  });
  return { run };
}

function appendInteractiveDevAction(
  runId: string,
  params: RunInteractiveDevResolveParams,
  fallbackRun?: Run,
): Run['engineState'] {
  const run = getRun(runId) ?? fallbackRun;
  if (!run) throw new Error(`Run not found: ${runId}`);
  const record: DevInteractiveActionRecord = {
    action: params.action,
    source: 'operator',
    timestamp: new Date().toISOString(),
    ...(params.reason ? { reason: params.reason } : {}),
    ...(params.prRef ? { prRef: params.prRef } : {}),
  };
  return {
    ...run.engineState,
    interactiveDev: {
      ...run.engineState?.interactiveDev,
      profile:
        run.devInteractiveProfile ??
        run.engineState?.interactiveDev?.profile ??
        DEFAULT_DEV_INTERACTIVE_PROFILE,
      terminalActions: [...(run.engineState?.interactiveDev?.terminalActions ?? []), record],
    },
  };
}

function completeStepAsOperator(
  runId: string,
  stepName: string,
  detail: string,
  outputs: Record<string, unknown>,
): void {
  const run = getRun(runId);
  const step = run?.steps.find((s) => s.name === stepName);
  if (!step || step.status === 'done') return;
  updateRunStep(runId, stepName, {
    status: 'done',
    completedAt: new Date().toISOString(),
    detail,
    outputs,
  });
}

function skipStepAsOperator(runId: string, stepName: string, reason: string): void {
  const run = getRun(runId);
  const step = run?.steps.find((s) => s.name === stepName);
  if (!step || step.status === 'done' || step.status === 'skipped') return;
  updateRunStep(runId, stepName, {
    status: 'skipped',
    completedAt: new Date().toISOString(),
    detail: `Skipped: ${reason}`,
    outputs: { skipped: true, reason, source: 'operator' },
  });
}

async function releaseInteractiveDevSlot(run: Run): Promise<string> {
  if (!run.slotId) return 'none';
  const { releaseCompletedRunSlot } = await import('./run/lifecycle-control.js');
  return (await releaseCompletedRunSlot(run)).released ? 'released-keep-work' : 'kept-shared-slot';
}

function retainedInteractiveDevContexts(run: Run, slotDisposition: string): Run['agentContexts'] {
  return slotDisposition === 'kept-shared-slot' ||
    run.agentContexts?.some(
      (context) => context.nativeSession || context.nativeSessionHistory?.length,
    )
    ? run.agentContexts
    : [];
}

async function markInteractiveDevDoneWithoutPr(
  run: Run,
  params: RunInteractiveDevResolveParams,
  emit: Emit,
  handoff?: 'pr-complete',
): Promise<RunInteractiveDevResolveResult> {
  cancelRunEngine(run.id);
  bumpRunGeneration(run.id);
  const reason = params.reason?.trim() || 'operator marked interactive dev done without PR';
  completeStepAsOperator(run.id, 'monitor', reason, { operatorAction: params.action, reason });
  if (handoff) {
    for (const stepName of ['review', 'human-gate', 'finalize', 'ci-watch']) {
      completeStepAsOperator(run.id, stepName, reason, {
        operatorAction: params.action,
        reason,
        source: 'operator',
        handoff,
      });
    }
  } else {
    for (const stepName of ['review', 'human-gate', 'finalize', 'ci-watch']) {
      skipStepAsOperator(run.id, stepName, 'operator-completed-without-pr');
    }
  }
  const slotDisposition = await releaseInteractiveDevSlot(run);
  const current = getRun(run.id) ?? run;
  const updated = updateRun(run.id, {
    status: 'done',
    completedAt: new Date().toISOString(),
    error: undefined,
    metrics: { ...current.metrics, outcome: 'success' },
    agentContexts: retainedInteractiveDevContexts(current, slotDisposition),
    engineState: appendInteractiveDevAction(run.id, params, current),
  });
  completeStepAsOperator(run.id, 'complete', reason, {
    operatorAction: params.action,
    prNumber: getRun(run.id)?.prNumber ?? current.prNumber ?? null,
    source: 'operator',
    slotDisposition,
    handoff: handoff ?? 'none',
  });
  const finalRun = getRun(run.id) ?? updated;
  emit(Events.RUN_UPDATED, { run: finalRun });
  return { ok: true, run: finalRun };
}

async function resolveInteractiveDevPrRef(
  run: Run,
  prRef: string,
): Promise<{ ref: string; number: number }> {
  const ciRepo = await loadProjectCiRepo(run.project);
  if (!ciRepo) throw new Error('no ci.repo configured');
  const ref = await resolvePrRef(prRef, ciRepo);
  const parsed = parseGitHubRef(ref);
  if (!parsed || !Number.isFinite(parsed.number)) {
    throw new Error(`invalid PR ref: ${prRef}`);
  }
  return { ref, number: parsed.number };
}

async function loadProjectCiRepo(project: string): Promise<string | null> {
  const pv = await loadProjectVars(project).catch(() => null);
  return pv ? getProjectField(pv.projectJson, 'ci.repo') || null : null;
}

async function linkInteractiveDevPrAndStartCiWatch(
  run: Run,
  params: RunInteractiveDevResolveParams & { prRef: string },
  emit: Emit,
): Promise<RunInteractiveDevResolveResult> {
  const pr = await resolveInteractiveDevPrRef(run, params.prRef);
  // Stop any live engine loop before mutating steps; the replay below owns the
  // run from here on.
  cancelRunEngine(run.id);
  bumpRunGeneration(run.id);
  const { persistRunPrNumber } = await import('../integrations/pr-linkage.js');
  await persistRunPrNumber(run.id, pr.number);
  // Linking a PR is a publication decision: route the rest of the run through
  // the reviewed pipeline so COMPLETE packages the linked PR's work, the
  // publication ready gate rises and waits for operator approval, and agent
  // teardown stays where FINALIZE performs it — after the gate, never before.
  const engineState = appendInteractiveDevAction(run.id, params, run);
  updateRun(run.id, {
    devInteractiveProfile: 'reviewed',
    engineState: {
      ...engineState,
      interactiveDev: {
        ...engineState?.interactiveDev,
        profile: 'reviewed',
      },
    },
  });
  const reason =
    params.reason?.trim() || `Linked PR ${pr.ref}; resuming pipeline to the publication gate`;
  completeStepAsOperator(run.id, 'monitor', reason, {
    operatorAction: params.action,
    reason,
    prNumber: pr.number,
    source: 'operator',
  });
  // Self-review is an explicit operator skip on this path — the operator chose
  // CI watch over another review pass. Recorded as a settled step so the
  // engine resumes at COMPLETE instead of re-running the review.
  completeStepAsOperator(run.id, 'review', `Skipped: operator linked PR ${pr.ref}`, {
    skipped: true,
    reason: 'operator-linked-pr-resolution',
    source: 'operator',
    operatorAction: params.action,
  });
  const replay = await runReplayStep(
    { runId: run.id, stepName: 'complete', triggeredBy: 'operator' },
    emit,
  );
  return {
    ok: true,
    run: replay.run,
    prNumber: pr.number,
    reason: 'pipeline resumed; the publication gate must be approved before CI watch starts',
  };
}

export async function runInteractiveDevResolve(
  params: RunInteractiveDevResolveParams,
  emit: Emit,
): Promise<RunInteractiveDevResolveResult> {
  const run = getRun(params.runId);
  if (!run) throw new Error(`Run not found: ${params.runId}`);
  if (!isInteractiveDevRun(run)) {
    return { ok: false, run, reason: 'run is not an interactive dev run' };
  }
  if (isTerminalRunStatus(run.status)) {
    return { ok: false, run, reason: `run already terminal (${run.status})` };
  }

  if (params.action === 'abort') {
    updateRun(run.id, { engineState: appendInteractiveDevAction(run.id, params, run) });
    const cancelled = await runCancel({
      runId: run.id,
      reason: params.reason ?? 'Interactive dev aborted by operator',
    });
    // Spreading the whole result leaked `effects` outside this union, so the UI saw a
    // bare `ok: true` and ignored a partially applied abort. Carry the failures on the
    // union's existing `reason` field instead of widening the contract.
    const failed = failedRunCancelEffects(cancelled.effects);
    return {
      ok: true,
      run: cancelled.run,
      ...(failed.length
        ? {
            reason: `Aborted, but teardown was incomplete: ${failed
              .map((effect) => `${effect.name} (${effect.detail ?? 'failed'})`)
              .join('; ')}`,
          }
        : {}),
    };
  }

  if (params.action === 'done-no-pr') {
    return markInteractiveDevDoneWithoutPr(run, params, emit);
  }

  if (params.action === 'blocked' || params.action === 'failed') {
    cancelRunEngine(run.id);
    bumpRunGeneration(run.id);
    const isBlocked = params.action === 'blocked';
    const reason =
      params.reason?.trim() ||
      (isBlocked ? 'Interactive dev blocked by operator' : 'Interactive dev failed by operator');
    completeStepAsOperator(run.id, 'monitor', reason, { operatorAction: params.action, reason });
    const slotDisposition = isBlocked ? 'kept' : await releaseInteractiveDevSlot(run);
    const current = getRun(run.id) ?? run;
    const updated = updateRun(run.id, {
      status: isBlocked ? 'blocked' : 'failed',
      completedAt: isBlocked ? undefined : new Date().toISOString(),
      error: reason,
      metrics: { ...current.metrics, outcome: isBlocked ? 'partial' : 'failure' },
      ...(isBlocked
        ? {}
        : { agentContexts: retainedInteractiveDevContexts(current, slotDisposition) }),
      engineState: appendInteractiveDevAction(run.id, params, current),
    });
    emit(Events.RUN_UPDATED, { run: updated });
    return { ok: true, run: updated, reason: slotDisposition };
  }

  if (params.action === 'run-review') {
    const engineState = appendInteractiveDevAction(run.id, params, run);
    const updated = updateRun(run.id, {
      devInteractiveProfile: 'reviewed',
      engineState: {
        ...engineState,
        interactiveDev: {
          ...engineState?.interactiveDev,
          profile: 'reviewed',
        },
      },
    });
    await runReplayStep({ runId: run.id, stepName: 'review', triggeredBy: 'operator' }, emit);
    return { ok: true, run: getRun(run.id) ?? updated };
  }

  if (params.action === 'detect-pr-and-ci-watch') {
    const ciRepo = await loadProjectCiRepo(run.project);
    if (!ciRepo) return { ok: false, run, reason: 'no ci.repo configured', needsPr: true };
    const { findPRNumber } = await import('../integrations/pr-linkage.js');
    const prNumber = await findPRNumber(run, ciRepo);
    if (!prNumber) {
      return {
        ok: false,
        run: getRun(run.id) ?? run,
        reason: 'no PR found on branch',
        needsPr: true,
      };
    }
    return linkInteractiveDevPrAndStartCiWatch(
      run,
      { ...params, action: 'link-pr-and-ci-watch', prRef: String(prNumber) },
      emit,
    );
  }

  if (params.action === 'link-pr-and-ci-watch') {
    if (!params.prRef?.trim())
      return { ok: false, run, reason: 'prRef is required', needsPr: true };
    return linkInteractiveDevPrAndStartCiWatch(run, { ...params, prRef: params.prRef }, emit);
  }

  if (params.action === 'link-pr-and-pr-complete') {
    if (!params.prRef?.trim())
      return { ok: false, run, reason: 'prRef is required', needsPr: true };
    const pr = await resolveInteractiveDevPrRef(run, params.prRef);
    const { persistRunPrNumber } = await import('../integrations/pr-linkage.js');
    await persistRunPrNumber(run.id, pr.number);
    await markInteractiveDevDoneWithoutPr(
      run,
      { ...params, reason: params.reason ?? `Linked PR ${pr.ref} and chained PR complete` },
      emit,
      'pr-complete',
    );
    const child = await runCreate(
      {
        project: run.project,
        flowType: 'pr-complete',
        ticketOrPr: pr.ref,
        mode: 'interactive',
        runner: run.metrics.runner ?? undefined,
        model: run.metrics.model ?? undefined,
        effort: run.effort,
        safetyTier: run.safetyTier,
        app: run.app,
        branch: run.branch ?? undefined,
        parentRunId: run.id,
        familyId: run.familyId,
        familyRootTicketOrPr: run.familyRootTicketOrPr ?? run.ticketOrPr,
        prNumber: pr.number,
      },
      emit,
    );
    return { ok: true, run: getRun(run.id)!, prNumber: pr.number, chainedRunId: child.run.id };
  }

  return { ok: false, run, reason: `unsupported action: ${params.action}` };
}

export async function runRehydratePrNumber(
  params: RunRehydratePrNumberParams,
  emit: Emit,
): Promise<RunRehydratePrNumberResult> {
  const run = getRun(params.runId);
  if (!run) throw new Error(`Run not found: ${params.runId}`);
  if (isArtifactOnlyRun(run)) {
    return { ok: false, reason: 'artifact-only runs never link or rehydrate PR numbers' };
  }
  if (requiresPublicationApproval(run) && !isPublishedStatus(publicationStatusForRun(run))) {
    return {
      ok: false,
      reason: `publication status is ${publicationStatusForRun(run)}; human-approved publication is required before PR rehydrate`,
    };
  }
  if (run.prNumber && !params.prRef) {
    return { ok: false, reason: `already linked to PR #${run.prNumber}` };
  }
  const pv = await loadProjectVars(run.project).catch(() => null);
  const ciRepo: string | null = (pv?.projectJson as any)?.ci?.repo ?? null;
  if (!ciRepo) return { ok: false, reason: 'no ci.repo configured' };

  const { findPRNumber, persistRunPrNumber } = await import('../integrations/pr-linkage.js');
  let prNumber: number | null;
  if (params.prRef) {
    const resolved = await resolvePrRef(params.prRef, ciRepo);
    const parsed = parseGitHubRef(resolved);
    if (!parsed || !Number.isFinite(parsed.number)) {
      return { ok: false, reason: `invalid PR ref: ${params.prRef}` };
    }
    prNumber = parsed.number;
  } else {
    prNumber = await findPRNumber(run, ciRepo);
  }
  if (!prNumber) return { ok: false, reason: 'still no PR on branch' };

  // persistRunPrNumber already broadcasts RUN_UPDATED via the gateway's
  // shared broadcaster; no need to emit again from this handler.
  await persistRunPrNumber(params.runId, prNumber);

  // Replay CI_WATCH when the slot is either still ours OR free. Completion
  // calls resetSlot() which clears current_run_id even when keepWork=true, so
  // the common post-completion state is "slot free, no owner" — we must reclaim
  // it before replay. Skip replay only when another run has actually taken the
  // slot or the slot is actively busy with work.
  if (!run.slotId) {
    return {
      ok: true,
      prNumber,
      run: getRun(params.runId)!,
      reason: 'linked; no slotId to replay ci-watch',
    };
  }
  // Force-refresh: cachedFleet can lag the just-written .farm-status.json
  // when the operator clicks rescue seconds after completion. A stale
  // snapshot would report the slot as busy/owned even though resetSlot()
  // already flipped it to ready — the reclaim allowlist would then skip
  // ci-watch replay in the exact timing window this feature targets.
  const { loadFleetStatus } = await import('../fleet/state.js');
  const fleet = await loadFleetStatus(true);
  const slotStatus = fleet.slots.find((s) => s.slot === run.slotId);
  if (!slotStatus) {
    return {
      ok: true,
      prNumber,
      run: getRun(params.runId)!,
      reason: `linked; slot ${run.slotId} not found in fleet, skipping ci-watch replay`,
    };
  }
  // Reclaim allowlist: only replay ci-watch when the slot is in a state we
  // can safely take over. Replay path calls runReplayStep('ci-watch') which
  // flips lifecycle→preparing; doing that to a human-held (`manual`),
  // operator-excluded (`disabled`), actively-busy (`busy`), or
  // held-by-another-run slot would steal or revive it. Safe states:
  //   - `ready`  — completion's resetSlot left it idle and free.
  //   - `held`   — our own slot still in ci-watch/pr-watch (re-entry).
  const ownedByOther = slotStatus.currentRunId && slotStatus.currentRunId !== params.runId;
  const lifecycleReclaimable =
    slotStatus.lifecycle === 'ready' || (slotStatus.lifecycle === 'held' && !ownedByOther);
  if (!lifecycleReclaimable || ownedByOther) {
    return {
      ok: true,
      prNumber,
      run: getRun(params.runId)!,
      reason: `linked; slot ${run.slotId} not reclaimable (lifecycle=${slotStatus.lifecycle}, current_run_id=${slotStatus.currentRunId?.slice(0, 8) ?? '-'}), skipping ci-watch replay`,
    };
  }
  // Skip ci-watch replay for flows that don't include that step. review-pr's
  // FLOW_STEPS omits ci-watch entirely, so runReplayStep would throw
  // "Step not found: ci-watch" — the caller would still see ok:true but
  // monitoring never starts. Surface this as an explicit partial-success
  // reason instead.
  const { PipelineSteps: PS } = await import('@farmslot/protocol');
  const flowSteps = pipelineStepsForRun(run) ?? [];
  if (!flowSteps.includes(PS.CI_WATCH)) {
    return {
      ok: true,
      prNumber,
      run: getRun(params.runId)!,
      reason: `linked; flow '${run.flowType}' has no ci-watch step, nothing to replay`,
    };
  }
  // Reclaim: restore full slot identity so S.CI_WATCH's markSlotHeld writes a
  // coherent record AND any chained follow-up dispatch (pr-complete,
  // update-branch) passes evaluateSlotIdentityPolicy. Completion's resetSlot
  // clears family_id/lane/variant alongside current_run_id, so replaying
  // without them would break same-family reuse checks in dispatch.ts:480-483.
  if (slotStatus.currentRunId !== params.runId) {
    const { claimSlotStatusIf } = await import('../core/index.js');
    const {
      SLOT_CLAIM_REFUSED_CODE,
      slotClaimBlockedByHandoff,
      slotClaimBlockedByRelease,
      slotClaimBlockedByLiveOwner,
    } = await import('./dispatch/slot-scoring.js');
    const reclaim = await claimSlotStatusIf(
      run.slotId,
      // Exclusivity decided INSIDE the CAS — the fleet snapshot consulted
      // above can be stale by the time this write runs.
      (slot) =>
        slotClaimBlockedByRelease(slot) === null &&
        slotClaimBlockedByHandoff(slot, params.runId) === null &&
        slotClaimBlockedByLiveOwner(slot, params.runId, getRun) === null,
      {
        current_run_id: params.runId,
        current_flow_type: run.flowType || null,
        current_ticket_or_pr: run.ticketOrPr,
        current_family_id: run.familyId ?? null,
        current_lane: run.lane ?? null,
        current_variant: run.variant ?? null,
      },
    );
    if (!reclaim.claimed) {
      throw Object.assign(
        new Error(`Slot ${run.slotId} is mid-release; ci-watch replay cannot reclaim it`),
        { code: SLOT_CLAIM_REFUSED_CODE },
      );
    }
  }
  try {
    await runReplayStep({ runId: params.runId, stepName: 'ci-watch' }, emit);
  } catch (err) {
    console.warn(
      `[run] rehydrate prNumber succeeded but ci-watch replay failed: ${(err as Error).message}`,
    );
    return {
      ok: true,
      prNumber,
      run: getRun(params.runId)!,
      reason: `linked; ci-watch replay failed: ${(err as Error).message}`,
    };
  }
  return { ok: true, prNumber, run: getRun(params.runId)! };
}

/**
 * Refuses a stale publish approval. Returns the description approval will
 * publish when it differs from the reviewed package's, for the gate to show.
 */
async function assertReadyPublishResolveIsFresh(
  run: Run,
  decision: Run['decisions'][number],
  params: RunResolveDecisionParams,
  readLiveInputs = true,
): Promise<ReadyGatePayload['currentDescription']> {
  if (!isPublishApprovalAction(params.actionId)) return undefined;
  const payload = decision.payload as ReadyGatePayload | undefined;
  const prPackage: ReadyGatePrPackage | undefined =
    payload?.kind === 'ready' ? payload.prPackage : undefined;
  if (!prPackage) return undefined;

  const currentPackage = await readReadyGatePreparedPackage(run);
  if (!currentPackage) {
    throw packageChangedError(run.id, 'prepared package snapshot missing');
  }
  if (currentPackage.packageHash !== prPackage.packageHash) {
    throw packageChangedError(
      run.id,
      `visible package ${prPackage.packageHash} but current package is ${currentPackage.packageHash}`,
    );
  }
  const decisionWithSelection = { ...decision, selectionData: params.selectionData };
  verifyReadyGatePackageHash(currentPackage);
  validatePackageApprovalSelection(currentPackage, decisionWithSelection);
  if (params.actionId === APPROVE_PUBLISH_EVIDENCE_REFRESH_ACTION) {
    // The override restamps stale reviews later in executeReadyGate, so the
    // policy is not yet satisfied here. Gate the resolve on the override's
    // precondition instead: staleness must be evidence-only (HEAD unchanged).
    assertEvidenceRefreshOverrideAvailable(
      run.engineState?.publishGate?.reviews ?? [],
      currentPackage,
    );
  } else if (params.actionId === APPROVE_PUBLISH_SNAPSHOT_UNAVAILABLE_ACTION) {
    const reviewPolicy = currentPackage.reviewPolicy ?? publicationReviewPolicyForRun(run);
    assertUnavailableSnapshotOverrideAvailable(
      run.engineState?.publishGate?.reviews ?? [],
      currentPackage,
      reviewPolicy,
    );
  } else if (params.actionId !== APPROVE_PUBLISH_UNRESOLVED_ACTION) {
    assertPublicationReviewPolicySatisfied(run, currentPackage);
  }
  await verifyReadyGateSelectedEvidenceFiles(
    run,
    currentPackage,
    currentPackage.selectedEvidenceKeys ?? [],
  );
  if (!readLiveInputs) return undefined;
  const currentDescription = readyGateCurrentDescription(
    currentPackage,
    await assertReadyGatePackageInputsCurrent(run, currentPackage),
  );
  if (!currentPackage.headSha || !run.slotId) return currentDescription;

  let vars: Awaited<ReturnType<typeof loadSlotVars>>;
  try {
    vars = await loadSlotVars(run.slotId);
  } catch (error) {
    if (
      params.actionId === APPROVE_PUBLISH_SNAPSHOT_UNAVAILABLE_ACTION &&
      currentPackage.reviewSnapshot?.source === 'unavailable' &&
      error instanceof SlotConfigError &&
      error.code === 'SLOT_NOT_FOUND'
    ) {
      return currentDescription;
    }
    throw error;
  }
  const liveHead = (
    await execOnSlot(vars, `git -C ${shellQuote(vars.remoteRepo)} rev-parse HEAD 2>/dev/null`, {
      timeout: 15_000,
    })
  ).stdout.trim();
  assertLiveHeadMatchesPackage(run.id, currentPackage.headSha, liveHead);
  return currentDescription;
}

export async function runProbeWorkerSignal(
  params: RunProbeWorkerSignalParams,
): Promise<RunProbeWorkerSignalResult> {
  const run = getRun(params.runId);
  if (!run) throw new Error(`Run not found: ${params.runId}`);
  if (run.status === 'blocked') {
    const check = await blockedRunResumableSignal(run);
    return { ...check.probe, resumable: check.signal !== null };
  }
  const ctx = selectAgentContext(run, { role: primaryRoleForFlow(run.flowType) });
  return probeWorkerSignalForRun(params.runId, run.slotId, ctx);
}

/**
 * Guards the write in runResolveDecision after its awaits: whoever resolved
 * the decision during that window wins (notably an operator abort racing the
 * re-armed handoff auto-recovery). Reads the store fresh rather than trusting
 * the caller's reference. Exported for tests.
 */
export function assertDecisionStillUnresolved(runId: string, decisionId: string): void {
  const run = getRun(runId);
  const fresh = run?.decisions.find((d) => d.id === decisionId);
  if (!fresh || fresh.resolvedAt) throw new Error(`Decision already resolved`);
  assertCurrentGateDecision(run!, fresh);
}

/**
 * Why the resume that carries a gate action no engine waits for (after a gateway restart, the
 * re-presented gate has none) would not apply it, or undefined. The one owner of these
 * conditions: the resolve path refuses the action on a blocker before it commits, and the
 * deferred resume in continueResolvedRunDecision stops on the same one.
 */
function unwaitedGateActionBlocker(
  run: Run,
  decision: RunDecision,
  actionId: string,
): string | undefined {
  if (decision.type === 'engine_human_gate' && !isResumeCarriedHumanGateAction(actionId))
    return `a resumed gate does not apply ${actionId}`;
  // A review request the gate has not taken up yet also resumes a reconciling gate.
  const reviewRequest =
    run.status === 'reconciling' &&
    isHumanGateReviewRequestAction(actionId) &&
    typeof decision.context?.reviewRequestConsumedAt !== 'string';
  if (!reviewRequest && !['blocked', 'human-gating'].includes(run.status))
    return `the run is ${run.status}, not waiting at its gate`;
  // Other unwaited gate decisions are superseded by the resume; anything else keeps it blocked.
  const other = run.decisions.find(
    (d) =>
      d.id !== decision.id &&
      !d.resolvedAt &&
      !(isGateDecision(d) && !hasEngineDecisionWaiter(d.id)),
  );
  return other ? `the run also waits on its ${other.type} decision ${other.id}` : undefined;
}

/**
 * With more than one open gate decision, only the one an engine waits on takes a gate
 * action (the newest when no engine waits). An action on another would report ok and
 * then be dropped, so it is refused with the decision to act on instead.
 */
function assertCurrentGateDecision(run: Run, decision: RunDecision): void {
  if (!isGateDecision(decision)) return;
  const open = run.decisions.filter((d) => isGateDecision(d) && !d.resolvedAt);
  if (open.length <= 1) return;
  const current =
    [...open].reverse().find((d) => hasEngineDecisionWaiter(d.id)) ?? open[open.length - 1];
  if (current && current.id !== decision.id)
    throw new GatewayMethodError(
      'RUN_GATE_NOT_READY',
      `Gate decision ${decision.id} has been replaced by ${current.id}; act on the current gate.`,
    );
}

type TriageAssessmentPrice = NonNullable<NonNullable<AssessmentRecord['reservation']>['price']>;

export interface RunResolveDecisionDependencies {
  replayStep?: typeof runReplayStep;
  assertGatePrerequisites?: import('../run-engine/gate-prerequisites.js').GatePrerequisiteAssertion;
  probePublicationBase?: typeof import('../run-engine/branch-freshness.js').probeRunBaseFreshness;
  /** Supplied only by the authenticated ingress, never RPC parameters or background callers. */
  authorizeEvidenceAttestation?: (action?: string) => EvidenceAttestationApprover;
  /**
   * Gateway-owned attestation authorization receipt verified live during the
   * authenticated RPC call before enqueueing a deferred restore (ADR-075 Phase 2).
   * Supplied only by internal deferred-restore replay, never external RPC params.
   */
  deferredAttestationReceipt?: import('@farmslot/protocol').QueueVerifiedAttestationReceipt;
  triageSnapshot?: (
    runId: string,
    step: string,
    price: TriageAssessmentPrice,
  ) => Promise<
    Pick<Awaited<ReturnType<typeof admittedFailureSnapshot>>, 'snapshotHash' | 'sources'>
  >;
  resumeRun?: (runId: string) => Promise<void>;
  cancelRun?: (params: RunCancelParams) => Promise<unknown>;
  assertReviewLaunchAllowed?: typeof assertReviewLaunchStateForSlot;
  /**
   * ADR-054 `free-slot`: brings a run whose park freed its slot back before its
   * gate is answered. Injectable so the resolve path's own ordering — restore,
   * then consume — can be proved without standing up a real slot, runner, and
   * tmux session.
   */
  restoreGatePark?: (runId: string) => Promise<MachineParkGateRestoreResult>;
  /** ADR-075: injectable deferred-restore queue hook for busy-slot restores. */
  enqueueDeferredRestore?: (
    params: import('../backlog/dispatch-queue.js').EnqueueRestoreParams,
  ) => { id: string } | Promise<{ id: string }>;
  /** Send back admission; injectable so refusal-before-consumption can be proved. */
  admitVisualRepair?: typeof admitVisualRepair;
}

/**
 * ADR-054 `free-slot`: nothing may consume a decision while a park is in
 * flight. Resolving would drive the engine onward against a worker the park
 * stopped and a slot another run may already own.
 *
 * This is the fence for a park that is still HAPPENING — from the write-ahead
 * intent through the window where resources are stopping. A park that landed is
 * not refused here: {@link restoreGateParkForResolution} brings the run back
 * first, and by the time this runs again the record is settled. The fence lifts
 * for a park that settled without changing anything.
 */
function assertNotGateParked(runId: string, run: Run): void {
  if (!isGateParkInFlightOrFreed(run)) return;
  const code = isSlotFreedByPark(run)
    ? MachineParkEligibilityCodes.freedSlotRestoreRequired
    : MachineParkEligibilityCodes.gateParkInFlight;
  throw new GatewayMethodError(
    code,
    `Run ${runId} is gate-parked; its decisions cannot be resolved until it is restored`,
    { userAction: 'Restore the run into a slot before answering its gate, or cancel the run.' },
  );
}

/**
 * Bring a run whose park freed its slot back before its gate is answered.
 *
 * ADR-054: the operator answering the gate IS the restore trigger. The run's
 * worker is stopped and its slot belongs to whoever dispatch gave it to, so the
 * answer cannot be acted on until the slot is re-bound, the workspace is back,
 * and the persisted runner session has been reloaded with a structured
 * acknowledgement. Only then is the decision consumed.
 *
 * A refusal is not a failed run and not a lost answer: the record stays parked,
 * the decision stays pending with the typed reason durable on the record, and
 * the operator can answer again once the slot comes back — or cancel.
 */
/**
 * What the operator can actually DO about a refused gate-park restore.
 *
 * Each refusal has a different answer, and a single generic sentence sent every
 * operator down the same dead end. "Wait for the slot" is wrong advice when the
 * gateway already looked at every other slot on the machine and found none, and
 * it is wrong again when the runner simply cannot carry its session across
 * workspaces — no amount of waiting changes either.
 */
function gateParkRestoreUserAction(code: string, slotId: string): string {
  if (code === MachineParkEligibilityCodes.restoreSlotTaken) {
    return `Wait for ${slotId} to free up and answer the gate again, or cancel the run.`;
  }
  if (code === MachineParkEligibilityCodes.restoreNoRehomeTarget) {
    return `Free a slot on this machine — ${slotId} or any other in the same project — and answer the gate again, or cancel the run.`;
  }
  if (code === MachineParkEligibilityCodes.restoreRehomeSessionNotPortable) {
    return `This run's runner can only resume its session in ${slotId}, so wait for that slot to free up and answer the gate again, or cancel the run.`;
  }
  return 'Resolve the reported problem and answer the gate again, or cancel the run.';
}

type GateParkRestoreAttemptResult =
  | { kind: 'none' }
  | {
      kind: 'restored';
      gateParkRestore: NonNullable<RunResolveDecisionResult['gateParkRestore']>;
    }
  | {
      kind: 'queued';
      run: Run;
      queueItemId: string;
    };

async function restoreGateParkForResolution(
  params: RunResolveDecisionParams,
  run: Run,
  emit: Emit,
  dependencies: RunResolveDecisionDependencies,
  verifiedAttestationReceipt?: import('@farmslot/protocol').QueueVerifiedAttestationReceipt,
): Promise<GateParkRestoreAttemptResult> {
  const runId = params.runId;
  // Keyed on what the RESTORE still owes, not on whether the run currently
  // occupies its slot. A restore whose reload started the worker and then
  // failed to get an acknowledgement leaves an occupied slot and a running
  // process, and reading occupancy there skips the restore and consumes the
  // gate with no proof the worker ever came back.
  if (!needsGateParkRestore(run)) return { kind: 'none' };
  const restore = await (dependencies.restoreGatePark ?? defaultRestoreGatePark)(runId);
  if (!restore.ok) {
    const slotBusy =
      restore.code === MachineParkEligibilityCodes.restoreSlotTaken ||
      (restore.code === MachineParkEligibilityCodes.restoreNoRehomeTarget &&
        /sustained pressure/i.test(restore.reason));
    if (slotBusy) {
      const enqueue =
        dependencies.enqueueDeferredRestore ??
        (async (req: import('../backlog/dispatch-queue.js').EnqueueRestoreParams) => {
          const { enqueueRestore } = await import('../backlog/dispatch-queue.js');
          return enqueueRestore(req, currentSessionOriginator());
        });
      const queued = await enqueue({
        runId,
        project: run.project,
        machineId: run.park?.machine,
        slotId: run.park?.slotId ?? run.slotId ?? undefined,
        trigger: 'decision-resolved',
        pendingDecisionResolution: {
          decisionId: params.decisionId,
          actionId: params.actionId,
          ...(params.reason !== undefined ? { reason: params.reason } : {}),
          ...(params.evidenceAttestationReason !== undefined
            ? { evidenceAttestationReason: params.evidenceAttestationReason }
            : {}),
          ...(params.findingsDigest !== undefined ? { findingsDigest: params.findingsDigest } : {}),
          ...(params.selectionData ? { selectionData: structuredClone(params.selectionData) } : {}),
          ...(params.triageAssessmentId !== undefined
            ? { triageAssessmentId: params.triageAssessmentId }
            : {}),
          ...(params.resourcePosture !== undefined
            ? { resourcePosture: params.resourcePosture }
            : {}),
          ...(verifiedAttestationReceipt
            ? { verifiedAttestationReceipt: structuredClone(verifiedAttestationReceipt) }
            : {}),
        },
        autoDispatch: false,
      });
      const current = getRun(runId) ?? run;
      const updated = current.park
        ? updateRun(runId, {
            park: {
              ...current.park,
              restorePending: true,
              restoreQueueItemId: queued.id,
              restoreTrigger: 'decision-resolved',
              updatedAt: new Date().toISOString(),
            },
          })
        : current;
      await persistRunNow(updated, 'deferred-restore-queued');
      emit(Events.RUN_UPDATED, { run: updated });
      return { kind: 'queued', run: updated, queueItemId: queued.id };
    }
    throw new GatewayMethodError(
      restore.code,
      `Run ${runId} could not be restored into slot ${restore.slotId}: ${restore.reason}`,
      { userAction: gateParkRestoreUserAction(restore.code, restore.slotId) },
    );
  }
  if (restore.gateReplayed) {
    // The park's gate loop had exited, so the restore had to re-present the
    // gate as a NEW decision. Consuming the old one would resolve a decision
    // nothing is waiting on and leave the fresh gate unanswered — the run would
    // sit blocked with the operator believing they had answered it.
    throw new GatewayMethodError(
      MachineParkEligibilityCodes.restoreGateReplayed,
      `Run ${runId} was restored, but its gate loop had exited so the gate was re-presented as a new decision`,
      { userAction: 'Answer the gate decision the restored run is now waiting on.' },
    );
  }
  return {
    kind: 'restored',
    gateParkRestore: {
      runId,
      slotId: restore.slotId,
      restoredGeneration: restore.restoredGeneration,
      reloadedSessionId: restore.reloadedSessionId,
    },
  };
}

// Lazily imported: machine parking reaches back into the run lifecycle, and a
// static edge from here would close that loop at module load.
async function defaultRestoreGatePark(runId: string): Promise<MachineParkGateRestoreResult> {
  const { machineParkRestoreForGateResolution } = await import('../machine-parking/service.js');
  return machineParkRestoreForGateResolution(runId);
}

export async function runResolveDecision(
  params: RunResolveDecisionParams,
  emit: Emit,
  dependencies: RunResolveDecisionDependencies = {},
): Promise<RunResolveDecisionResult> {
  if (params.actionId === NATIVE_WORKER_RESUME_ACTION) {
    const { withRunTransition } = await import('../run-lifecycle/transition-coordinator.js');
    return withRunTransition(params.runId, () => resolveRunDecision(params, emit, dependencies));
  }
  return resolveRunDecision(params, emit, dependencies);
}

async function currentTriageSnapshot(runId: string, step: string, price: TriageAssessmentPrice) {
  const policy = await readTriagePolicy();
  if (!policy.enabled)
    throw new Error('Triage source approval is disabled; cannot verify saved advice');
  // Reuse the original price to reconstruct the recorded source snapshot.
  // Current model settings and credentials govern new calls, not past advice.
  return admittedFailureSnapshot(runId, step, { ...policy, price });
}

async function assertTriageDecisionReference(
  run: Run,
  assessmentId: string,
  getSnapshot: NonNullable<RunResolveDecisionDependencies['triageSnapshot']>,
): Promise<void> {
  const origin = currentSessionOriginator();
  if (origin.kind !== 'principal') throw new Error('Authenticated principal required');
  // The audit store checks the caller's owner and retention before returning a record.
  const record = await assessmentRecord(origin.principalId, assessmentId);
  const subject = record.subject.run;
  const step = run.steps.filter((candidate) => candidate.status === 'failed').at(-1);
  const identity = record.requestedIdentity;
  const price = record.reservation?.price;
  if (
    run.flowType !== 'dev' ||
    !step ||
    record.consumer !== 'failure-triage' ||
    record.status !== 'completed' ||
    record.result?.status !== 'completed' ||
    !failureTriageCause(record) ||
    subject?.id !== run.id ||
    subject.project !== run.project ||
    subject.step !== step.name ||
    !subject.sources ||
    !price ||
    !identity?.inputDigest ||
    !identity.questionSchemaHash ||
    !identity.provider ||
    !identity.model ||
    identity.provider !== price.provider ||
    identity.model !== price.model
  )
    throw new Error('Select a completed failure-triage assessment of this run and failed step');
  const snapshot = await getSnapshot(run.id, step.name, price);
  if (
    !isDeepStrictEqual(snapshot.sources, subject.sources) ||
    subject.snapshotHash !==
      digest({
        source: snapshot.snapshotHash,
        packet: identity.inputDigest,
        questions: identity.questionSchemaHash,
        provider: identity.provider,
        model: identity.model,
        rubric: RUBRIC_VERSION,
      })
  )
    throw new Error('Triage assessment is stale; refresh this failed step before deciding');
}

/** Shared decision wake/restart route. Call only after the durable resolution commits. */
export function continueResolvedRunDecision(
  params: RunResolveDecisionParams,
  emit: Emit,
  dependencies: RunResolveDecisionDependencies,
  gateGeneration: number,
): boolean {
  // Abort Run on a runner_unavailable card ends the run. Waking the monitor's waiter instead
  // would settle the step and start REVIEW on unfinished work (F328).
  if (
    params.actionId === 'abort' &&
    getRun(params.runId)?.decisions.find((d) => d.id === params.decisionId)?.type ===
      'monitor_runner_unavailable'
  ) {
    void (dependencies.cancelRun ?? runCancel)({
      runId: params.runId,
      reason: 'Aborted by the operator after its runner became unavailable',
    })
      // The cancel fenced the run, so the monitor's waiter ends without settling its step.
      .then(() => resolveMonitorDecision(params.decisionId, params.actionId))
      .catch((err: unknown) => {
        console.error(
          `[run-engine] abort of run ${params.runId.slice(0, 8)} failed: ${(err as Error).message}`,
        );
      });
    return false;
  }
  // Unblock whichever resolver owns this decision
  resolveMonitorDecision(params.decisionId, params.actionId);
  const engineResumed = resolveEngineDecision(params.decisionId, params.actionId);
  resolveCIDecision(params.decisionId, params.actionId);

  // If the run still waits at its gate after all resolvers fired (engine lost on gateway restart),
  // clean up stale running steps and kick startRun to resume the pipeline.
  // Delay check to let the engine's promise resolver update status first (microtask ordering).
  setTimeout(() => {
    void (async () => {
      const afterResolve = getRun(params.runId);
      if (!afterResolve || engineResumed || runSupersededSince(afterResolve, gateGeneration))
        return;
      // Cancelling a run whose agents a step error left running stops them by intent (F328).
      if (
        params.actionId === CANCEL_RUN_ACTION &&
        afterResolve.decisions.find((d) => d.id === params.decisionId)?.type ===
          WORKER_LEFT_RUNNING_DECISION
      ) {
        await (dependencies.cancelRun ?? runCancel)({
          runId: params.runId,
          reason: 'Cancelled by the operator after a step error left its agents running',
        });
        return;
      }
      // Replay on a DISPATCH card is a real replay: it adopts a signal the worker has written since
      // and clears a stale one, where resuming the engine would restart a worker that finished.
      // A refused replay can leave DISPATCH done with the signal adopted: replaying it again would
      // clear that signal and relaunch, so the resume below continues at MONITOR instead.
      // So on a REVIEW card: it keeps a live fix, and an open output review would stop the resume.
      const card = afterResolve.decisions.find((d) => d.id === params.decisionId);
      const cardStep = card?.context?.step;
      if (
        params.actionId === REPLAY_STEP_ACTION &&
        card?.type === WORKER_LEFT_RUNNING_DECISION &&
        ((cardStep === PipelineSteps.DISPATCH &&
          afterResolve.steps.find((step) => step.name === PipelineSteps.DISPATCH)?.status !==
            'done') ||
          cardStep === PipelineSteps.REVIEW)
      ) {
        await (dependencies.replayStep ?? runReplayStep)(
          { runId: params.runId, stepName: cardStep, triggeredBy: 'operator' },
          emit,
        ).catch((err: Error) => {
          // A refused replay (slot unreachable, say) must leave the operator a way out.
          console.warn(
            `[run] replay from the card on ${params.runId.slice(0, 8)} was refused: ${err.message}`,
          );
          const reopened = { ...card, resolvedAt: undefined, resolvedAction: undefined };
          const current = getRun(params.runId) ?? afterResolve;
          const run = updateRun(params.runId, {
            error: `Replay step was refused: ${err.message}`,
            decisions: current.decisions.map((d) => (d.id === card.id ? reopened : d)),
          });
          emit(Events.RUN_DECISION_NEW, {
            runId: run.id,
            decision: pendingDecisionForRun(run, reopened),
            slotId: run.slotId,
          });
          emit(Events.RUN_UPDATED, { run });
        });
        return;
      }
      const carriedGate = afterResolve.decisions.find(
        (d) => d.id === params.decisionId && isGateDecision(d),
      );
      if (carriedGate) {
        // A review request the gate already took up was applied; there is nothing to carry.
        if (typeof carriedGate.context?.reviewRequestConsumedAt === 'string') return;
        const blocker = unwaitedGateActionBlocker(afterResolve, carriedGate, params.actionId);
        // The resolve path refused the action on this blocker; here it means the run changed
        // after the action committed, which must not pass silently.
        if (blocker) {
          console.error(
            `[run] run ${params.runId.slice(0, 8)} — ${params.actionId} on gate ${params.decisionId} was resolved with no engine waiting, but ${blocker}; nothing applies it`,
          );
          return;
        }
      } else if (!['blocked', 'human-gating'].includes(afterResolve.status)) return;
      // ADR-054 `free-slot`: this timer exists to resume a run whose engine loop
      // was lost. A gate-parked run is not that — a park can land while the
      // engine holds the resolved decision, and the gate blocker then leaves the
      // run `blocked` with HUMAN_GATE marked done and every decision resolved,
      // which is exactly the shape below resumes. Resuming would enter FINALIZE
      // against a slot a successor may already own. The park's own restore or
      // cancel is the way out, not an automatic restart.
      if (isGateParkInFlightOrFreed(afterResolve)) {
        console.log(
          `[run] run ${params.runId.slice(0, 8)} — gate-parked, not auto-resuming after decision resolve`,
        );
        return;
      }
      // No engine took this gate action, so the resume below must carry it. Other open gate
      // decisions have no engine either (one with an engine would have refused this action);
      // left open they would keep the run from resuming and the action would be dropped.
      const resolvedGate = afterResolve.decisions.find((d) => d.id === params.decisionId);
      if (
        resolvedGate &&
        isGateDecision(resolvedGate) &&
        supersedeStaleHumanGateDecisions(
          afterResolve.decisions.filter((d) => !hasEngineDecisionWaiter(d.id)),
          new Date().toISOString(),
          params.decisionId,
        ) > 0
      )
        updateRun(params.runId, { decisions: afterResolve.decisions });
      const stillUnresolved = afterResolve.decisions.filter((d) => !d.resolvedAt);
      if (stillUnresolved.length === 0) {
        if (afterResolve.engineState?.publishGate?.humanPublicationAdoption) {
          const { assertAdoptedPublicationContinuation } =
            await import('../run-completion/human-publication.js');
          await assertAdoptedPublicationContinuation(afterResolve);
          if (runSupersededSince(getRun(params.runId), gateGeneration)) return;
        }
        console.log(
          `[run] run ${params.runId.slice(0, 8)} — all decisions resolved but still blocked, resuming engine${carriedGate ? ` to apply ${params.actionId}` : ''}`,
        );
        const runningStep = afterResolve.steps.find((s) => s.status === 'running');
        if (
          runningStep?.name === 'ci-watch' &&
          (params.actionId === 'dispatch-update-branch' ||
            params.actionId === 'dispatch-pr-complete') &&
          afterResolve.slotId
        ) {
          // Resolve ci.repo for the chained PR-bound flow. Do NOT swallow a
          // project-config failure: if ciRepo is missing, buildCIWatchChainedRunParams
          // falls back to the parent's MANUAL-*/PROJ-* ref, and createRun below skips
          // runCreate's validateTicketRef — the follow-up would then wedge downstream.
          // Let the load error surface via the outer .catch so the run stays blocked.
          const ciRepo = (await loadProjectVars(afterResolve.project))?.projectJson?.ci?.repo as
            | string
            | undefined;
          const chainSpec = buildCIWatchChainedRunParams(afterResolve, params.actionId, ciRepo);
          if (chainSpec) {
            // createRun bypasses runCreate's entry validation, so guard the chained
            // ref here: a PR-bound flow still carrying an inherited MANUAL-*/PROJ-*
            // ref (unresolved ciRepo) fails hard now instead of at write-task.
            validateTicketRef(chainSpec.createParams.ticketOrPr, chainSpec.flowType);
            console.log(
              `[run] run ${params.runId.slice(0, 8)} — chaining ${chainSpec.flowType} after resolved CI decision`,
            );
            const chainRun = await withSourcePlanning(chainSpec.createParams.project, async () =>
              createRun(chainSpec.createParams),
            );
            applyChainedRunEngineFlags(chainRun.id, chainSpec.engineFlags);
            if (Object.keys(chainSpec.updateFields).length)
              updateRun(chainRun.id, chainSpec.updateFields);
            updateRunStep(params.runId, runningStep.name, {
              status: 'done',
              completedAt: new Date().toISOString(),
              outputs: {
                ...((runningStep.outputs ?? {}) as Record<string, unknown>),
                result: 'failed',
                dispatchAction: params.actionId,
                chainedRunId: chainRun.id,
              },
            });
            const done = updateRun(params.runId, {
              status: 'done',
              completedAt: new Date().toISOString(),
            });
            emit(Events.RUN_UPDATED, { run: done });
            emit(Events.RUN_UPDATED, { run: getRun(chainRun.id) ?? chainRun });
            startRun(chainRun.id).catch((err) => {
              console.error(
                `[run] chained ${chainSpec.flowType} run failed after decision resolve: ${(err as Error).message}`,
              );
            });
            return;
          }
        }
        // Stale 'running' steps must be re-executed. Substep telemetry (e.g. WRITE_TASK
        // emits fetch-pr-data/recipe-strategy progress) lives in step.outputs but does NOT
        // prove the step persisted its side-effects (e.g. run.taskFile). The previous
        // "outputs present = done" heuristic skipped re-execution and left the run with
        // taskFile=null, then DISPATCH failed with "No task file specified". Always reset
        // to pending; startRun clears partial outputs and reruns the case body.
        for (const step of afterResolve.steps.filter((s) => s.status === 'running')) {
          updateRunStep(params.runId, step.name, {
            status: 'pending',
            startedAt: undefined,
            completedAt: undefined,
            durationMs: undefined,
            inputs: undefined,
            outputs: undefined,
            detail: undefined,
          });
        }
        const hasRunningStep = afterResolve.steps.some((s) => s.status === 'running');
        if (!hasRunningStep) {
          const nextStep = pipelineStepsForRun(afterResolve)?.find((stepName) => {
            const step = afterResolve.steps.find((candidate) => candidate.name === stepName);
            return !step || step.status !== 'done';
          });
          if (nextStep) {
            updateRun(params.runId, { status: 'created' });
          } else {
            const done = updateRun(params.runId, { status: 'done' });
            emit(Events.RUN_UPDATED, { run: done });
            return;
          }
        }
        (dependencies.resumeRun ?? startRun)(params.runId).catch((err) => {
          console.error(
            `[run] resume after decision resolve failed for ${params.runId.slice(0, 8)}: ${(err as Error).message}`,
          );
        });
      }
    })().catch((err) => {
      console.error(
        `[run] resume after decision resolve failed for ${params.runId.slice(0, 8)}: ${(err as Error).message}`,
      );
    });
  }, 0);
  return engineResumed;
}

const ACCEPTING_FINDINGS = 'Accepting review findings';

/**
 * Refuse approval of a package whose branch conflicts with its publication base. The conflict is
 * written to the decision first, so the gate stops offering approval.
 */
async function assertPublicationBaseMergeable(
  run: Run,
  decisionId: string,
  payload: ReadyGatePayload,
  emit: Emit,
  probe?: RunResolveDecisionDependencies['probePublicationBase'],
): Promise<void> {
  const { approvalBaseMergeConflict, applyBranchFreshnessToReadyGatePayload } =
    await import('../run-engine/branch-freshness.js');
  const conflict = await approvalBaseMergeConflict(run, payload, probe);
  if (!conflict) return;
  // A package refresh during the probe keeps the decision id; its own probe result stands.
  const gate = getRun(run.id)?.decisions.find((entry) => entry.id === decisionId);
  if (gate && !gate.resolvedAt && gate.payload === payload) {
    updateRun(run.id, {
      decisions: getRun(run.id)!.decisions.map((entry) =>
        entry === gate
          ? {
              ...entry,
              payload: applyBranchFreshnessToReadyGatePayload(payload, conflict.observed),
            }
          : entry,
      ),
    });
    const { refreshRunGateReadiness } = await import('../run-engine/gate-prerequisites.js');
    const refreshed = await refreshRunGateReadiness(getRun(run.id)!);
    await persistRunNow(refreshed, 'publication base conflict found at approval');
    emit(Events.RUN_UPDATED, { run: refreshed });
  }
  throw new GatewayMethodError('RUN_GATE_NOT_READY', conflict.refusal);
}

export async function resolveRunDecision(
  params: RunResolveDecisionParams,
  emit: Emit,
  dependencies: RunResolveDecisionDependencies = {},
): Promise<RunResolveDecisionResult> {
  const existing = getRun(params.runId);
  if (!existing) throw new Error(`Run not found: ${params.runId}`);
  assertNativeRunOwner(existing);
  // Accepting findings is the one approval the gate readiness decides with findings open.
  const acceptingFindings = params.actionId === APPROVE_PUBLISH_UNRESOLVED_ACTION;
  if (
    requiresPublicationApproval(existing) &&
    isPublishApprovalAction(params.actionId) &&
    !acceptingFindings
  ) {
    const reviewBlock = publicationReviewBlockingReason(existing);
    if (reviewBlock) throw new GatewayMethodError('RUN_GATE_NOT_READY', reviewBlock);
  }

  let decision = existing.decisions.find((d) => d.id === params.decisionId);
  if (!decision) throw new Error(`Decision not found: ${params.decisionId}`);
  if (!decision.resolvedAt) assertCurrentGateDecision(existing, decision);
  const attestationReason = evidenceAttestationReason(
    params.actionId,
    params.evidenceAttestationReason,
  );
  if (params.selectionData && Object.hasOwn(params.selectionData, 'evidenceAttestation'))
    throw new Error('Evidence attestation receipts are gateway-owned. Supply only a reason.');
  const attestedApproval =
    params.actionId === APPROVE_PUBLISH_EVIDENCE_ATTESTED_ACTION ||
    (acceptingFindings && attestationReason !== undefined);
  const publicationPrincipal = isPublishApprovalAction(params.actionId)
    ? currentSessionPrincipal()
    : undefined;
  const deferredReceipt = dependencies.deferredAttestationReceipt;
  const effectivePublicationPrincipal = publicationPrincipal
    ? {
        id: publicationPrincipal.id,
        displayName: publicationPrincipal.subject.displayName,
        subjectKind: publicationPrincipal.subject.type,
      }
    : deferredReceipt?.publicationPrincipal;
  const acceptanceReason = acceptingFindings ? params.reason?.trim() : undefined;
  if (acceptingFindings && (!acceptanceReason || !params.findingsDigest?.trim()))
    throw new Error(
      'Accepting review findings requires a written reason and the digest of the findings shown.',
    );
  let attestationApprover: EvidenceAttestationApprover | undefined;
  if (attestedApproval || acceptingFindings) {
    if (
      decision.type !== 'engine_human_gate' ||
      decision.payload?.kind !== 'ready' ||
      !decision.payload.prPackage
    ) {
      throw new GatewayMethodError(
        'AUTH_FORBIDDEN',
        `${attestedApproval ? 'Evidence attestation' : ACCEPTING_FINDINGS} requires an authenticated human publish gate.`,
      );
    }
    if (dependencies.authorizeEvidenceAttestation) {
      attestationApprover = dependencies.authorizeEvidenceAttestation(
        acceptingFindings ? ACCEPTING_FINDINGS : undefined,
      );
      if (acceptingFindings && !publicationPrincipal)
        throw new GatewayMethodError(
          'AUTH_FORBIDDEN',
          `${ACCEPTING_FINDINGS} requires an authenticated human publish gate.`,
        );
    } else if (deferredReceipt) {
      if (
        deferredReceipt.decisionId !== params.decisionId ||
        deferredReceipt.actionId !== params.actionId ||
        deferredReceipt.packageHash !== decision.payload.prPackage.packageHash
      ) {
        throw new GatewayMethodError(
          'AUTH_FORBIDDEN',
          'Deferred attestation receipt no longer matches the current publish gate package.',
        );
      }
      if (acceptingFindings && !effectivePublicationPrincipal) {
        throw new GatewayMethodError(
          'AUTH_FORBIDDEN',
          `${ACCEPTING_FINDINGS} requires an authenticated human publish gate.`,
        );
      }
      attestationApprover = deferredReceipt.approver;
    } else {
      throw new GatewayMethodError(
        'AUTH_FORBIDDEN',
        `${attestedApproval ? 'Evidence attestation' : ACCEPTING_FINDINGS} requires an authenticated human publish gate.`,
      );
    }
  }
  if (decision.payload?.kind === 'result-decision') {
    const { resolveResultDecision } = await import('../run-completion/result-decision.js');
    const run = await resolveResultDecision({
      runId: params.runId,
      decisionId: params.decisionId,
      actionId: params.actionId,
      ...(params.reason !== undefined ? { reason: params.reason } : {}),
    });
    emit(Events.RUN_UPDATED, { run });
    emit(Events.RUN_DECISION_RESOLVED, {
      runId: run.id,
      decisionId: decision.id,
      actionId: params.actionId,
    });
    return { run };
  }
  if (decision.payload?.kind === 'output-review' && isHeldForResultDecision(existing))
    throw new Error(
      'This run waits for a result decision. Send it back, accept or close it there; the output review is its evidence.',
    );
  if (decision.payload?.kind === 'output-review') {
    const overrideSnapshot = runClaimOverrideSnapshotIdentity(decision);
    if (
      (decision.payload.claimOverrideReceiptIds?.length ||
        decision.payload.visualJudgmentReceiptIds?.length) &&
      params.selectionData?.claimOverrideSnapshot !== runClaimOverrideSnapshotIdentity(decision)
    )
      throw new Error(
        'The claim override review changed. Refresh and confirm the current output snapshot.',
      );
    if (!['mark-reviewed', 'close-run'].includes(params.actionId))
      throw new Error('Invalid output review action');
    const { acknowledgeRunOutput } = await import('../run-completion/output.js');
    const run =
      params.actionId === 'close-run'
        ? await (
            await import('../run-completion/output-close.js')
          ).closeRunOutput(params.runId, params.decisionId, undefined, overrideSnapshot)
        : await acknowledgeRunOutput(params.runId, params.decisionId, overrideSnapshot);
    emit(Events.RUN_UPDATED, { run });
    emit(Events.RUN_DECISION_RESOLVED, {
      runId: run.id,
      decisionId: decision.id,
      actionId: params.actionId,
    });
    // Neither action restores a slot, resumes a worker, publishes a report,
    // or upgrades the recorded validation outcome.
    return { run };
  }
  if (decision.resolvedAt) throw new Error(`Decision already resolved`);
  // ADR-054 `free-slot`: refuse a park that is still LANDING before anything
  // else looks at the request. Its effects are in flight and there is nothing
  // coherent to restore into, so there is no point validating further.
  if (!needsGateParkRestore(existing)) assertNotGateParked(params.runId, existing);
  // Every pure request check runs BEFORE the restore. Restoring is a slot
  // claim, a checkout, a resource boot, and a runner relaunch — minutes of real
  // effects on a real machine — and a request that was never going to be
  // accepted must not buy any of them. A typo'd action id did exactly that:
  // full restore, then `Action not found`.
  if (['request-extra-review', 'request-cross-runner-review'].includes(params.actionId))
    throw new Error(
      'This review action was removed. Convert the pending decision and use request-review with runner, model, effort and mode.',
    );
  if (params.actionId === RETROSPECTIVE_BATCH_EXTRACTED_ACTION) {
    if (decision.type !== 'retrospective') {
      throw new Error(
        `Action '${RETROSPECTIVE_BATCH_EXTRACTED_ACTION}' is only valid for retrospective decisions.`,
      );
    }
    if (!isTerminalRunStatus(existing.status)) {
      throw new Error(
        `Action '${RETROSPECTIVE_BATCH_EXTRACTED_ACTION}' requires a terminal run (current status: ${existing.status}).`,
      );
    }
  }
  if (
    !isAllowedRunDecisionAction(
      { ...decision, actions: runGateDefinitionActions(decision) },
      params.actionId,
    )
  ) {
    throw new Error(`Action not found for decision ${params.decisionId}: ${params.actionId}`);
  }
  const resumeNative = params.actionId === NATIVE_WORKER_RESUME_ACTION;
  if (
    params.actionId === 'pick' &&
    decision.type === 'engine_no_suitable_slot' &&
    (typeof params.selectionData?.slotId !== 'string' || !params.selectionData.slotId.trim())
  )
    throw new Error('Select an eligible slot or wait for automatic selection.');
  if (
    params.actionId === 'pick' &&
    ['engine_no_suitable_slot', 'engine_branch_affinity_nudge'].includes(decision.type) &&
    typeof params.selectionData?.slotId === 'string'
  )
    assertAllowedSlotSelection(existing, params.selectionData.slotId);
  if (
    resumeNative &&
    (existing.transport !== 'native' ||
      existing.status !== 'blocked' ||
      decision.type !== 'monitor_interactive_handoff' ||
      needsGateParkRestore(existing))
  )
    throw new Error('Resume stopped worker requires an owned, unparked native monitor decision');
  if (params.triageAssessmentId !== undefined) {
    if (typeof params.triageAssessmentId !== 'string')
      throw new Error('Invalid triage assessment ID');
    await assertTriageDecisionReference(
      existing,
      params.triageAssessmentId,
      dependencies.triageSnapshot ?? currentTriageSnapshot,
    );
  }
  if (decision.type === 'improvement' && params.actionId === 'apply') {
    // Resolving here would mark the card applied WITHOUT writing any file —
    // apply must go through improvement.apply, which writes, validates, and
    // only then resolves.
    throw new Error(
      `Improvement decisions are applied via the improvement.apply method, not resolveDecision; ` +
        `resolving '${params.decisionId}' here would record it as applied without changing any file.`,
    );
  }
  if (decision.type === 'engine_human_gate' && isHumanGateReviewRequestAction(params.actionId)) {
    const reviewRequest = params.selectionData?.reviewRequest;
    assertReviewRequestPayload(reviewRequest, { maxRows: 5 });
    const { reconcileUnconfirmedReviewStopsForPublicationGate } =
      await import('../run-engine/ready-gate.js');
    await reconcileUnconfirmedReviewStopsForPublicationGate(params.runId);
    await assertReviewRoundAvailable(getRun(params.runId)!);
    const history = reviewSequenceFromRequest(reviewRequest).some((row) => row.mode === 'warm')
      ? await getAllRunsWithArchived()
      : [];
    assertWarmReviewRequestAvailable(existing, reviewRequest, history, {
      requireRetainedSession: true,
    });
  }
  if (params.actionId === 'post' && decision.payload?.kind === 'review')
    assertReviewCurationFresh(decision.payload, params.selectionData);
  // Send back derives every Issue from the frozen gate; refusals leave the gate pending.
  let visualRepair: VisualRepairAdmission | undefined;
  if (decision.type === 'engine_human_gate' && params.actionId === SEND_BACK_TO_AGENT_ACTION) {
    if (
      params.selectionData &&
      Object.entries(params.selectionData).some(
        ([key, value]) => !['feedback', 'comment'].includes(key) || typeof value !== 'string',
      )
    )
      throw new GatewayMethodError(
        'VISUAL_REPAIR_REFUSED',
        'Send back derives its Issues from the gate. Only an operator feedback or comment note is accepted.',
      );
    visualRepair = await (dependencies.admitVisualRepair ?? admitVisualRepair)(existing, decision);
  }
  // A park that LANDED and freed the slot is restored rather than refused — the
  // operator answering the gate is what asks for the run back. Still before
  // anything READS or consumes the decision, so a refusal leaves it pending.
  await assertReadyPublishResolveIsFresh(existing, decision, params, false);
  // A known refusal must not restore a worker, consume the decision or wake recovery.
  if (
    isPublishApprovalAction(params.actionId) &&
    !needsGateParkRestore(existing) &&
    isPrerequisiteGatePayload(decision.payload)
  ) {
    await (dependencies.assertGatePrerequisites ?? assertRunGateReady)(
      getRun(existing.id)!,
      decision.payload.kind === 'ready' ? (decision.payload.prPackage ?? null) : null,
      params.actionId,
      decision.payload,
    );
  }
  const verifiedAttestationReceipt =
    (attestedApproval || acceptingFindings) &&
    attestationApprover &&
    decision.payload?.kind === 'ready' &&
    decision.payload.prPackage
      ? {
          approver: structuredClone(attestationApprover),
          actionId: params.actionId,
          decisionId: params.decisionId,
          packageHash: decision.payload.prPackage.packageHash,
          authorizedAt: new Date().toISOString(),
          ...(effectivePublicationPrincipal
            ? { publicationPrincipal: structuredClone(effectivePublicationPrincipal) }
            : {}),
        }
      : undefined;
  const restoreAttempt = await restoreGateParkForResolution(
    params,
    existing,
    emit,
    dependencies,
    verifiedAttestationReceipt,
  );
  if (restoreAttempt.kind === 'queued') {
    return {
      run: restoreAttempt.run,
      restored: false,
      restoreQueued: true,
      queueItemId: restoreAttempt.queueItemId,
    };
  }
  const gateParkRestore =
    restoreAttempt.kind === 'restored' ? restoreAttempt.gateParkRestore : undefined;
  assertDecisionStillUnresolved(params.runId, params.decisionId);
  decision = getRun(params.runId)!.decisions.find((entry) => entry.id === params.decisionId)!;
  const currentDescription = await assertReadyPublishResolveIsFresh(
    getRun(params.runId)!,
    decision,
    params,
  );
  const gateGeneration = getRun(existing.id)?.engineState?.generation ?? 0;
  const gatePayload = decision.payload;
  const guardedAdvance =
    advancingGateAction(params.actionId) && isPrerequisiteGatePayload(gatePayload);
  const skipHandoffSignal =
    params.actionId === 'abort' ||
    resumeNative ||
    // A question handoff resumes monitoring; it does not claim the task finished.
    (params.actionId === WORKER_QUESTION_CLOSED_ACTION &&
      decision.context?.workerQuestion === true) ||
    (params.actionId === INTERACTIVE_HANDOFF_EXTEND_ACTION &&
      interactiveHandoffAllowsExtend(decision));
  if (decision.type === 'monitor_interactive_handoff' && !skipHandoffSignal) {
    const signal = await readFreshTerminalSignalForRun(existing.id, existing.slotId);
    if (!signal) {
      throw new Error(
        'Interactive PR-complete handoff can resume only after a fresh terminal SIGNAL.json is written on the slot.',
      );
    }
  }
  // Set when the review-request branch projected a normalization; committed
  // only after the consumption-point park fence below.
  let normalizedReviews: ReviewStatus[] | undefined;
  if (
    decision.type === 'engine_human_gate' &&
    isHumanGateReviewRequestAction(params.actionId) &&
    requiresPublicationApproval(existing)
  ) {
    if (!existing.slotId) {
      throw new GatewayMethodError(
        PUBLICATION_REVIEW_LAUNCH_REJECTION_CODES.launchRejected,
        'Publication review launch requires an assigned slot',
        {
          userAction:
            'Restore or assign the run slot before requesting another independent review.',
        },
      );
    }
    // Read-only projection for the launch assertion. The WRITE that normalizing
    // performs is deferred to `commitNormalizedReviews` below, after the
    // consumption-point park fence — otherwise a park landing during the
    // awaited assertion would leave this run mutated by a resolve that was then
    // refused.
    normalizedReviews = projectExhaustedReviewContinuationsForRun(existing.id);
    await (dependencies.assertReviewLaunchAllowed ?? assertReviewLaunchStateForSlot)(
      normalizedReviews,
      existing.slotId,
      await readReadyGatePreparedPackage(getRun(existing.id)!).catch(() => undefined),
      getRun(existing.id)!,
    );
  }
  const consume = async (): Promise<RunResolveDecisionResult> => {
    let attestation: EvidencePolicyAttestation | undefined;
    let acceptedFindings: { findings: GateReviewFinding[]; digest: string } | undefined;
    // The probes above await; a concurrent resolver (operator abort vs re-armed
    // auto-recovery) may have resolved this decision during that window. Re-read
    // from the store so the first resolution wins instead of being overwritten.
    assertDecisionStillUnresolved(params.runId, params.decisionId);
    // Re-read and re-check at the CONSUMPTION point. The probes above await, and
    // a park can land during any of them — the early check only proves the run
    // was not parked when the request arrived. Consuming the decision after that
    // would drive the engine against a worker the park stopped.
    assertNotGateParked(params.runId, getRun(params.runId)!);
    if (existing.slotId && params.actionId !== 'abort' && decision?.type !== 'retrospective') {
      const { ensureWorkerContinuationReady } = await import('../runners/continuation-ready.js');
      await ensureWorkerContinuationReady(existing.slotId, existing.id);
      assertDecisionStillUnresolved(params.runId, params.decisionId);
      assertNotGateParked(params.runId, getRun(params.runId)!);
    }
    if (resumeNative) {
      const { resumeNativeWorkerDecision } = await import('./run/native-worker-decision.js');
      await resumeNativeWorkerDecision(existing.id, params.decisionId);
      assertDecisionStillUnresolved(params.runId, params.decisionId);
    }
    if (params.triageAssessmentId !== undefined) {
      await assertTriageDecisionReference(
        getRun(params.runId)!,
        params.triageAssessmentId,
        dependencies.triageSnapshot ?? currentTriageSnapshot,
      );
      assertDecisionStillUnresolved(params.runId, params.decisionId);
      assertNotGateParked(params.runId, getRun(params.runId)!);
    }
    decision = getRun(params.runId)!.decisions.find(
      (candidate) => candidate.id === params.decisionId,
    )!;
    if (params.actionId === 'post' && decision.payload?.kind === 'review')
      assertReviewCurationFresh(decision.payload, params.selectionData);
    if (guardedAdvance) {
      const readiness = await (dependencies.assertGatePrerequisites ?? assertRunGateReady)(
        getRun(existing.id)!,
        gatePayload.kind === 'ready' ? (gatePayload.prPackage ?? null) : null,
        params.actionId,
        gatePayload,
      );
      // The base can move after the package was built: a conflicting branch would fail finalize.
      // Probed only here, after any park restore, so it reads this run's own checkout.
      if (
        isPublishApprovalAction(params.actionId) &&
        gatePayload.kind === 'ready' &&
        requiresPublicationApproval(existing)
      )
        await assertPublicationBaseMergeable(
          getRun(existing.id)!,
          decision.id,
          gatePayload,
          emit,
          dependencies.probePublicationBase,
        );
      if (
        readiness &&
        acceptingFindings &&
        evidenceAttestationAvailable(readiness, params.actionId) &&
        !attestedApproval
      )
        throw new Error(
          'Combined approval requires explicit evidence attestation and its written reason.',
        );
      if (attestedApproval) {
        const prepared = gatePayload.kind === 'ready' ? gatePayload.prPackage : undefined;
        if (
          !readiness ||
          !prepared ||
          !evidenceAttestationAvailable(readiness, params.actionId) ||
          readiness.identity.runId !== existing.id ||
          readiness.identity.generation !== gateGeneration ||
          readiness.identity.packageHash !== prepared.packageHash
        )
          throw new Error('Evidence attestation requires the current checked publication package.');
        attestation = {
          schemaVersion: 1,
          runId: existing.id,
          decisionId: decision.id,
          packageHash: prepared.packageHash,
          selectedEvidenceKeys: [...(prepared.selectedEvidenceKeys ?? [])],
          approver: attestationApprover!,
          reason: attestationReason!,
          approvedAt: new Date().toISOString(),
          waivedReasons: readiness.reasons.filter(isEvidencePolicyReason),
        };
      }
      if (acceptingFindings) {
        const prepared = gatePayload.kind === 'ready' ? gatePayload.prPackage : undefined;
        if (
          !readiness ||
          !prepared ||
          !acceptReviewFindingsAvailable(readiness) ||
          readiness.identity.runId !== existing.id ||
          readiness.identity.generation !== gateGeneration ||
          readiness.identity.packageHash !== prepared.packageHash
        )
          throw new Error(
            'Accepting review findings requires the current checked publication package.',
          );
        if (readiness.findingsDigest !== params.findingsDigest)
          throw new GatewayMethodError(
            'RUN_GATE_NOT_READY',
            'The open review findings changed since they were shown. Refresh the gate.',
          );
        acceptedFindings = { findings: readiness.findings!, digest: readiness.findingsDigest! };
      }
      const current = getRun(params.runId);
      const currentDecision = current?.decisions.find((entry) => entry.id === params.decisionId);
      if (
        runSupersededSince(current, gateGeneration) ||
        isTerminalRunStatus(current!.status) ||
        currentDecision?.payload !== gatePayload
      )
        throw new GatewayMethodError(
          'RUN_GATE_NOT_READY',
          'The run or gate package changed during validation. Refresh the gate.',
        );
    }
    const assertReviewBudgetAtConsumption =
      decision.type === 'engine_human_gate' &&
      (isHumanGateReviewRequestAction(params.actionId) || visualRepair)
        ? await prepareReviewRoundAvailabilityCheck(params.runId)
        : undefined;
    assertDecisionStillUnresolved(params.runId, params.decisionId);
    assertNotGateParked(params.runId, getRun(params.runId)!);
    decision = getRun(params.runId)!.decisions.find(
      (candidate) => candidate.id === params.decisionId,
    )!;
    // No await separates these checks from the resolution below for a gate decision.
    if (isGateDecision(decision)) {
      const current = getRun(params.runId)!;
      // A waiting engine aborts on these instead of acting (createEngineDecision).
      if (isTerminalRunStatus(current.status) || runSupersededSince(current, gateGeneration))
        throw new GatewayMethodError(
          'RUN_GATE_NOT_READY',
          `${params.actionId} would not be applied: the run is ${current.status} or was replayed since this gate opened.`,
        );
      const blocker = hasEngineDecisionWaiter(decision.id)
        ? undefined
        : unwaitedGateActionBlocker(current, decision, params.actionId);
      if (blocker)
        throw new GatewayMethodError(
          'RUN_GATE_NOT_READY',
          `${params.actionId} would not be applied: no engine is waiting on this gate and ${blocker}.`,
          {
            userAction:
              'Resolve the other open decision if one is named; otherwise replay the run from its human-gate step (Command Center step replay, or run.replayStep with human-gate) so an engine waits on the gate.',
          },
        );
    }
    // No review-request await separates this fresh check from decision consumption.
    assertReviewBudgetAtConsumption?.();
    const verifyConsumedApprover = (action?: string): EvidenceAttestationApprover => {
      if (dependencies.authorizeEvidenceAttestation) {
        return dependencies.authorizeEvidenceAttestation(action);
      }
      if (deferredReceipt) {
        const currentReady = decision?.payload?.kind === 'ready' ? decision.payload : undefined;
        if (
          !currentReady?.prPackage ||
          deferredReceipt.packageHash !== currentReady.prPackage.packageHash
        ) {
          throw new GatewayMethodError(
            'AUTH_FORBIDDEN',
            'Deferred attestation receipt no longer matches the current publish gate package.',
          );
        }
        return deferredReceipt.approver;
      }
      throw new GatewayMethodError(
        'AUTH_FORBIDDEN',
        'Evidence attestation requires an authenticated human publish gate.',
      );
    };
    if (attestation) {
      const currentApprover = verifyConsumedApprover();
      if (!sameEvidenceAttestationApprover(currentApprover, attestation.approver))
        throw new GatewayMethodError(
          'AUTH_FORBIDDEN',
          'Evidence attestation caller changed during validation.',
        );
    }
    if (
      acceptedFindings &&
      !sameEvidenceAttestationApprover(
        verifyConsumedApprover(ACCEPTING_FINDINGS),
        attestationApprover!,
      )
    )
      throw new GatewayMethodError(
        'AUTH_FORBIDDEN',
        'The approver changed while the accepted findings were validated.',
      );
    if (visualRepair) {
      // Re-check at the consumption point: a concurrent repair or completed identity refuses,
      // and an identical retry reuses its one reservation instead of charging again.
      const fresh = getRun(params.runId)!;
      const repairs = fresh.engineState?.publishGate?.visualRepairs ?? [];
      const reuse = repairs.find(({ repairId }) => repairId === visualRepair!.scope.repairId);
      const active = activeVisualRepair(fresh);
      if (
        (active && active.repairId !== visualRepair.scope.repairId) ||
        reuse?.status === 'completed'
      )
        throw new GatewayMethodError(
          'VISUAL_REPAIR_REFUSED',
          'Another Send back changed this gate. Refresh and try again.',
        );
      updateRun(params.runId, {
        engineState: reserveVisualRepair(fresh, { ...visualRepair, ...(reuse ? { reuse } : {}) }),
      });
    }
    // Past every refusal now, so the normalization may persist.
    if (normalizedReviews) normalizeExhaustedReviewContinuationsForRun(params.runId);
    if (decision.type === 'engine_human_gate' && isHumanGateReviewRequestAction(params.actionId)) {
      const fresh = getRun(params.runId)!;
      if (fresh.engineState?.publishGate?.reviewLaunchRejection) {
        updateRun(params.runId, {
          engineState: {
            ...fresh.engineState,
            publishGate: {
              ...fresh.engineState.publishGate,
              reviewLaunchRejection: undefined,
            },
          },
        });
      }
    }

    // Human gate for routed domain drafts: bind the consumed feedback to the
    // rule BEFORE resolving, so a ledger failure leaves the card pending instead
    // of recording an approval with no trace. Idempotent by (candidate, rule).
    let releaseLearningsDraft: (() => void) | null = null;
    if (decision.type === 'engine_learnings_draft') {
      const { beginLearningsDraftResolution, recordLearningsDraftLanded } =
        await import('../intelligence/learnings-router.js');
      // Serializes landed/dismiss on one card; released once the resolution is persisted.
      releaseLearningsDraft = beginLearningsDraftResolution(params.decisionId);
      if (params.actionId === 'landed') {
        try {
          // A dismiss that won the lock during the import above already resolved
          // the card; recheck before anything reaches the ledger.
          assertDecisionStillUnresolved(params.runId, params.decisionId);
          await recordLearningsDraftLanded(existing, decision);
          assertDecisionStillUnresolved(params.runId, params.decisionId);
          // A writer can replace the card's object during the await: write to the stored one.
          decision = getRun(params.runId)!.decisions.find(
            (entry) => entry.id === params.decisionId,
          )!;
        } catch (err) {
          releaseLearningsDraft();
          throw err;
        }
      }
    }

    // The stored decision changes only from here, with no await before the resolution
    // publishes it: a refusal above leaves it as it was, and no reader sees a write the
    // run's change stamp does not cover.
    // Both person authorities have passed before either receipt is written.
    if (attestation) decision.evidenceAttestation = attestation;
    // The gate shows the description approval publishes, not the reviewed one.
    const readyPayload = decision.payload as ReadyGatePayload | undefined;
    if (isPublishApprovalAction(params.actionId) && readyPayload?.kind === 'ready') {
      decision.payload = { ...readyPayload, currentDescription };
      if (effectivePublicationPrincipal && readyPayload.prPackage) {
        decision.publicationApproval = {
          principalId: effectivePublicationPrincipal.id,
          displayName: effectivePublicationPrincipal.displayName,
          subjectKind: effectivePublicationPrincipal.subjectKind,
          packageHash: readyPayload.prPackage.packageHash,
          visualJudgmentReceiptIds: [...(readyPayload.prPackage.visualJudgmentReceiptIds ?? [])],
          claimOverrideReceiptIds: [...(readyPayload.prPackage.claimOverrideReceiptIds ?? [])],
          approvedAt: new Date().toISOString(),
          ...(acceptedFindings
            ? {
                acceptedFindings,
                reason: acceptanceReason!,
                headSha: readyPayload.prPackage.headSha,
                approver: attestationApprover!,
              }
            : {}),
        };
      }
    }

    // Store selectionData on decision so engine steps can use it. The ADR-054
    // resource posture choice arrives as a typed param so a client cannot invent a
    // policy; it is copied here into the same channel the engine already reads.
    if (params.selectionData || params.resourcePosture) {
      decision.selectionData = {
        ...(params.selectionData ?? {}),
        ...(params.resourcePosture ? { resourcePosture: params.resourcePosture } : {}),
      };
    }

    if (params.triageAssessmentId) decision.triageAssessmentId = params.triageAssessmentId;
    const extendMonitorWindow =
      params.actionId === INTERACTIVE_HANDOFF_EXTEND_ACTION &&
      (decision.type === 'monitor_timeout' || interactiveHandoffAllowsExtend(decision));
    // Extending from the card also ends that card's wait, so its open-wait
    // marker goes with it. Any other card's marker stays: a monitor may still be
    // holding one, and it is what credits that wait after a restart.
    if (extendMonitorWindow)
      persistMonitorWindowStart(params.runId, undefined, { closedDecisionId: params.decisionId });
    if (
      decision.type === 'retrospective' &&
      params.actionId === RETROSPECTIVE_BATCH_EXTRACTED_ACTION
    ) {
      const current = getRun(params.runId);
      if (!current || !isTerminalRunStatus(current.status)) {
        throw new Error(
          `Action '${RETROSPECTIVE_BATCH_EXTRACTED_ACTION}' requires a terminal run (current status: ${current?.status ?? 'missing'}).`,
        );
      }
      const now = new Date().toISOString();
      const resolvedDecisions = current.decisions.map((entry) =>
        entry.id === params.decisionId
          ? { ...entry, resolvedAt: now, resolvedAction: RETROSPECTIVE_BATCH_EXTRACTED_ACTION }
          : entry,
      );
      // Persist durably before updating live memory/revisions so a write failure
      // leaves the retrospective pending and retryable rather than resolved in memory.
      await persistRunNow(
        { ...current, updatedAt: now, decisions: resolvedDecisions },
        'retrospective batch-extracted resolution',
        true,
      );
      updateRun(params.runId, { decisions: resolvedDecisions });
    } else {
      recordDecisionResolution(params.runId, params.decisionId, params.actionId);
    }
    if (
      isPublishApprovalAction(params.actionId) &&
      decision.payload?.kind === 'ready' &&
      decision.payload.prPackage
    ) {
      await persistRunNow(
        recordPublicationApproval(params.runId, decision.payload.prPackage, decision),
        'publication approval',
      );
    }
    releaseLearningsDraft?.();

    continueResolvedRunDecision(params, emit, dependencies, gateGeneration);

    // Broadcast update so UI reflects resolved state
    const updated = getRun(params.runId) ?? existing;
    emit(Events.RUN_UPDATED, { run: updated });
    // Match the typed RunDecisionResolvedPayload contract (runId + decisionId +
    // actionId). The legacy `{id}` shape is still tolerated by the UI handler
    // via `p.id ?? p.decisionId`, but emitting the canonical shape here lets
    // run-scoped subscribers consume runId without falling back to context.
    emit(Events.RUN_DECISION_RESOLVED, {
      runId: params.runId,
      decisionId: params.decisionId,
      actionId: params.actionId,
    });

    // Trigger improvement analysis only on retrospective accept (fire-and-forget).
    // Both 'dismiss' and 'batch-extracted' (bulk curation closeout) skip analysis.
    if (decision.type === 'retrospective' && params.actionId === 'accept') {
      void triggerImprovementAnalysis(params.runId, existing).catch((err) => {
        console.warn(
          `[run] improvement analysis kickoff failed for ${params.runId.slice(0, 8)}: ${(err as Error).message}`,
        );
      });
    }

    return { run: updated, ...(gateParkRestore ? { gateParkRestore } : {}) };
  };
  if (
    guardedAdvance ||
    (existing.slotId && !resumeNative) ||
    params.actionId === RETROSPECTIVE_BATCH_EXTRACTED_ACTION
  ) {
    // Restore above owns its own machine transition. Only consumption enters
    // this coordinator, so a parked gate cannot deadlock through nested restore.
    const { withRunTransition } = await import('../run-lifecycle/transition-coordinator.js');
    return withRunTransition(params.runId, consume);
  }
  return consume();
}
