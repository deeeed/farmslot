import { isLeadDrivenRun, type Run } from '@farmslot/protocol';

import { reconcileRunPosture } from './resource-posture.js';

/** A held completion waits on a person or a lead: tell the lead, then shed what the wait does not need. */
export async function settleHeldCompletion(
  run: Run,
  signal: { status: string; reason?: string; timestamp?: string },
): Promise<void> {
  if (isLeadDrivenRun(run)) {
    const { reportLeadDrivenCompletion } = await import('../native-control/lead-driven-worker.js');
    reportLeadDrivenCompletion(run.id, signal);
  }
  await reconcileRunPosture({ runId: run.id, boundary: 'operator-wait' });
}
