import {
  PipelineSteps as PS,
  retainedWorkerLifetimeSessions,
  type Run,
  type RunDecision,
  type RunEngineState,
  type RunnerSessionUsage,
} from '@farmslot/protocol';

import { isGateDecision } from '../../../run-engine/gate-policy.js';
import { PROVIDER_FALLBACK_DECISION } from '../../../run-engine/provider-fallback.js';
import { type getRun, updateRunStep } from '../../../runs/store.js';

export function freshDispatchEngineStateForReplay(
  engineState: RunEngineState | undefined,
  freshDispatch: boolean | undefined,
): RunEngineState | undefined {
  if (!freshDispatch) return engineState;
  const flags = { ...engineState?.flags };
  delete flags.warmSessionReuse;
  delete flags.warmHandoffSucceeded;
  // A fresh dispatch starts a new task identity, so its own dispatch opens the evidence window.
  const { taskExecution: _resumedTask, ...rest } = engineState ?? {};
  return { ...rest, flags };
}

export function partitionReplayGateDecisions(
  decisions: RunDecision[],
  superseded: readonly RunDecision[],
  keep: ((decision: RunDecision) => boolean) | undefined,
): { retained: RunDecision[]; retiringGates: RunDecision[] } {
  if (!keep) return { retained: decisions, retiringGates: [...superseded] };
  const supersededIds = new Set(superseded.map(({ id }) => id));
  const retained: RunDecision[] = [];
  const retiringGates: RunDecision[] = [];
  for (const decision of decisions) {
    const audited = supersededIds.has(decision.id);
    const kept = audited || keep(decision);
    if (kept) retained.push(decision);
    if (decision.payload?.kind === 'ready' && (audited || !kept)) retiringGates.push(decision);
  }
  return { retained, retiringGates };
}

export function replayGateReceipts(
  runId: string,
  retiringGates: readonly RunDecision[],
): RunnerSessionUsage[] {
  const receipts: RunnerSessionUsage[] = [];
  for (const decision of retiringGates) {
    if (decision.payload?.kind !== 'ready') continue;
    for (const review of decision.payload.reviews ?? []) {
      const observations = [
        { usage: review.usage, trace: review.session, sessionId: review.reviewerSessionId },
        ...(review.attempts ?? []).map(({ usage, session }) => ({
          usage,
          trace: session,
          sessionId: session?.sessionId,
        })),
      ];
      for (const { usage, trace, sessionId } of observations) {
        if (!usage) continue;
        receipts.push({
          ...usage,
          role: 'review',
          runner: usage.runner ?? trace?.runner ?? review.runner,
          runnerSessionId: usage.runnerSessionId ?? trace?.sessionId ?? sessionId,
          includesPriorRunLifetime:
            usage.includesPriorRunLifetime ||
            (trace?.priorRunId && trace.priorRunId !== runId ? true : undefined),
        });
      }
    }
  }
  return receipts;
}

export function retainReplayLifetimeUsage(
  run: Run,
  inherited = retainedWorkerLifetimeSessions(run),
): Run['sessionUsage'] {
  const rows = run.sessionUsage;
  if (!inherited.size || !rows) return rows;
  const needsRetention = (row: RunnerSessionUsage) =>
    row.scope !== 'run-delta' &&
    !row.includesPriorRunLifetime &&
    Boolean(row.runnerSessionId && inherited.has(row.runnerSessionId));
  return rows.some(needsRetention)
    ? rows.map((row) => (needsRetention(row) ? { ...row, includesPriorRunLifetime: true } : row))
    : rows;
}

export function hasActiveReviewFix(run: Pick<Run, 'agentContexts'>): boolean {
  return activeReviewFixTaskFile(run) !== undefined;
}

/** A fix pass its worker blocked, which the review step still holds for delivery. */
export function blockedReviewFixTaskFile(
  run: Pick<Run, 'agentContexts' | 'steps'>,
): string | undefined {
  const review = run.steps.find((step) => step.name === PS.REVIEW);
  if (
    review?.outputs?.verdict !== 'blocked' ||
    (review.outputs.recoveryContinuationPending !== true && review.outputs.feedbackSent !== true)
  )
    return undefined;
  return (
    (run.agentContexts ?? []).find(
      (context) =>
        context.role === 'review-fix' && context.status === 'blocked' && context.taskFile?.trim(),
    )?.taskFile ?? undefined
  );
}

export function activeReviewFixTaskFile(run: Pick<Run, 'agentContexts'>): string | undefined {
  return (
    (run.agentContexts ?? [])
      .filter(
        (context) =>
          context.role === 'review-fix' &&
          (context.status === 'launching' ||
            context.status === 'working' ||
            context.status === 'waiting') &&
          Boolean(context.taskFile?.trim()),
      )
      .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))[0]?.taskFile ??
    undefined
  );
}

/** A fix the replay keeps stays charged. Its turn is not adopted: a replay ends an eval's. */
export function reviewFixChargeForReplay(
  { reviewFixRetry }: RunEngineState,
  activeFixTaskFile: string | undefined,
): RunEngineState['reviewFixRetry'] {
  return activeFixTaskFile && reviewFixRetry
    ? { attempt: reviewFixRetry.attempt, retryCount: reviewFixRetry.retryCount }
    : undefined;
}

export function resetPublishGateApprovalForReplay(
  engineState: RunEngineState | undefined,
  preservePendingReviewPlan = false,
): RunEngineState | undefined {
  if (!engineState?.publishGate) return engineState;
  const {
    approvedAt: _approvedAt,
    approvedPackageHash: _approvedPackageHash,
    reviewRecovery: _reviewRecovery,
    reviewSequence,
    reviewSequenceRequestedAt,
    reviewSequenceContext,
    ...publishGateWithoutApproval
  } = engineState.publishGate;
  return {
    ...engineState,
    publishGate: {
      ...publishGateWithoutApproval,
      ...(preservePendingReviewPlan
        ? { reviewSequence, reviewSequenceRequestedAt, reviewSequenceContext }
        : {}),
      publicationStatus: 'not_published',
    },
  };
}

export function normalizeReplayPrerequisites(
  runId: string,
  existing: NonNullable<ReturnType<typeof getRun>>,
  flowSteps: readonly string[] | undefined,
  targetIdx: number,
  replayStepName: string,
  deferredStepName?: string,
): void {
  if (!flowSteps || targetIdx <= 0) return;
  const now = new Date().toISOString();
  for (let i = 0; i < targetIdx; i++) {
    const stepName = flowSteps[i];
    // A deferred prerequisite is owned by a later write that only lands once the
    // replay has actually claimed its slot; normalizing it here would persist a
    // completed step for a replay that can still be refused.
    if (stepName === deferredStepName) continue;
    const prior = existing.steps.find((candidate) => candidate.name === stepName);
    if (!prior || prior.status === 'done' || prior.status === 'pending') continue;
    updateRunStep(runId, stepName, {
      status: 'done',
      completedAt: prior.completedAt ?? now,
      detail: `Normalized stale ${prior.status} prerequisite before replay from ${replayStepName}`,
      outputs: {
        ...(prior.outputs ?? {}),
        replayPrerequisiteNormalized: true,
        normalizedFromStatus: prior.status,
        normalizedForReplayStep: replayStepName,
      },
    });
  }
}

/**
 * Eval replays normally restart from prepare so the eval harness is
 * reinstalled. An adopted task signal proves the original worker is live and
 * already running on a prepared slot; rerouting it to prepare would reset the
 * dispatch step and launch a second worker over it. Adoption therefore wins.
 * A completion send-back or operator message to the retained worker is the same case.
 */
export function shouldRerouteEvalReplayToPrepare(input: {
  evalExperiment: boolean;
  adoptedLiveWorker: boolean;
  targetIdx: number;
  prepareIdx: number;
  monitorIdx: number;
}): boolean {
  if (!input.evalExperiment || input.adoptedLiveWorker) return false;
  return (
    input.targetIdx >= 0 &&
    input.prepareIdx >= 0 &&
    input.monitorIdx >= 0 &&
    input.targetIdx > input.prepareIdx &&
    input.targetIdx <= input.monitorIdx
  );
}

// Index of the pipeline step that produces a given decision, using the
// DecisionType prefix convention (monitor_* → MONITOR, ci_* → CI_WATCH), the provider
// fallback card DISPATCH opens, and the
// cards HUMAN_GATE presents (gate and no-change decisions). Returns -1 for types
// whose ownership is not step-scoped; the completion/gate clearing branches
// handle those. A replay re-runs every step from its target onward, so a
// still-open decision owned by one of those re-run steps is stale and must be
// dropped — otherwise a monitor handoff from a prior generation lingers after a
// replay from prepare and re-blocks the reset run, and an open gate card's
// readiness refresh moves the replayed run to blocked (F324).
export function decisionOwningStepIndex(
  type: RunDecision['type'],
  flowSteps: readonly string[] | undefined,
): number {
  if (!flowSteps) return -1;
  if (type.startsWith('monitor_')) return flowSteps.indexOf(PS.MONITOR);
  if (type.startsWith('ci_')) return flowSteps.indexOf(PS.CI_WATCH);
  if (type === PROVIDER_FALLBACK_DECISION) return flowSteps.indexOf(PS.DISPATCH);
  if (isGateDecision({ type }) || type === 'engine_no_change')
    return flowSteps.indexOf(PS.HUMAN_GATE);
  return -1;
}
