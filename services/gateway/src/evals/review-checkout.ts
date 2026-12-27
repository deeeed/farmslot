// A review trial's checkout is supplied material: it must still be untouched once its worker stops.
import { getRun, persistRunNow } from '../runs/store.js';

import { isolationProblem, ownedEpoch, updateBlind } from './blind-trial.js';

/** A reviewer can still edit after it signals completion: checked again once it is idle. */
export async function recheckReviewCheckout(runId: string): Promise<void> {
  const run = getRun(runId);
  const blind = run?.engineState?.evalExperiment?.blind;
  if (!run || !blind?.reviewInput || !blind.firstOutput || blind.invalidReason) return;
  const epoch = await ownedEpoch(run);
  const invalidReason = await isolationProblem(run);
  await ownedEpoch(run, epoch);
  if (invalidReason)
    await persistRunNow(
      updateBlind(runId, { ...blind, invalidReason }),
      'review trial checkout changed after its first output',
    );
}
