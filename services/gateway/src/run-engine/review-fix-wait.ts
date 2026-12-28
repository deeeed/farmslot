// review-fix-wait.ts: which waits of the REVIEW step a gateway restart resumes.
import { PipelineSteps as S, type Run } from '@farmslot/protocol';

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

/** The run durably records that its worker accepted exactly this fix turn. */
function fixTurnAcceptanceIsRecorded(run: Run, turnToken: string): boolean {
  const fix = run.agentContexts?.find(
    (context) => context.role === 'review-fix' && context.status === 'working',
  );
  if (!fix) return false;
  if (run.transport === 'native') return fix.nativeCommandId === turnToken;
  return (
    fix.promptAcceptance?.turnToken === turnToken &&
    fix.promptAcceptance.deliveryStartedAt === fix.promptDeliveryStartedAt
  );
}

function restartResumesFixTurn(run: Run, acceptedTurnToken: string | undefined): boolean {
  return Boolean(
    acceptedTurnToken &&
    !run.engineState?.evalExperiment &&
    restartReentersReviewFix(run) &&
    fixTurnAcceptanceIsRecorded(run, acceptedTurnToken),
  );
}

const fixAttempt = (run: Run): number => run.engineState?.reviewFixAttempt ?? 0;

/** The charged passes a fix wait recorded for the attempt that recovery resumes. */
export function recordedFixRetryCount(run: Run | undefined): number | undefined {
  const recorded = run?.engineState?.reviewFixRetry;
  return run && recorded?.attempt === fixAttempt(run) ? recorded.retryCount : undefined;
}

/**
 * Wait for a worker's fix signal, outside the drain census when a restart would resume the wait.
 *
 * Suspended: only the poll for REVIEW-FIX-SIGNAL.json, once the worker accepted the fix. The
 * worker runs detached, the poll changes nothing, and recovery adopts the recorded turn.
 *
 * Never suspended, so a drain still waits for them:
 * - launching or relaunching the worker, delivering feedback, and everything after the signal
 *   (fix delta, checklist restore, re-review);
 * - an unconfirmed delivery: after a restart, recovery may fail it to an operator card;
 * - an eval trial: a restart ends its fix turn, and the trial keeps only the earlier rounds;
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
    engineState: { ...run.engineState, reviewFixRetry: { attempt: fixAttempt(run), retryCount } },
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
