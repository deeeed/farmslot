import { isTerminalRunStatus } from '@farmslot/protocol';

import type { SlotVars } from '../core/config.js';
import { readSlotRow } from '../core/state.js';
import { getRunWithArchived } from '../runs/store.js';

import { readBlindTrialMarker, restoreBlindTrialGit } from './blind-trial.js';

/**
 * Restore slot Git still marked by a blind trial that is no longer active. A cancel, crash or
 * reset that skipped the terminal restore leaves the capsule's Git (no remote, fetch refused)
 * for the next run. The capsule kept the original Git directory, so its exact remotes and
 * protocol settings come back. An active trial's Git, or one a live agent still uses, is never
 * touched.
 * Resolves to the restored trial's run id, or null when there was nothing to restore.
 */
export async function restoreLeftoverBlindTrialGit(
  vars: SlotVars,
  assertOwnership: () => Promise<void>,
): Promise<string | null> {
  const runId = await readBlindTrialMarker(vars);
  if (!runId) return null;
  const run = await getRunWithArchived(runId);
  if (!run)
    throw new Error(
      `Slot ${vars.slotId} Git is still isolated for blind trial ${runId}, which has no restorable run record`,
    );
  if (!isTerminalRunStatus(run.status)) return null;
  // An ended run's row says idle even when a gateway crash left its worker running.
  const { probeSlotLiveAgent } = await import('../methods/slot/recovery-admission.js');
  const agent = await probeSlotLiveAgent(vars.slotId);
  if (agent.live !== 'absent')
    throw new Error(
      `Slot ${vars.slotId} keeps blind trial ${runId} Git isolated until its agent process is confirmed stopped${agent.cause ? ` (${agent.cause})` : ''}`,
    );
  const epoch = Number((await readSlotRow(vars.slotId))?.slot_epoch);
  await restoreBlindTrialGit(run, vars, epoch, assertOwnership);
  // restoreBlindTrialGit skips runs without a capsule; the marker is the proof either way.
  if ((await readBlindTrialMarker(vars)) !== null)
    throw new Error(`Blind trial ${runId} Git was not restored`);
  return runId;
}
