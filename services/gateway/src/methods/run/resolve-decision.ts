// Run decision resolution orchestration: validation, gate-park restore, guarded consumption, broadcast.
import {
  advancingGateAction,
  isPrerequisiteGatePayload,
  isTerminalRunStatus,
  NATIVE_WORKER_RESUME_ACTION,
  needsGateParkRestore,
  type ReadyGatePayload,
  RETROSPECTIVE_BATCH_EXTRACTED_ACTION,
  type ReviewStatus,
  type Run,
  type RunDecision,
  type RunResolveDecisionParams,
  type RunResolveDecisionResult,
} from '@farmslot/protocol';
import { assertReviewRequestPayload, reviewSequenceFromRequest } from '@farmslot/review-dispatch';

import { GatewayMethodError } from '../../core/method-error.js';
import {
  assertReviewRoundAvailable,
  prepareReviewRoundAvailabilityCheck,
} from '../../review/review-round-budget.js';
import { requiresPublicationApproval } from '../../run-completion/orchestrator.js';
import { isHumanGateReviewRequestAction } from '../../run-engine/decision-replay.js';
import {
  APPROVE_PUBLISH_UNRESOLVED_ACTION,
  isPublishApprovalAction,
  publicationReviewBlockingReason,
} from '../../run-engine/gate-policy.js';
import { assertRunGateReady } from '../../run-engine/gate-prerequisites.js';
import { assertFallbackStillAllowed } from '../../run-engine/provider-fallback.js';
import { assertWarmReviewRequestAvailable } from '../../run-engine/review-plan.js';
import { runSupersededSince } from '../../run-engine/run-generation.js';
import type { VisualRepairAdmission } from '../../run-engine/visual-repair.js';
import { getAllRunsWithArchived, getRun } from '../../runs/store.js';
import { assertNativeRunOwner } from '../../security/native-worker-owner.js';

import type { RunEmit } from './create-types.js';
import {
  assertGateDecisionConsumable,
  beginLearningsDraftIfApplicable,
  commitVisualRepairAndReviewCleanup,
  persistAndBroadcastResolution,
  runPreConsumptionProbes,
  validateInteractiveHandoffAndReviewLaunch,
} from './decision-consume-helpers.js';
import { restoreGateParkForResolution } from './decision-gate-park.js';
import {
  applyPublishApprovalMetadata,
  assertConsumedApproversUnchanged,
  authorizePublishApproval,
  buildAttestationAndAcceptedFindings,
  buildVerifiedAttestationReceipt,
  type PublishApprovalContext,
} from './decision-publish-approval.js';
import {
  assertPublicationBaseMergeable,
  assertReadyPublishResolveIsFresh,
} from './decision-publish-freshness.js';
import {
  admitSendBackVisualRepair,
  assertDecisionActionShape,
  assertTriageDecisionReference,
  currentTriageSnapshot,
  resolveResultOrOutputReviewDecision,
} from './decision-triage-and-special.js';
import {
  assertCurrentGateDecision,
  assertDecisionStillUnresolved,
  assertNotGateParked,
  type RunResolveDecisionDependencies,
} from './decision-types.js';

interface ConsumeDecisionState {
  existing: Run;
  decision: RunDecision;
  params: RunResolveDecisionParams;
  emit: RunEmit;
  dependencies: RunResolveDecisionDependencies;
  approval: PublishApprovalContext;
  resumeNative: boolean;
  visualRepair: VisualRepairAdmission | undefined;
  normalizedReviews: ReviewStatus[] | undefined;
  currentDescription: ReadyGatePayload['currentDescription'];
  gateGeneration: number;
  gatePayload: RunDecision['payload'];
  guardedAdvance: boolean;
  gateParkRestore: RunResolveDecisionResult['gateParkRestore'];
}

async function consumeResolvedDecision(
  state: ConsumeDecisionState,
): Promise<RunResolveDecisionResult> {
  const {
    existing,
    params,
    emit,
    dependencies,
    approval,
    resumeNative,
    visualRepair,
    normalizedReviews,
    currentDescription,
    gateGeneration,
    gatePayload,
    guardedAdvance,
    gateParkRestore,
  } = state;
  let decision = await runPreConsumptionProbes(
    existing,
    state.decision,
    params,
    resumeNative,
    dependencies,
  );
  let attestation;
  let acceptedFindings;
  if (guardedAdvance && isPrerequisiteGatePayload(gatePayload)) {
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
    ({ attestation, acceptedFindings } = buildAttestationAndAcceptedFindings(
      existing,
      decision,
      params,
      approval,
      readiness,
      gatePayload,
      gateGeneration,
    ));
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
  assertGateDecisionConsumable(decision, params, gateGeneration);
  assertReviewBudgetAtConsumption?.();
  assertConsumedApproversUnchanged(decision, dependencies, approval, attestation, acceptedFindings);
  commitVisualRepairAndReviewCleanup(decision, params, visualRepair, normalizedReviews);
  const learnings =
    decision.type === 'engine_learnings_draft'
      ? await beginLearningsDraftIfApplicable(existing, decision, params)
      : { decision, releaseLearningsDraft: null };
  decision = learnings.decision;
  // The stored decision changes only from here, with no await before the resolution publishes it.
  applyPublishApprovalMetadata(
    decision,
    params.actionId,
    currentDescription,
    approval,
    attestation,
    acceptedFindings,
  );
  return persistAndBroadcastResolution(
    existing,
    decision,
    params,
    emit,
    dependencies,
    gateGeneration,
    gateParkRestore,
    learnings.releaseLearningsDraft,
  );
}

async function validatePreRestoreDecisionRequest(
  existing: Run,
  decision: RunDecision,
  params: RunResolveDecisionParams,
  dependencies: RunResolveDecisionDependencies,
): Promise<{ resumeNative: boolean; visualRepair: VisualRepairAdmission | undefined }> {
  if (decision.resolvedAt) throw new Error(`Decision already resolved`);
  // ADR-054 `free-slot`: refuse a park that is still LANDING before validating further.
  if (!needsGateParkRestore(existing)) assertNotGateParked(params.runId, existing);
  // Every pure request check runs BEFORE the restore: restoring claims a slot, boots resources,
  // and relaunches a runner, so a request that will be refused must not buy any of those effects.
  const resumeNative = assertDecisionActionShape(existing, decision, params);
  await assertFallbackStillAllowed(existing, decision, params.actionId);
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
      await import('../../run-engine/ready-gate.js');
    await reconcileUnconfirmedReviewStopsForPublicationGate(params.runId);
    await assertReviewRoundAvailable(getRun(params.runId)!);
    const history = reviewSequenceFromRequest(reviewRequest).some((row) => row.mode === 'warm')
      ? await getAllRunsWithArchived()
      : [];
    assertWarmReviewRequestAvailable(existing, reviewRequest, history, {
      requireRetainedSession: true,
    });
  }
  const visualRepair = await admitSendBackVisualRepair(existing, decision, params, dependencies);
  // A park that LANDED and freed the slot is restored rather than refused — still before
  // anything consumes the decision, so a refusal leaves it pending.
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
  return { resumeNative, visualRepair };
}

export async function runResolveDecision(
  params: RunResolveDecisionParams,
  emit: RunEmit,
  dependencies: RunResolveDecisionDependencies = {},
): Promise<RunResolveDecisionResult> {
  if (params.actionId === NATIVE_WORKER_RESUME_ACTION) {
    const { withRunTransition } = await import('../../run-lifecycle/transition-coordinator.js');
    return withRunTransition(params.runId, () => resolveRunDecision(params, emit, dependencies));
  }
  return resolveRunDecision(params, emit, dependencies);
}

export async function resolveRunDecision(
  params: RunResolveDecisionParams,
  emit: RunEmit,
  dependencies: RunResolveDecisionDependencies = {},
): Promise<RunResolveDecisionResult> {
  const existing = getRun(params.runId);
  if (!existing) throw new Error(`Run not found: ${params.runId}`);
  assertNativeRunOwner(existing);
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
  const approval = authorizePublishApproval(decision, params, dependencies);

  const special = await resolveResultOrOutputReviewDecision(existing, decision, params, emit);
  if (special) return special;
  const { resumeNative, visualRepair } = await validatePreRestoreDecisionRequest(
    existing,
    decision,
    params,
    dependencies,
  );
  const verifiedAttestationReceipt = buildVerifiedAttestationReceipt(approval, decision, params);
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
  const normalizedReviews = await validateInteractiveHandoffAndReviewLaunch(
    existing,
    decision,
    params,
    resumeNative,
    dependencies,
  );
  const consume = () =>
    consumeResolvedDecision({
      existing,
      decision,
      params,
      emit,
      dependencies,
      approval,
      resumeNative,
      visualRepair,
      normalizedReviews,
      currentDescription,
      gateGeneration,
      gatePayload,
      guardedAdvance,
      gateParkRestore,
    });
  if (
    guardedAdvance ||
    (existing.slotId && !resumeNative) ||
    params.actionId === RETROSPECTIVE_BATCH_EXTRACTED_ACTION
  ) {
    // Restore above owns its own machine transition. Only consumption enters
    // this coordinator, so a parked gate cannot deadlock through nested restore.
    const { withRunTransition } = await import('../../run-lifecycle/transition-coordinator.js');
    return withRunTransition(params.runId, consume);
  }
  return consume();
}
