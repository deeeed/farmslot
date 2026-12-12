import { isTerminalRunStatus } from '@farmslot/protocol';

import { loadSlotVars, type SlotVars } from '../core/config.js';
import { readSlotRow } from '../core/state.js';
import { NodeExecUnconfirmedError } from '../fleet/node-rpc.js';
import { contextPaneId } from '../runners/session-record.js';
import { getRunWithArchived } from '../runs/store.js';

import { readBlindTrialMarker, restoreBlindTrialGit } from './blind-trial.js';

/**
 * Restore slot Git still marked by a blind trial that is no longer active. A cancel, crash or
 * reset that skipped the terminal restore leaves the capsule's Git (no remote, fetch refused)
 * for the next run. The capsule kept the original Git directory, so its exact remotes and
 * protocol settings come back. An active trial's Git, or one a live agent still uses, is never
 * touched: its marker is an error, never a clean slot.
 * `released` names runs whose slot the caller is taking back even though they have not ended
 * (a blocked worker's reset). A restore stopped after the original Git returned keeps a restore
 * marker in that Git directory until its journal finishes, so the marker path replays it. Without
 * a marker the released runs' journals are still replayed: an isolate stopped before its Git swap
 * set none. No worker ran on that Git, so no agent probe applies. A finished journal is a no-op.
 * Resolves to the restored trial's run id, or null when no marker named one.
 */
export async function restoreLeftoverBlindTrialGit(
  vars: SlotVars,
  assertOwnership: () => Promise<void>,
  released: readonly string[] = [],
): Promise<string | null> {
  const runId = await readBlindTrialMarker(vars);
  if (!runId) {
    for (const id of new Set(released)) {
      const run = await getRunWithArchived(id);
      if (run?.engineState?.evalExperiment?.blind?.isolation?.slotId !== vars.slotId) continue;
      const epoch = Number((await readSlotRow(vars.slotId))?.slot_epoch);
      await restoreBlindTrialGit(run, vars, epoch, assertOwnership);
    }
    return null;
  }
  const run = await getRunWithArchived(runId);
  if (!run)
    throw new Error(
      `Slot ${vars.slotId} Git is still isolated for blind trial ${runId}, which has no restorable run record`,
    );
  if (!isTerminalRunStatus(run.status) && !released.includes(runId))
    throw new Error(
      `Slot ${vars.slotId} Git is still isolated for blind trial ${runId}, which has not ended (${run.status})`,
    );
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

/** The blind trial whose isolated Git `slotId`'s checkout still holds, if any. */
export async function readSlotBlindTrialMarker(slotId: string): Promise<string | null> {
  return readBlindTrialMarker(await loadSlotVars(slotId));
}

/**
 * Paths that publish a terminal owner's slot as ready without its run's release (orphan
 * reconcile, runless hold reclaim, failed-run reset) call this first, naming the runs whose
 * slot they release. Resolves false when the slot must stay as it is: its Git is still
 * isolated, or a released trial's restore is unfinished, and it could not be restored here.
 */
export async function restoreLeftoverBlindTrialGitBeforeReset(
  slotId: string,
  stillOwned: (row: Readonly<Record<string, unknown>>) => boolean,
  released: readonly unknown[],
  options: { rethrowUnconfirmed?: boolean } = {},
): Promise<boolean> {
  try {
    const vars = await loadSlotVars(slotId);
    const runIds = released.filter((id): id is string => typeof id === 'string' && id !== '');
    await restoreLeftoverBlindTrialGit(
      vars,
      async () => {
        const row = await readSlotRow(slotId);
        if (!row || !stillOwned(row)) throw new Error('Slot ownership changed during the restore');
      },
      runIds,
    );
    return true;
  } catch (error) {
    // The node accepted the restore but its outcome is unknown: it may still be moving Git.
    // Only a caller that leaves the slot fenced either way may treat that as a refusal.
    if (options.rethrowUnconfirmed && error instanceof NodeExecUnconfirmedError) throw error;
    // Not a swallowed failure: the caller keeps the slot out of dispatch and a later
    // release or refresh retries the restore.
    console.warn(`[blind-trial] ${slotId}: not reset; ${(error as Error).message}`);
    return false;
  }
}
