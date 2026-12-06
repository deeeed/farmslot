// Consumption-phase probes, side-effect commits, and resolution persistence helpers.
import {
  assertReviewCurationFresh,
  Events,
  INTERACTIVE_HANDOFF_EXTEND_ACTION,
  interactiveHandoffAllowsExtend,
  isTerminalRunStatus,
  PUBLICATION_REVIEW_LAUNCH_REJECTION_CODES,
  RETROSPECTIVE_BATCH_EXTRACTED_ACTION,
  type ReviewStatus,
  type Run,
  type RunDecision,
  type RunResolveDecisionParams,
  type RunResolveDecisionResult,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../../core/method-error.js';
import { requiresPublicationApproval } from '../../run-completion/orchestrator.js';
import { readReadyGatePreparedPackage } from '../../run-completion/ready-gate-package.js';
import { isHumanGateReviewRequestAction } from '../../run-engine/decision-replay.js';
import {
  hasEngineDecisionWaiter,
  recordDecisionResolution,
} from '../../run-engine/engine-decisions.js';
import { isGateDecision, isPublishApprovalAction } from '../../run-engine/gate-policy.js';
import { recordPublicationApproval } from '../../run-engine/publication-finalization.js';
import {
  normalizeExhaustedReviewContinuationsForRun,
  projectExhaustedReviewContinuationsForRun,
} from '../../run-engine/recover-inflight-reviews.js';
import { assertReviewLaunchStateForSlot } from '../../run-engine/review-launch-gate.js';
import { runSupersededSince } from '../../run-engine/run-generation.js';
import {
  persistMonitorWindowStart,
  readFreshTerminalSignalForRun,
} from '../../run-engine/run-monitor.js';
import {
  activeVisualRepair,
  reserveVisualRepair,
  type VisualRepairAdmission,
} from '../../run-engine/visual-repair.js';
import { WORKER_QUESTION_CLOSED_ACTION } from '../../run-engine/worker-question.js';
import { getRun, persistRunNow, updateRun } from '../../runs/store.js';

import type { RunEmit } from './create-types.js';
import { continueResolvedRunDecision } from './decision-continue.js';
import {
  assertTriageDecisionReference,
  currentTriageSnapshot,
} from './decision-triage-and-special.js';
import {
  assertDecisionStillUnresolved,
  assertNotGateParked,
  type RunResolveDecisionDependencies,
  unwaitedGateActionBlocker,
} from './decision-types.js';
import { triggerImprovementAnalysis } from './propose-improvement.js';

async function readPreparedPackageForReviewLaunch(run: Run) {
  try {
    return await readReadyGatePreparedPackage(run);
  } catch (error) {
    console.warn(
      `[run] failed to read prepared package for review launch on ${run.id.slice(0, 8)}: ${(error as Error).message}`,
    );
    return undefined;
  }
}

export async function validateInteractiveHandoffAndReviewLaunch(
  existing: Run,
  decision: RunDecision,
  params: RunResolveDecisionParams,
  resumeNative: boolean,
  dependencies: RunResolveDecisionDependencies,
): Promise<ReviewStatus[] | undefined> {
  const skipHandoffSignal =
    params.actionId === 'abort' ||
    resumeNative ||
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
  if (
    decision.type !== 'engine_human_gate' ||
    !isHumanGateReviewRequestAction(params.actionId) ||
    !requiresPublicationApproval(existing)
  ) {
    return undefined;
  }
  if (!existing.slotId) {
    throw new GatewayMethodError(
      PUBLICATION_REVIEW_LAUNCH_REJECTION_CODES.launchRejected,
      'Publication review launch requires an assigned slot',
      {
        userAction: 'Restore or assign the run slot before requesting another independent review.',
      },
    );
  }
  // Read-only projection for the launch assertion. The WRITE that normalizing
  // performs is deferred to commitVisualRepairAndReviewCleanup, after the
  // consumption-point park fence — otherwise a park landing during the awaited
  // assertion would leave this run mutated by a resolve that was then refused.
  const normalizedReviews = projectExhaustedReviewContinuationsForRun(existing.id);
  await (dependencies.assertReviewLaunchAllowed ?? assertReviewLaunchStateForSlot)(
    normalizedReviews,
    existing.slotId,
    await readPreparedPackageForReviewLaunch(getRun(existing.id)!),
    getRun(existing.id)!,
  );
  return normalizedReviews;
}

export async function runPreConsumptionProbes(
  existing: Run,
  decision: RunDecision,
  params: RunResolveDecisionParams,
  resumeNative: boolean,
  dependencies: RunResolveDecisionDependencies,
): Promise<RunDecision> {
  // Re-read from the store so the first concurrent resolution wins, and re-check
  // at the consumption point in case a park landed during any awaited pre-check.
  assertDecisionStillUnresolved(params.runId, params.decisionId);
  assertNotGateParked(params.runId, getRun(params.runId)!);
  if (existing.slotId && params.actionId !== 'abort' && decision?.type !== 'retrospective') {
    const { ensureWorkerContinuationReady } = await import('../../runners/continuation-ready.js');
    await ensureWorkerContinuationReady(existing.slotId, existing.id);
    assertDecisionStillUnresolved(params.runId, params.decisionId);
    assertNotGateParked(params.runId, getRun(params.runId)!);
  }
  if (resumeNative) {
    const { resumeNativeWorkerDecision } = await import('./native-worker-decision.js');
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
  const refreshed = getRun(params.runId)!.decisions.find(
    (candidate) => candidate.id === params.decisionId,
  )!;
  if (params.actionId === 'post' && refreshed.payload?.kind === 'review')
    assertReviewCurationFresh(refreshed.payload, params.selectionData);
  return refreshed;
}

export function assertGateDecisionConsumable(
  decision: RunDecision,
  params: RunResolveDecisionParams,
  gateGeneration: number,
): void {
  if (!isGateDecision(decision)) return;
  const current = getRun(params.runId)!;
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

export function commitVisualRepairAndReviewCleanup(
  decision: RunDecision,
  params: RunResolveDecisionParams,
  visualRepair: VisualRepairAdmission | undefined,
  normalizedReviews: ReviewStatus[] | undefined,
): void {
  if (visualRepair) {
    const fresh = getRun(params.runId)!;
    const repairs = fresh.engineState?.publishGate?.visualRepairs ?? [];
    const reuse = repairs.find(({ repairId }) => repairId === visualRepair.scope.repairId);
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
}

/**
 * Human gate for routed domain drafts: bind the consumed feedback to the rule
 * BEFORE resolving, so a ledger failure leaves the card pending instead of
 * recording an approval with no trace. Serialized per card until persisted.
 */
export async function beginLearningsDraftIfApplicable(
  existing: Run,
  decision: RunDecision,
  params: RunResolveDecisionParams,
): Promise<{ decision: RunDecision; releaseLearningsDraft: (() => void) | null }> {
  if (decision.type !== 'engine_learnings_draft') {
    return { decision, releaseLearningsDraft: null };
  }
  const { beginLearningsDraftResolution, recordLearningsDraftLanded } =
    await import('../../intelligence/learnings-router.js');
  const releaseLearningsDraft = beginLearningsDraftResolution(params.decisionId);
  if (params.actionId === 'landed') {
    try {
      // A dismiss that won the lock during the import above already resolved the card.
      assertDecisionStillUnresolved(params.runId, params.decisionId);
      await recordLearningsDraftLanded(existing, decision);
      assertDecisionStillUnresolved(params.runId, params.decisionId);
      // A writer can replace the card's object during the await: write to the stored one.
      decision = getRun(params.runId)!.decisions.find((entry) => entry.id === params.decisionId)!;
    } catch (err) {
      releaseLearningsDraft();
      throw err;
    }
  }
  return { decision, releaseLearningsDraft };
}

export async function persistAndBroadcastResolution(
  existing: Run,
  decision: RunDecision,
  params: RunResolveDecisionParams,
  emit: RunEmit,
  dependencies: RunResolveDecisionDependencies,
  gateGeneration: number,
  gateParkRestore: RunResolveDecisionResult['gateParkRestore'],
  releaseLearningsDraft: (() => void) | null,
): Promise<RunResolveDecisionResult> {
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

  const updated = getRun(params.runId) ?? existing;
  emit(Events.RUN_UPDATED, { run: updated });
  emit(Events.RUN_DECISION_RESOLVED, {
    runId: params.runId,
    decisionId: params.decisionId,
    actionId: params.actionId,
  });
  if (decision.type === 'retrospective' && params.actionId === 'accept') {
    void triggerImprovementAnalysis(params.runId, existing).catch((err) => {
      console.warn(
        `[run] improvement analysis kickoff failed for ${params.runId.slice(0, 8)}: ${(err as Error).message}`,
      );
    });
  }
  return { run: updated, ...(gateParkRestore ? { gateParkRestore } : {}) };
}
