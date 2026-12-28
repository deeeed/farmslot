// review-fix-wait.ts: which waits of the REVIEW step a gateway restart resumes.
import { PipelineSteps as S, type Run } from '@farmslot/protocol';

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
 * - a running reviewer (`reviewing`). Recovery reattaches to a live native one, but its wait also
 *   refuses runner approvals, sends completion turns and stops the reviewer, so it is not idle.
 */
export function awaitReviewFixSignal<T>(
  run: Run | undefined,
  acceptedTurnToken: string | undefined,
  wait: () => Promise<T>,
): Promise<T> {
  const resumable =
    run &&
    acceptedTurnToken &&
    !run.engineState?.evalExperiment &&
    restartReentersReviewFix(run) &&
    fixTurnAcceptanceIsRecorded(run, acceptedTurnToken);
  return resumable ? suspendStepDrainDuringWait(wait) : wait();
}
