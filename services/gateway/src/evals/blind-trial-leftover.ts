import { randomUUID } from 'node:crypto';

import { isTerminalRunStatus, nativeWorkerBindingIsHeld } from '@farmslot/protocol';

import { loadSlotVars, type SlotVars } from '../core/config.js';
import { assertNoNativeWorkerRecovery } from '../core/native-worker-exclusion.js';
import {
  readSlotRow,
  SLOT_CLEANUP_STOP_UNCONFIRMED,
  SLOT_PHASE_RELEASING,
  SLOT_RELEASE_GATEWAY_INSTANCE,
  SLOT_RELEASING_SINCE,
  slotReleasingFenceFields,
  updateSlotStatusIf,
} from '../core/state.js';
import {
  beginTerminalTeardown,
  endTerminalTeardown,
} from '../run-engine/terminal-teardown-registry.js';
import { contextPaneId } from '../runners/session-record.js';
import { getRunWithArchived } from '../runs/store.js';

import { BlindRestoreOutcomeUnknownError, readBlindTrialMarker } from './blind-restore-state.js';
import { restoreBlindTrialGit } from './blind-trial.js';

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
  // A native worker has no pane: its binding is released only once its host confirmed the stop.
  if ((run.agentContexts ?? []).some((context) => nativeWorkerBindingIsHeld(context.nativeSession)))
    throw new Error(
      `Slot ${vars.slotId} keeps blind trial ${runId} Git isolated until its native worker is confirmed stopped`,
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
    // The node admitted the restore command but its outcome is unknown: it may still be moving
    // Git. Read-only probes are not covered: nothing mutated, so a refusal reopens safely.
    // Only a caller that leaves the slot fenced either way may treat that as a refusal.
    if (options.rethrowUnconfirmed && error instanceof BlindRestoreOutcomeUnknownError) throw error;
    // Not a swallowed failure: the caller keeps the slot out of dispatch and a later
    // release or refresh retries the restore.
    console.warn(`[blind-trial] ${slotId}: not reset; ${(error as Error).message}`);
    return false;
  }
}

/**
 * A restore stopped between its two Git renames leaves the checkout with no `.git`, so the
 * workspace inspection every recovery starts with fails before it could replay the journal.
 * Admit the replay on the slot row and the agent census instead: fence the row, replay the marked
 * restore (its run must have ended and no agent may hold the slot), then hand the row back so
 * inspection runs as usual. An unknown restore outcome keeps the fence.
 */
export async function replayInterruptedBlindRestore(
  slotId: string,
  permitsReplay: (row: Readonly<Record<string, unknown>>) => boolean = () => true,
): Promise<boolean> {
  const vars = await loadSlotVars(slotId);
  const marker = await readBlindTrialMarker(vars, 'swap');
  if (marker === null) return false;
  assertNoNativeWorkerRecovery(slotId);
  const { assertSlotNotOperatorRoot } = await import('../methods/slot/slot-tracking.js');
  await assertSlotNotOperatorRoot(vars, 'refresh');
  const refuse = (detail: string): never => {
    throw new Error(`Interrupted blind trial ${marker} restore ${detail}`);
  };
  const before = await readSlotRow(slotId);
  if (!before) return refuse('has no slot row');
  const { workspaceProtectedReason } = await import('../methods/slot/workspace-owners.js');
  const protectedReason = await workspaceProtectedReason(slotId, before);
  if (protectedReason) return refuse(`was not admitted: ${protectedReason}`);
  const token = `blind-restore:${randomUUID()}`;
  const fenced = await updateSlotStatusIf(
    slotId,
    (row) =>
      row.slot_epoch === before.slot_epoch &&
      row.current_run_id === before.current_run_id &&
      row.lifecycle === before.lifecycle &&
      row.phase === before.phase &&
      row.phase !== SLOT_PHASE_RELEASING &&
      row.lifecycle !== 'manual' &&
      row.lifecycle !== 'disabled' &&
      row.agent !== 'working' &&
      !row[SLOT_CLEANUP_STOP_UNCONFIRMED] &&
      !row.cleanup_release_token &&
      !row.cleanup_run_id &&
      !row.handoff_run_id &&
      permitsReplay(row),
    { ...slotReleasingFenceFields(), cleanup_release_token: token },
  );
  if (!fenced) return refuse('was not admitted');
  const ownsFence = (row: Readonly<Record<string, unknown>>) =>
    row.cleanup_release_token === token && row.phase === SLOT_PHASE_RELEASING;
  beginTerminalTeardown(slotId);
  try {
    const replayed = await restoreLeftoverBlindTrialGitBeforeReset(slotId, ownsFence, [], {
      rethrowUnconfirmed: true,
    });
    const retainHold = !replayed && before.lifecycle === 'ready';
    const reopened = await updateSlotStatusIf(slotId, ownsFence, {
      lifecycle: retainHold ? 'held' : before.lifecycle,
      phase: retainHold ? 'occupied' : (before.phase ?? null),
      ...(retainHold
        ? { held_reason: `Interrupted blind trial ${marker} restore did not finish` }
        : {}),
      cleanup_release_token: null,
      [SLOT_RELEASING_SINCE]: null,
      [SLOT_RELEASE_GATEWAY_INSTANCE]: null,
    });
    if (!replayed || !reopened) refuse('did not finish');
    return true;
  } finally {
    endTerminalTeardown(slotId);
  }
}
