import { isTerminalRunStatus } from '@farmslot/protocol';

import { loadSlotVars, type SlotVars } from '../core/config.js';
import { readSlotRow } from '../core/state.js';
import { contextPaneId } from '../runners/session-record.js';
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
  // Recorded panes cover a worker whose session was renamed away from the slot's name.
  const panes = (run.agentContexts ?? []).flatMap((context) => {
    const paneId = context.target && contextPaneId(context.target);
    return paneId ? [paneId] : [];
  });
  const agent = await probeSlotLiveAgent(vars.slotId, panes);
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

/**
 * Paths that publish a terminal owner's slot as ready without its run's release (orphan
 * reconcile, runless hold reclaim, failed-run reset) call this first. Resolves false when the
 * slot must stay as it is: its Git is still isolated and could not be restored here.
 */
export async function restoreLeftoverBlindTrialGitBeforeReset(
  slotId: string,
  stillOwned: (row: Readonly<Record<string, unknown>>) => boolean,
): Promise<boolean> {
  try {
    const vars = await loadSlotVars(slotId);
    await restoreLeftoverBlindTrialGit(vars, async () => {
      const row = await readSlotRow(slotId);
      if (!row || !stillOwned(row)) throw new Error('Slot ownership changed during the restore');
    });
    return true;
  } catch (error) {
    // Not a swallowed failure: the caller keeps the slot out of dispatch and a later
    // release or refresh retries the restore.
    console.warn(`[blind-trial] ${slotId}: not reset; ${(error as Error).message}`);
    return false;
  }
}
