import type { MachineParkRecord, MachineParkRehome } from '@farmslot/protocol';

import {
  beginRestoreStage,
  completeRestoreStage,
  patchRecord,
  requireRun,
} from './record-store.js';
import { inspectRestoreWorkspace, slotAcceptsRestore } from './restore-slot-checks.js';
import { messageOf } from './state-helpers.js';
import type { ParkingContext, RehomeRollback, RestoreSlotTarget } from './types.js';

/**
 * Take the freed slot back for its parked run: re-bind ownership, then put
 * the preserved branch back in the working tree.
 *
 * The mirror of `freeParkedSlot`, journalled for the mirror-image reason. The
 * slot claim and the write that clears `slotFreedAt` are two writes, and a
 * crash between them leaves a row bound to a run every other reader still
 * treats as freed — so fleet refresh would not republish it and dispatch
 * would keep offering a slot this run is sitting in. The `restore-slot`
 * journal is the write-ahead marker that finishes exactly that window.
 *
 * Throws on refusal; the caller settles the record. Nothing here is reached
 * until the preview and the in-transition preflight both proved the slot
 * free, so a throw means the state changed underneath a checked precondition.
 */
export async function reclaimFreedSlot(
  ctx: ParkingContext,
  runId: string,
  record: MachineParkRecord,
  operationId: string,
  target: RestoreSlotTarget,
): Promise<void> {
  const availability = await slotAcceptsRestore(ctx, target.slotId, runId);
  if (!availability.ok) throw new Error(availability.reason);
  // Scoped to THIS run, like the free it undoes: a batch shares one
  // operationId, and an unscoped marker would be overwritten by the next
  // member and then deleted by the first that succeeded.
  //
  // Written here and deleted only when the LAST stage lands. Deleting it once
  // the slot was re-bound is what let a crash before the checkout drop the
  // marker while the branch was still detached — recovery then had nothing to
  // finish from.
  // A retry writes its marker under a new operation id, so the previous
  // attempt's marker would be orphaned on disk — pointing at a transition
  // this one has taken over. `restoreProgress` names exactly the attempt that
  // owns the outgoing marker, so it is dropped rather than left for a later
  // reconcile to puzzle over.
  const superseded = record.restoreProgress?.operationId;
  if (superseded && superseded !== record.operationId) {
    await ctx.deps
      .deleteIntentJournal(record.machine, 'restore-slot', superseded, runId)
      .catch((error: unknown) => {
        console.warn(
          `[machine-pause] could not drop superseded restore-slot journal for ${runId}: ${messageOf(error)}`,
        );
      });
  }
  await ctx.deps.writeIntentJournal('restore-slot', [structuredClone(record)], runId);
  await rebindSlotStage(ctx, runId, record, operationId, target);
  await reattachWorkspaceStage(ctx, runId, operationId);
}

/**
 * Bind the slot row back to the run. Idempotent: a row that already names
 * this run needs no claim, so recovery can re-drive it after a crash.
 *
 * `slotReboundAt` is the occupancy fact and lands here; `slotFreedAt` does
 * NOT, because it is what tells a retry this record still owes freed-slot
 * stages. Clearing it here made a restore that died before re-creating the
 * pane look like an ordinary park to the retry, which then failed on a
 * recovery handle nothing had re-hosted.
 */
export async function rebindSlotStage(
  ctx: ParkingContext,
  runId: string,
  record: MachineParkRecord,
  operationId: string,
  target: RestoreSlotTarget,
): Promise<void> {
  await beginRestoreStage(ctx, runId, operationId, 'rebind');
  // Everything the write-ahead is about to move, captured so a lost claim can
  // put it back exactly as it was.
  const before: RehomeRollback = {
    slotId: record.slotId,
    runSlotId: requireRun(ctx, runId).slotId,
    rehome: record.rehome ? structuredClone(record.rehome) : undefined,
    recoveryHandle: record.recoveryHandle ? structuredClone(record.recoveryHandle) : null,
    reloadTier: record.reloadTier,
  };
  if (target.slotId !== record.slotId) {
    await patchRecord(ctx, runId, (current) => ({
      ...current,
      slotId: target.slotId,
      rehome: {
        fromSlotId: current.rehome?.fromSlotId ?? record.slotId,
        toSlotId: target.slotId,
        at: ctx.deps.now(),
        reason: target.kind === 'rehome' ? target.reason : 'the original slot was taken',
      } satisfies MachineParkRehome,
      ...(target.kind === 'rehome'
        ? {
            recoveryHandle: structuredClone(target.handle),
            reloadTier: target.reloadTier,
          }
        : {}),
    }));
  } else if (!record.reloadTier) {
    await patchRecord(ctx, runId, (current) => ({
      ...current,
      reloadTier: 'warm-session',
    }));
  }
  // Keyed on the RUN, and deliberately outside the branch above.
  //
  // The record write and this one are two durable writes with an await
  // between them. A crash there — or a `persistRun` that throws — leaves the
  // record homed to the target while the run still names the slot it came
  // from, and every restore dependency that resolves through `run.slotId`
  // (the workspace inspection, the branch checkout, the park host options,
  // the reload) would then drive the OLD slot's worktree while the claim and
  // the reload point at the new one.
  //
  // Repair re-enters here with the record ALREADY moved, so a condition on
  // "is this the call that moves the record" is false in exactly the case the
  // divergence needs closing. Asking the run instead makes this idempotent
  // and self-healing, and it closes the same gap after a failed claim.
  if (requireRun(ctx, runId).slotId !== target.slotId) {
    ctx.deps.setRunSlot(runId, target.slotId);
    await ctx.deps.persistRun(requireRun(ctx, runId), 'machine-park-restore-rehome');
  }
  const row = await ctx.deps.slotRow(target.slotId);
  const owner =
    row && typeof row.current_run_id === 'string' && row.current_run_id ? row.current_run_id : null;
  if (owner !== runId) {
    if (!(await ctx.deps.claimSlotOwnership(requireRun(ctx, runId), target.slotId))) {
      // Only when THIS stage moved the record. A repair re-enters with the
      // record already at the target and the run possibly behind it, and
      // rolling back there would drag the record back to a slot the run does
      // not hold — re-creating the torn state the repair exists to close, on
      // every retry. Nothing to undo means nothing to undo.
      // The CAS lost. Everything the write-ahead moved is rolled back inside
      // this same stage, because leaving it is worse than never having tried:
      // the record, the run and the handle would all name a slot this run
      // does not own, and the next attempt would re-home FROM that slot —
      // discarding the true original, which is the sole key for dispatch's
      // detached-HEAD exemption on the tree that actually holds the commit.
      if (target.slotId !== before.slotId) await rollBackRehome(ctx, runId, before);
      throw new Error(`slot '${target.slotId}' could not be re-bound to run '${runId}'`);
    }
  }
  await patchRecord(ctx, runId, (current) => ({
    ...current,
    slotReboundAt: current.slotReboundAt ?? ctx.deps.now(),
    restoreRefusal: undefined,
  }));
  await completeRestoreStage(ctx, runId, operationId, 'rebind');
}

/**
 * Undo a re-home whose slot claim was lost, inside the stage that made it.
 *
 * The record, the run and the recovery handle move together in the
 * write-ahead, so they are put back together too — a partial rollback leaves
 * exactly the inconsistency the write-ahead exists to avoid. `rehome` goes
 * back to whatever it was BEFORE this attempt, which for a first re-home
 * means absent: a record that never took a slot must not claim it moved.
 */
async function rollBackRehome(
  ctx: ParkingContext,
  runId: string,
  before: RehomeRollback,
): Promise<void> {
  await patchRecord(ctx, runId, (current) => ({
    ...current,
    slotId: before.slotId,
    rehome: before.rehome ? structuredClone(before.rehome) : undefined,
    recoveryHandle: before.recoveryHandle ? structuredClone(before.recoveryHandle) : null,
    reloadTier: before.reloadTier,
  }));
  if (requireRun(ctx, runId).slotId !== before.runSlotId) {
    ctx.deps.setRunSlot(runId, before.runSlotId);
    await ctx.deps.persistRun(requireRun(ctx, runId), 'machine-park-restore-rehome-rollback');
  }
}

/** Put the preserved branch back in the working tree at its recorded tip. */
export async function reattachWorkspaceStage(
  ctx: ParkingContext,
  runId: string,
  operationId: string,
): Promise<void> {
  await beginRestoreStage(ctx, runId, operationId, 'reattach');
  const workspace = requireRun(ctx, runId).park?.preservedWorkspace;
  if (workspace?.detachedAt) {
    // Re-proved after the claim, not just at preview: the tree could have gone
    // dirty in between, and a checkout on top of that would carry a successor's
    // leftovers onto the parked branch.
    const inspection = await inspectRestoreWorkspace(ctx, requireRun(ctx, runId), workspace);
    if (!inspection.ok) throw new Error(inspection.reason);
    await ctx.deps.reattachParkedWorkspace(requireRun(ctx, runId), workspace);
    await patchRecord(ctx, runId, (current) => ({
      ...current,
      preservedWorkspace: current.preservedWorkspace
        ? {
            branch: current.preservedWorkspace.branch,
            headSha: current.preservedWorkspace.headSha,
          }
        : current.preservedWorkspace,
    }));
  }
  await completeRestoreStage(ctx, runId, operationId, 'reattach');
}

/**
 * Drop the write-ahead marker and the freed-slot flag, together, once every
 * stage has landed. Both describe an obligation that no longer exists.
 */
export async function settleCompletedRestore(
  ctx: ParkingContext,
  runId: string,
  record: MachineParkRecord,
): Promise<void> {
  await patchRecord(ctx, runId, (current) => ({ ...current, slotFreedAt: undefined }));
  await ctx.deps
    .deleteIntentJournal(record.machine, 'restore-slot', record.operationId, runId)
    .catch((error: unknown) => {
      // The restore is durable on the record; a stale marker only makes the
      // next reconcile re-prove an already-finished transition.
      console.warn(
        `[machine-pause] could not delete restore-slot journal for ${runId}: ${messageOf(error)}`,
      );
    });
}
