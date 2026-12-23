import { DEFAULT_BRANCH, isTerminalRunStatus, type Run } from '@farmslot/protocol';

import {
  execOnSlot,
  getProjectField,
  loadProjectVars,
  loadSlotVars,
  markSlotStatusIf,
  readSlotRow,
  slotReleasingFenceFields,
  updateSlotStatusIf,
} from '../core/index.js';
import { loadPoolConfigs } from '../fleet/state.js';
import { pruneSlotRemoteRefs } from '../methods/slot/idle-remote-prune.js';
import { activePrepareSlots } from '../methods/slot/shared.js';
import { workspaceProtectedReason } from '../methods/slot/workspace.js';
import { runNeedsExecutionStorage } from '../review-workspaces/storage-use.js';
import { getAllRuns } from '../runs/store.js';

import { retainSlotParkedWork } from './validation-run-commits.js';

async function retainSlot(slotId: string, protectedRefs: string[], now: Date, days: number) {
  const vars = await loadSlotVars(slotId);
  const { projectJson } = await loadProjectVars(vars.projectName);
  const defaultBranch = getProjectField(projectJson, 'default_branch') || DEFAULT_BRANCH;
  await retainSlotParkedWork(vars, protectedRefs, now, days, defaultBranch, execOnSlot);
}

/**
 * A finished hold-for-promotion run keeps its frozen commits until a person promotes it (its PR is
 * recorded) or archives it, so a winner picked weeks later is still there.
 */
export function holdsUnpromotedCandidate(
  run: Pick<Run, 'completionPolicy' | 'status' | 'prPublications'>,
): boolean {
  return (
    run.completionPolicy === 'hold-for-promotion' &&
    run.status === 'done' &&
    !run.prPublications?.length
  );
}

/** Refs of an active, still needed or unpromoted run are never pruned. */
function protectsParkedWork(run: Run): boolean {
  return (
    !isTerminalRunStatus(run.status) ||
    runNeedsExecutionStorage(run) ||
    holdsUnpromotedCandidate(run)
  );
}

/** Existing hourly retention owns this pass. Slot fences keep it out of live work. */
export async function parkedWorkRetentionPass(now = new Date()): Promise<void> {
  const rawDays = process.env.FARMSLOT_PARKED_WORK_RETENTION_DAYS;
  const days = rawDays === undefined ? 14 : Number(rawDays);
  if (!Number.isFinite(days) || days <= 0) throw new Error('Invalid parked-work retention days');
  const protectedBySlot = new Map<string, string[]>();
  for (const run of getAllRuns()) {
    if (!protectsParkedWork(run)) continue;
    for (const receipt of run.parkedCommits ?? []) {
      const refs = protectedBySlot.get(receipt.slotId) ?? [];
      refs.push(receipt.ref);
      protectedBySlot.set(receipt.slotId, refs);
    }
  }
  for (const pool of await loadPoolConfigs())
    for (const slot of pool.slots) {
      const slotId = slot.id;
      if (activePrepareSlots.has(slotId)) continue;
      const row = await readSlotRow(slotId);
      if (
        !row ||
        row.lifecycle !== 'ready' ||
        row.phase === 'releasing' ||
        row.current_run_id ||
        row.cleanup_run_id ||
        row.handoff_run_id ||
        row.workspace_recovery ||
        (await workspaceProtectedReason(slotId, row))
      )
        continue;
      // The reads above awaited: another holder may have taken the guard since the first check.
      if (activePrepareSlots.has(slotId)) continue;
      activePrepareSlots.add(slotId);
      let claimed = false;
      const owns = (current: Readonly<Record<string, unknown>>) =>
        current.slot_epoch === row.slot_epoch &&
        !current.current_run_id &&
        !current.cleanup_run_id &&
        !current.handoff_run_id &&
        !current.workspace_recovery &&
        current.phase === 'releasing';
      try {
        const mark = await markSlotStatusIf(
          slotId,
          (current) =>
            current.slot_epoch === row.slot_epoch &&
            current.lifecycle === 'ready' &&
            current.phase !== 'releasing' &&
            !current.current_run_id &&
            !current.cleanup_run_id &&
            !current.handoff_run_id &&
            !current.workspace_recovery,
          slotReleasingFenceFields(),
        );
        if (!mark.applied) continue;
        claimed = true;
        await retainSlot(slotId, protectedBySlot.get(slotId) ?? [], now, days);
        // The same fence: remote refs whose branch origin deleted go here, at most once a day.
        await pruneSlotRemoteRefs(slotId);
      } catch (error) {
        // Per-slot retention failure retains all remaining refs and does not skip other slots.
        console.error(
          `[parked-work retention] ${slotId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        // Free the prepare guard before the slot reads ready again, so a claim that lands
        // right after the restore can prepare it.
        activePrepareSlots.delete(slotId);
        if (claimed)
          await updateSlotStatusIf(slotId, owns, {
            lifecycle: row.lifecycle,
            phase: row.phase,
            releasing_since: null,
          });
      }
    }
}
