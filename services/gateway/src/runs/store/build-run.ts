import { randomUUID } from 'node:crypto';

import {
  DEFAULT_DEV_INTERACTIVE_PROFILE,
  normalizeRunTags,
  prNumberFromRunInput,
  RECORDED_EVIDENCE_RUN_CONTRACT_VERSION,
  type Run,
  type RunCreateParams,
  taskTitleText,
} from '@farmslot/protocol';
import { parseReviewRequestContext, resolveReviewMode } from '@farmslot/review-dispatch';
import { planRunSources } from '@farmslot/slot-config';

import { assertGatewayStorageAvailable } from '../../core/storage-volume.js';
import { normalizeStartRefRequest } from '../../projects/start-ref-policy.js';
import { captureRunResources, publishRunResources } from '../../resources/run-changes.js';
import { comparisonReviewContext } from '../../review/comparison-context.js';
import {
  assertReviewWorkspaceAdmissionOpen,
  noteReviewWorkspaceRetirement,
} from '../../review-workspaces/storage-use.js';
import {
  assertSupportedRunnerSpelling,
  normalizeRunner,
  resolveHarnessProfile,
  type resolveRequestedHarnessProfile,
  runnerDefaultModel,
  runnerDefaultSafetyTier,
} from '../../runners/registry.js';
import { captureRunCreationRequest } from '../../sources/creation-request.js';
import { noteCostAccountingWrite } from '../cost-accounting-revision.js';

import {
  assertCreateAdmissionBoundaries,
  assertGatewayOwnedCreateFields,
  assertValidReviewPredecessor,
  creationRequestForFreeze,
  resolveTransportAndOwnership,
  validateCreateFieldBoundaries,
} from './build-validation.js';
import {
  initialAgentContextsForRun,
  normalizeRunClassification,
  stepsForFlow,
} from './classification.js';
import { persistRunBackground } from './persistence.js';
import { runs, syncRunIndexes } from './state.js';
import type { RunRecordBuildOptions } from './types.js';

function resolveRunnerAndTier(
  params: RunCreateParams,
  requestedHarness: ReturnType<typeof resolveRequestedHarnessProfile>,
) {
  // Only pin a concrete safetyTier at create time when the runner is already
  // decided — either explicitly via params.runner, or implicitly by explicit
  // params.safetyTier. Deferred-runner runs (no params.runner) would otherwise
  // lock in Claude's fallback tier, then later FIND_SLOT can promote to a
  // different runner (e.g. Codex) whose default tier wouldn't be honored. In
  // that case, FIND_SLOT resolves the tier once the runner is chosen.
  assertSupportedRunnerSpelling(params.runner);
  const runnerExplicit =
    (typeof params.runner === 'string' && params.runner.trim() !== '') || Boolean(requestedHarness);
  const normalizedRunner =
    typeof params.runner === 'string' && params.runner.trim() !== ''
      ? normalizeRunner(params.runner)
      : (requestedHarness?.runner ?? null);
  const resolvedHarnessProfile =
    requestedHarness?.profile ??
    (normalizedRunner ? resolveHarnessProfile(normalizedRunner) : undefined);
  const resolvedTier =
    params.safetyTier !== undefined
      ? params.safetyTier
      : runnerExplicit && normalizedRunner
        ? runnerDefaultSafetyTier(normalizedRunner)
        : undefined;
  const resolvedModel =
    params.model && params.model !== 'unknown'
      ? params.model
      : normalizedRunner
        ? runnerDefaultModel(normalizedRunner)
        : null;
  return { normalizedRunner, resolvedHarnessProfile, resolvedTier, resolvedModel };
}

function buildInitialEngineState(
  params: RunCreateParams,
  devInteractiveProfile: Run['devInteractiveProfile'],
): Run['engineState'] {
  const hasPublishGate = Boolean(params.reviewPolicy || params.reviewSequence?.length);
  const hasInteractiveDev = Boolean(
    devInteractiveProfile || params.initialContext || params.devChecklist?.length,
  );
  const baseState: Run['engineState'] =
    hasPublishGate || hasInteractiveDev
      ? {
          ...params.engineState,
          ...(hasPublishGate
            ? {
                publishGate: {
                  ...params.engineState?.publishGate,
                  ...(params.reviewSequenceContext
                    ? {
                        reviewSequenceContext: parseReviewRequestContext(
                          params.reviewSequenceContext,
                          params.reviewSequence?.length ?? 0,
                        ),
                      }
                    : {}),
                  ...(params.reviewPolicy ? { reviewPolicy: params.reviewPolicy } : {}),
                  ...(params.reviewSequence?.length
                    ? { reviewSequence: params.reviewSequence }
                    : {}),
                },
              }
            : {}),
          ...(hasInteractiveDev
            ? {
                interactiveDev: {
                  ...params.engineState?.interactiveDev,
                  ...(devInteractiveProfile ? { profile: devInteractiveProfile } : {}),
                  ...(params.initialContext ? { initialContext: params.initialContext } : {}),
                  ...(params.devChecklist?.length ? { checklist: params.devChecklist } : {}),
                },
              }
            : {}),
        }
      : params.engineState;
  // FIND_SLOT reads these, plus the devices of a slot a replay leaves.
  return params.requiredCapabilities?.length
    ? {
        ...baseState,
        slotCapabilityRequirements: {
          capabilityIds: [...new Set(params.requiredCapabilities.map((id) => id.trim()))],
        },
      }
    : baseState;
}

function buildReviewAndGovernanceFields(params: RunCreateParams, options?: RunRecordBuildOptions) {
  return {
    ...(params.flowType === 'pr-complete' ? { acceptanceContractVersion: 1 as const } : {}),
    ...(options?.qaAfterReview ? { qaAfterReview: structuredClone(options.qaAfterReview) } : {}),
    ...(options?.directReviewPublication
      ? {
          reviewPublication: {
            direct: structuredClone(options.directReviewPublication),
            checkedAt: new Date().toISOString(),
          },
        }
      : {}),
    ...(options?.skillsSourceOverride
      ? { skillsSourceOverride: structuredClone(options.skillsSourceOverride) }
      : {}),
    ...(options?.reviewQa
      ? {
          reviewQaContract: structuredClone(options.reviewQa.contract),
          ...(params.qaMode ? { qaMode: params.qaMode } : {}),
          ...(options.priorQa ? { priorQa: structuredClone(options.priorQa) } : {}),
          ...(options.reviewQa.qa ? { qa: structuredClone(options.reviewQa.qa) } : {}),
        }
      : {}),
    ...(options?.workflowExecution
      ? { workflowExecution: structuredClone(options.workflowExecution) }
      : {}),
    reviewTier: params.reviewTier,
    reviewAutoFinish:
      params.flowType === 'review-pr' ? params.reviewAutoFinish === true : undefined,
    reviewMode:
      params.flowType === 'review-pr' ? resolveReviewMode({ run: params }) : params.reviewMode,
    reviewContext: params.reviewContext
      ? parseReviewRequestContext(params.reviewContext, 1)
      : undefined,
    reviewValidationDepth:
      params.flowType === 'review-pr' && !options?.reviewQa
        ? (params.reviewValidationDepth ?? 'static-code')
        : undefined,
  };
}

function buildOwnershipAndIdentityFields(
  id: string,
  params: RunCreateParams,
  ownership: ReturnType<typeof resolveTransportAndOwnership>,
  lane: Run['lane'],
  variant: Run['variant'],
) {
  return {
    ...(ownership.transport ? { transport: ownership.transport } : {}),
    ...(ownership.nativeOwnerPrincipalId
      ? { nativeOwnerPrincipalId: ownership.nativeOwnerPrincipalId }
      : {}),
    ...(ownership.nativeProfile ? { nativeProfile: ownership.nativeProfile } : {}),
    ...(ownership.createdByPrincipalId
      ? { createdByPrincipalId: ownership.createdByPrincipalId }
      : {}),
    ...(ownership.createdByPrincipalGeneration !== undefined
      ? { createdByPrincipalGeneration: ownership.createdByPrincipalGeneration }
      : {}),
    ...ownership.requester,
    familyId: params.familyId ?? id,
    parentRunId: params.parentRunId ?? null,
    familyRootTicketOrPr: params.familyRootTicketOrPr ?? params.ticketOrPr,
    lane,
    variant,
  };
}

function buildOptionalExecutionFields(
  params: RunCreateParams,
  options: RunRecordBuildOptions | undefined,
  ownership: ReturnType<typeof resolveTransportAndOwnership>,
  resolvedHarnessProfile: Run['harnessProfile'],
  fields: ReturnType<typeof validateCreateFieldBoundaries>,
  startRef: Run['startRef'],
) {
  const tags = normalizeRunTags(params.tags);
  return {
    taskTemplate: params.taskTemplate ? { ...params.taskTemplate } : undefined,
    executionTemplateId: params.executionTemplateId,
    ...(fields.taskNote ? { taskNote: fields.taskNote } : {}),
    ...(fields.domain ? { domain: fields.domain } : {}),
    ...(params.prepareProfile ? { prepareProfile: params.prepareProfile } : {}),
    ...(params.waitPolicy ? { waitPolicy: params.waitPolicy } : {}),
    ...(params.branchUpdateStrategy ? { branchUpdateStrategy: params.branchUpdateStrategy } : {}),
    effort: params.effort,
    ...(ownership.requestedHarness
      ? { requestedHarnessProfile: ownership.requestedHarness.profile.id }
      : {}),
    ...(resolvedHarnessProfile ? { harnessProfile: resolvedHarnessProfile } : {}),
    scripted: params.scripted,
    slotId: params.slotId ?? null,
    // Only a caller's request pins. A chained run's slot is the engine's own placement.
    requestedSlotId: options?.dispatchRequest?.slotId ?? null,
    reviewWorkspaceTarget: params.reviewWorkspaceTarget
      ? structuredClone(params.reviewWorkspaceTarget)
      : undefined,
    branch: params.branch ?? null,
    completionPolicy: params.completionPolicy,
    ...(params.pipelineReview === 'none' ? { pipelineReview: 'none' as const } : {}),
    ...(fields.pressureOverride ? { pressureOverride: fields.pressureOverride } : {}),
    ...(fields.pressureAdmissionRef ? { pressureAdmissionRef: fields.pressureAdmissionRef } : {}),
    startRef,
    prNumber: startRef ? undefined : (prNumberFromRunInput(params) ?? undefined),
    allowedSlots:
      Array.isArray(params.allowedSlots) && params.allowedSlots.length > 0
        ? [...params.allowedSlots]
        : null,
    ticketData:
      params.ticketData?.source === 'manual'
        ? { ...params.ticketData, title: taskTitleText(params.ticketData.title) }
        : params.ticketData,
    ...(tags.length > 0 ? { tags } : {}),
  };
}

export function buildRunRecord(inputParams: RunCreateParams, options?: RunRecordBuildOptions): Run {
  assertGatewayOwnedCreateFields(inputParams, options);
  const parent = inputParams.parentRunId ? runs.get(inputParams.parentRunId) : undefined;
  const ownership = resolveTransportAndOwnership(inputParams, parent, options);
  let params = ownership.params;
  const predecessor = options?.reviewPredecessor;
  assertValidReviewPredecessor(params, parent, predecessor, ownership);
  assertCreateAdmissionBoundaries(params, options, predecessor);

  const now = new Date().toISOString();
  const id = options?.runId ?? randomUUID();
  const { lane, variant } = normalizeRunClassification(params);
  const reviewContext = comparisonReviewContext(params);
  if (reviewContext !== params.reviewContext) params = { ...params, reviewContext };
  const startRef = normalizeStartRefRequest(params);
  const { normalizedRunner, resolvedHarnessProfile, resolvedTier, resolvedModel } =
    resolveRunnerAndTier(params, ownership.requestedHarness);
  const validatedFields = validateCreateFieldBoundaries(params);
  const devInteractiveProfile =
    params.flowType === 'dev' && params.mode === 'interactive'
      ? (params.devInteractiveProfile ?? DEFAULT_DEV_INTERACTIVE_PROFILE)
      : undefined;

  const run: Run = {
    id,
    recordedEvidenceContractVersion: RECORDED_EVIDENCE_RUN_CONTRACT_VERSION,
    flowType: params.flowType,
    mode: params.mode,
    devInteractiveProfile,
    status: 'created',
    project: params.project,
    ticketOrPr: params.ticketOrPr,
    app: params.app,
    taskFile: params.taskFile ?? null,
    backlogItemId: params.backlogItemId,
    workGraphId: params.workGraphId,
    workNodeId: params.workNodeId,
    launchPlanId: params.launchPlanId,
    launchCandidateId: params.launchCandidateId,
    launchGroupId: params.launchGroupId,
    launchSlotPolicy: params.launchSlotPolicy,
    launchAttempt: params.launchAttempt,
    steps: stepsForFlow(
      params.flowType,
      params.flowType === 'pr-complete' ? 1 : undefined,
      params.engineState,
    ),
    decisions: [],
    metrics: {
      nudgeCount: 0,
      model: resolvedModel,
      runner: normalizedRunner,
      runnerSessionId: null,
      runnerSessionPath: null,
    },
    safetyTier: resolvedTier,
    engineState: buildInitialEngineState(params, devInteractiveProfile),
    ...buildOwnershipAndIdentityFields(id, params, ownership, lane, variant),
    ...buildOptionalExecutionFields(
      params,
      options,
      ownership,
      resolvedHarnessProfile,
      validatedFields,
      startRef,
    ),
    ...buildReviewAndGovernanceFields(params, options),
    createdAt: now,
    startedAt: now,
    updatedAt: now,
  };
  run.agentContexts = initialAgentContextsForRun(run);
  run.sourcePlan = planRunSources(run.id, params.slotId);
  if (run.sourcePlan)
    run.dispatchRequest = captureRunCreationRequest(
      creationRequestForFreeze(params, options?.dispatchRequest),
    );
  return run;
}

/** Raises every refusal `createRun` would, registering and persisting nothing. */
export function assertRunCreatable(params: RunCreateParams, options?: RunRecordBuildOptions): void {
  assertGatewayStorageAvailable();
  if (params.flowType === 'review-pr') assertReviewWorkspaceAdmissionOpen(params);
  buildRunRecord(params, options);
}

export function createRun(params: RunCreateParams, options?: RunRecordBuildOptions): Run {
  assertGatewayStorageAvailable();
  if (params.flowType === 'review-pr') assertReviewWorkspaceAdmissionOpen(params);
  const run = buildRunRecord(params, options);
  if (runs.has(run.id)) throw new Error('Run creation identity is already registered');
  runs.set(run.id, run);
  syncRunIndexes(run);
  noteCostAccountingWrite(run);
  noteReviewWorkspaceRetirement(run);
  if (!options?.deferBackgroundPersist) {
    persistRunBackground(run, 'create');
  }
  publishRunResources(captureRunResources(run));
  return run;
}
