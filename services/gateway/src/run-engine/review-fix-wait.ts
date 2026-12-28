// review-fix-wait.ts: which waits of the REVIEW step a gateway restart resumes.
import { type AgentContext, PipelineSteps as S, type Run } from '@farmslot/protocol';

import { getRun, persistRunNow, updateRun } from '../runs/store.js';

import { suspendStepDrainDuringWait } from './drain-admission.js';

/**
 * Startup recovery re-enters REVIEW for this run, which consumes the retained fix signal or waits
 * for it again. An open output review only acknowledges the worker's report and no step awaits
 * it, so it does not hold the fix wait as a blocking decision.
 */
export function restartReentersReviewFix(run: Run): boolean {
  return (
    (run.status === 'fixing' || run.status === 'reconciling') &&
    run.steps.some((step) => step.name === S.REVIEW && step.status === 'running') &&
    !run.decisions.some(
      (decision) => !decision.resolvedAt && decision.payload?.kind !== 'output-review',
    )
  );
}

/** The open fix pass whose worker accepted exactly this turn. */
function acceptedFixContext(run: Run, turnToken: string): AgentContext | undefined {
  const fix = run.agentContexts?.find(
    (context) => context.role === 'review-fix' && context.status === 'working',
  );
  if (run.transport === 'native') return fix?.nativeCommandId === turnToken ? fix : undefined;
  return fix?.promptAcceptance?.turnToken === turnToken &&
    fix.promptAcceptance.deliveryStartedAt === fix.promptDeliveryStartedAt
    ? fix
    : undefined;
}

/** An eval trial's fix turn is resumable only while it is open; other eval reviews have none. */
function evalFixTurnIsOpen(run: Run): boolean {
  const trial = run.engineState?.evalExperiment;
  return !trial || Boolean(trial.blind?.fixTurnStartedAt && !trial.blind.fixTurn);
}

function restartResumesFixTurn(run: Run, acceptedTurnToken: string | undefined): boolean {
  return Boolean(
    acceptedTurnToken &&
    evalFixTurnIsOpen(run) &&
    restartReentersReviewFix(run) &&
    acceptedFixContext(run, acceptedTurnToken),
  );
}

const fixAttempt = (run: Run): number => run.engineState?.reviewFixAttempt ?? 0;

/** The charged passes a fix wait recorded for the attempt that recovery resumes. */
export function recordedFixRetryCount(run: Run | undefined): number | undefined {
  const recorded = run?.engineState?.reviewFixRetry;
  return run && recorded?.attempt === fixAttempt(run) ? recorded.retryCount : undefined;
}

/**
 * The fix turn an interrupted wait left open. A wait records its turn only after the delivery was
 * confirmed, so this turn reached the worker and can be adopted without sending it again.
 */
export function recordedFixTurn(
  run: Run,
): { contextId: string; turnToken: string; retryCount: number } | undefined {
  const recorded = run.engineState?.reviewFixRetry;
  if (!recorded?.turnToken || recorded.attempt !== fixAttempt(run)) return undefined;
  const { turnToken, retryCount } = recorded;
  const fix = acceptedFixContext(run, turnToken);
  return fix && { contextId: fix.id, turnToken, retryCount };
}

/**
 * Wait for a worker's fix signal, outside the drain census when a restart would resume the wait.
 *
 * Suspended: only the poll for REVIEW-FIX-SIGNAL.json, once the worker accepted the fix. The
 * worker runs detached, the poll changes nothing, and recovery adopts the recorded turn. That
 * includes a blind eval trial, whose fix turn `runEvalFixTurn` resumes.
 *
 * Never suspended, so a drain still waits for them:
 * - launching or relaunching the worker, delivering feedback, and everything after the signal
 *   (fix delta, checklist restore, re-review);
 * - an unconfirmed delivery: after a restart, recovery may fail it to an operator card;
 * - a publication-gate fix (HUMAN_GATE), which recovers through its own watcher and can run
 *   beside an open operator card on the same step;
 * - a run whose record could not be written: a restart would reload an older state;
 * - a running reviewer (`reviewing`). Recovery reattaches to a live native one, but its wait also
 *   refuses runner approvals, sends completion turns and stops the reviewer, so it is not idle.
 */
export async function awaitReviewFixSignal<T>(
  runId: string,
  acceptedTurnToken: string | undefined,
  /** Automatic fix passes charged so far, this one included. */
  retryCount: number,
  wait: () => Promise<T>,
): Promise<T> {
  const run = getRun(runId);
  if (!run || !restartResumesFixTurn(run, acceptedTurnToken)) return wait();
  const recorded = updateRun(runId, {
    engineState: {
      ...run.engineState,
      reviewFixRetry: { attempt: fixAttempt(run), retryCount, turnToken: acceptedTurnToken },
    },
  });
  try {
    // The acceptance and status reached the store in memory; the gateway may exit once suspended.
    await persistRunNow(recorded, 'review-fix wait', true);
  } catch {
    // persistRunNow reported it. The wait itself is unharmed: it only stays in the drain census.
    return wait();
  }
  const current = getRun(runId);
  return current && restartResumesFixTurn(current, acceptedTurnToken)
    ? suspendStepDrainDuringWait(wait)
    : wait();
}
