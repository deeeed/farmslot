import type { ScriptedRunnerConfig } from '../agents.js';

import type { ResultDecisionPayload, RunDecision } from './decisions.js';
import {
  DEFAULT_DEV_INTERACTIVE_PROFILE,
  FLOW_STEPS,
  type PipelineStep,
  PipelineSteps,
} from './flows.js';
import type { Run } from './run.js';
import { isTerminalRunStatus, type RunStep } from './status.js';

/** A closed execution can retain partial or failed validation. Legacy done runs
 * without an outcome keep their previous successful interpretation. A result
 * decision settles it: an accepted result succeeds, a closed one does not. */
export function isSuccessfulRun(
  run: Pick<Run, 'status' | 'metrics'> & Partial<Pick<Run, 'resultDecisionReceipt'>>,
): boolean {
  if (run.status !== 'done' || run.metrics.outcome === 'unjudged') return false;
  // Only Accept and Close decide; after a send-back the later outcome does.
  if (run.resultDecisionReceipt?.action === 'accept-result') return true;
  if (run.resultDecisionReceipt?.action === 'close-result') return false;
  return !run.metrics.outcome || run.metrics.outcome === 'success';
}

/** A run held for a person's decision on a result it delivered (ADR-065 Amendment 7). */
export function isHeldForResultDecision(run: Pick<Run, 'status'>): boolean {
  return run.status === 'needs-decision';
}

export type ResultDecision = RunDecision & { payload: ResultDecisionPayload };

function isPendingResultDecision(decision: RunDecision): decision is ResultDecision {
  return !decision.resolvedAt && decision.payload?.kind === 'result-decision';
}

/** The run's pending result decision: the newest unresolved one. */
export function pendingResultDecision(
  run: Pick<Run, 'decisions'> | null | undefined,
): ResultDecision | undefined {
  const decisions = run?.decisions ?? [];
  for (let index = decisions.length - 1; index >= 0; index--) {
    const decision = decisions[index];
    if (isPendingResultDecision(decision)) return decision;
  }
  return undefined;
}

/** Retire every pending result decision, so a run held again or replayed has at most one. */
export function supersedePendingResultDecisions(
  decisions: readonly RunDecision[],
  at: string,
): RunDecision[] {
  return decisions.map((decision) =>
    isPendingResultDecision(decision)
      ? { ...decision, resolvedAt: at, resolvedAction: 'superseded' }
      : decision,
  );
}

/**
 * The worker delivered a result (ADR-065 Amendment 7): it signalled complete or
 * done, the gateway verified its push or commit where the flow requires one, and
 * the output capture recorded its artifacts.
 */
export function hasDeliveredResult(
  run: Pick<Run, 'steps' | 'output'>,
  verificationMode: 'push' | 'commit' | 'none',
): boolean {
  const monitor = run.steps.find((step) => step.name === PipelineSteps.MONITOR)?.outputs;
  const signal = (monitor?.workerSignal as { status?: unknown } | undefined)?.status;
  if (signal !== 'complete' && signal !== 'done') return false;
  if (
    verificationMode !== 'none' &&
    (monitor?.pushVerification as { verified?: unknown } | undefined)?.verified !== true
  )
    return false;
  return Boolean(run.output?.manifestDigest) && !run.output?.captureError;
}

/**
 * A blocked run the engine has nothing left to advance: no step is running, no
 * decision is pending, and no failed step still carries an uncertain-delivery
 * marker (that run keeps its slot and runner for operator reconciliation). A
 * worker `blocked` signal or an engine block leaves this shape. The operator
 * may retry it via step replay, or archive it while keeping the blocked
 * outcome in history.
 * Shared by the gateway archive guard and the UI so both agree on eligibility.
 */
export function isSettledBlockedRun(
  run: Pick<Run, 'status' | 'steps'> & { decisions?: ReadonlyArray<{ resolvedAt?: string }> },
): boolean {
  if (run.status !== 'blocked') return false;
  const steps = run.steps ?? [];
  const decisions = run.decisions ?? [];
  if (steps.some((step) => step.status === 'running')) return false;
  if (decisions.some((decision) => !decision.resolvedAt)) return false;
  // An uncertain prompt delivery blocks the run while deliberately keeping its
  // slot and runner: the prompt may be executing. That run is held for
  // operator reconciliation, not settled, so archiving it would orphan a live
  // worker on a slot the reconciler then republishes.
  // The marker lives on the step that failed; adoption recovery flips that
  // step to done and keeps the marker, so status is part of the test.
  return !steps.some((step) => {
    if (step.status !== 'failed') return false;
    const outputs = step.outputs ?? {};
    return (
      Boolean(outputs.promptDeliveryUncertain) || Boolean(outputs.nativeWorkerOperationUncertain)
    );
  });
}

/**
 * Runs the gateway lets `run.archive` evict: terminal (`done`, `failed`, `cancelled`), or a
 * settled blocked run with nothing left to advance. Shared by the gateway, Command Center, and
 * Companion so every surface agrees on eligibility.
 */
export function isArchivableRun(
  run: Pick<Run, 'status' | 'steps'> & { decisions?: ReadonlyArray<{ resolvedAt?: string }> },
): boolean {
  return isTerminalRunStatus(run.status) || isSettledBlockedRun(run);
}

/**
 * The failed step whose run keeps its worker and slot: a COMPLETE or FINALIZE that recorded a
 * refused completion prerequisite, or the REVIEW of an eval trial whose frozen first output can
 * still be judged by replaying it.
 */
export function refusedCompletionStep(
  run: Pick<Run, 'status'> & Partial<Pick<Run, 'steps'>>,
): RunStep | undefined {
  if (run.status !== 'failed' && run.status !== 'needs-decision') return undefined;
  return run.steps?.find(
    (step) =>
      step.status === 'failed' &&
      (step.name === PipelineSteps.REVIEW
        ? run.status === 'failed' && step.outputs?.frozenReviewRefusal !== undefined
        : (step.name === PipelineSteps.COMPLETE || step.name === PipelineSteps.FINALIZE) &&
          step.outputs?.gatePrerequisiteRefusal !== undefined),
  );
}

/**
 * A refused COMPLETE the engine is still sending back to its worker by itself. With neither
 * its decision nor the send-back's marker, someone else answered it and a person decides.
 */
export function isStaleReceiptSendBackHold(
  run: Pick<Run, 'status' | 'steps' | 'decisions' | 'engineState'>,
): boolean {
  return (
    isHeldForResultDecision(run) &&
    run.engineState?.staleReceiptHold !== undefined &&
    refusedCompletionStep(run)?.name === PipelineSteps.COMPLETE &&
    (pendingResultDecision(run) !== undefined || run.engineState.staleReceiptSendBack !== undefined)
  );
}

/**
 * The run as a person may act on it. The decision behind the engine's own send-back is not
 * theirs until the engine hands the hold over, so every read leaves it out until then.
 */
export function operatorRunView<
  T extends Pick<Run, 'status' | 'steps' | 'decisions' | 'engineState'>,
>(run: T): T {
  const automatic = isStaleReceiptSendBackHold(run) ? pendingResultDecision(run) : undefined;
  return automatic
    ? { ...run, decisions: run.decisions.filter((decision) => decision !== automatic) }
    : run;
}

/** A failed deterministic gate keeps its resources until an operator settles or replays it. */
export function isCompletionPrerequisiteFailure(
  run: Pick<Run, 'status'> & Partial<Pick<Run, 'steps'>>,
): boolean {
  return refusedCompletionStep(run) !== undefined;
}

/**
 * A refused completion prerequisite whose retained resources are gone: the named
 * forced slot release stamps `gatePrerequisiteDiscardedAt` on the refused step, and
 * archive stamps `archivedAt`. The refusal itself stays on the step as history.
 */
export function isSettledCompletionFailure(
  run: Pick<Run, 'status'> & Partial<Pick<Run, 'steps' | 'archivedAt'>>,
): boolean {
  const refused = refusedCompletionStep(run);
  return (
    refused !== undefined &&
    (Boolean(run.archivedAt) || refused.outputs?.gatePrerequisiteDiscardedAt !== undefined)
  );
}

/** Execution can settle before an unarchived failure leaves the Active list. */
export function hasUnsettledRunExecution(
  run: Pick<Run, 'status'> & Partial<Pick<Run, 'steps' | 'archivedAt'>>,
): boolean {
  return (
    !isTerminalRunStatus(run.status) ||
    (isCompletionPrerequisiteFailure(run) && !isSettledCompletionFailure(run))
  );
}

/**
 * A run every active run list shows: nonterminal, or failed and not archived.
 * Failures stay visible until someone archives them, even after resources are
 * released. The gateway's `run.list` `active` filter, Command Center and
 * Companion all use this rule.
 */
export function isActiveListRun(
  run: Pick<Run, 'status'> & Partial<Pick<Run, 'steps' | 'archivedAt'>>,
): boolean {
  return !isTerminalRunStatus(run.status) || (run.status === 'failed' && !run.archivedAt);
}

export function runOutputCloseUnavailableReason(run: Run): string | null {
  if (!run.metrics.outcome) return 'Record the worker outcome before closing execution.';
  if (run.park && !['restored', 'cancelled'].includes(run.park.phase))
    return 'Restore or cancel the machine pause before closing this execution.';
  if (
    run.completionPolicy !== 'artifact-only' ||
    run.lane === 'comparison' ||
    run.engineState?.evalExperiment ||
    run.reviewWorkspace ||
    run.readOnly
  )
    return 'This workflow uses its existing completion gate.';
  if (run.status === 'done' && run.output?.closedAt) return null;
  if (
    !run.output?.workerFinished ||
    !['blocked', 'failed', 'paused', 'done'].includes(run.status) ||
    run.steps.some((step) => step.status === 'running')
  )
    return 'Wait for the worker and its execution steps to finish.';
  if (!run.output.reportPath || run.output.captureError)
    return 'Refresh the retained report before closing execution.';
  if (
    run.decisions.some(
      (decision) =>
        !decision.resolvedAt &&
        decision.payload?.kind !== 'output-review' &&
        decision.type !== 'retrospective',
    )
  )
    return 'Resolve the other pending run decisions first.';
  return null;
}

/** Workflow-owned output review policy, shared by planning and retained output presentation. */
export function runOutputReviewEnabled(
  run: Pick<Run, 'completionPolicy' | 'lane' | 'engineState' | 'reviewWorkspace'> &
    Partial<Pick<Run, 'flowType'>>,
): boolean {
  return (
    run.flowType !== 'pr-complete' &&
    run.completionPolicy === 'artifact-only' &&
    run.lane !== 'comparison' &&
    !run.engineState?.evalExperiment &&
    !run.reviewWorkspace
  );
}

export function isInteractiveDevRun(run: Pick<Run, 'flowType' | 'mode'>): boolean {
  return run.flowType === 'dev' && run.mode === 'interactive';
}

export function isLightweightInteractiveDevRun(
  run: Pick<Run, 'flowType' | 'mode' | 'devInteractiveProfile'>,
): boolean {
  return isInteractiveDevRun(run) && run.devInteractiveProfile === DEFAULT_DEV_INTERACTIVE_PROFILE;
}

/** A scripted command run has no worker; with artifact-only completion, its command's result is its proof. */
export function isArtifactOnlyScriptedCommandRun<
  T extends Pick<Run, 'scripted' | 'completionPolicy'> & {
    metrics?: Pick<Run['metrics'], 'runner'>;
  },
>(run: T): run is T & { scripted: Extract<ScriptedRunnerConfig, { mode: 'command' }> } {
  return (
    run.metrics?.runner === 'scripted' &&
    run.scripted?.mode === 'command' &&
    run.completionPolicy === 'artifact-only'
  );
}

/** The flow owns its pipeline; acceptance evidence never adds a reviewer. */
export function pipelineStepsForRun(
  run: Pick<Run, 'flowType' | 'acceptanceContractVersion'> & Partial<Pick<Run, 'engineState'>>,
): PipelineStep[] {
  const steps = FLOW_STEPS[run.flowType];
  if (run.flowType === 'qa' && run.engineState?.evalExperiment?.blind?.proof) {
    const measured = [...steps];
    measured.splice(measured.indexOf(PipelineSteps.MONITOR) + 1, 0, PipelineSteps.REVIEW);
    return measured;
  }
  return steps;
}
