import {
  isTerminalRunStatus,
  type MachineParkRecord,
  type MachineParkWorkspace,
} from '@farmslot/protocol';

import { appendError, patchRecord, requireRun } from './record-store.js';
import { messageOf } from './state-helpers.js';
import type { ParkingContext, ParkWorkspaceInspection, SlotFreeKey } from './types.js';

/**
 * Hand the slot to dispatch: take the parked branch out of the working tree,
 * then release slot ownership. The park record survives and keeps `slotId`.
 *
 * Both steps are journalled as one `free-slot` intent. The detach, the
 * ownership release, and the `slotFreedAt` write are separate durable writes,
 * and a crash between them leaves a `parked` record that recovery would
 * otherwise read as a park that never freed anything — while the fleet had
 * already handed the slot out. The journal is the write-ahead marker that
 * lets `reconcile` finish exactly this window.
 *
 * ADR-080 B5: the journal is written BEFORE `parked` is published, carrying
 * the verified residuals, so no published freeing park lacks its marker. A
 * failed write leaves the record `partial` and never `parked`.
 */
export async function journalSlotFree(
  ctx: ParkingContext,
  runId: string,
  record: MachineParkRecord,
): Promise<boolean> {
  try {
    // Scoped to THIS run. A batch shares one `operationId`, so an unscoped
    // free-slot journal would be overwritten by the next member's write and
    // then deleted by the first member that succeeded — taking a failed
    // sibling's still-pending repair with it.
    await ctx.deps.writeIntentJournal('free-slot', [structuredClone(record)], runId);
    return true;
  } catch (error) {
    await appendError(ctx, runId, 'parked', 'slot.free-journal', error);
    await patchRecord(ctx, runId, (current) => ({ ...current, phase: 'partial' }));
    return false;
  }
}

/** After `parked` is published: run the journalled free, then drop the marker. */
export async function finishSlotFree(
  ctx: ParkingContext,
  runId: string,
  record: MachineParkRecord,
): Promise<void> {
  const completed = await completeSlotFree(ctx, runId, record);
  if (!completed) return;
  await ctx.deps
    .deleteIntentJournal(record.machine, 'free-slot', record.operationId, runId)
    .catch((error: unknown) => {
      // The free landed and is durable on the record; a stale journal only
      // makes the next reconcile re-prove an already-finished transition.
      console.warn(
        `[machine-pause] could not delete free-slot journal for ${runId}: ${messageOf(error)}`,
      );
    });
}

/**
 * Whether K still names the live transition: the slot row is at the epoch the
 * park recorded, and the run's current park is the operation being freed. The
 * dependency's CAS re-checks both atomically; this read refuses a stale replay
 * before anything is attempted.
 */
async function keyIsCurrent(ctx: ParkingContext, key: SlotFreeKey): Promise<boolean> {
  const row = await ctx.deps.slotRow(key.slotId);
  return (
    Number(row?.slot_epoch) === key.slotEpoch &&
    ctx.deps.getRun(key.runId)?.park?.operationId === key.operationId
  );
}

/**
 * Release ownership under K = (slotId, runId, slotEpoch, operationId). A record
 * written before parks recorded an epoch keys on the live one: the owner and
 * operation CAS it was journalled under, so an upgrade cannot strand the slot.
 */
async function freeByKey(
  ctx: ParkingContext,
  record: MachineParkRecord,
  runId: string,
): Promise<boolean> {
  const key: SlotFreeKey = {
    slotId: record.slotId,
    runId,
    slotEpoch: record.slotEpoch ?? Number((await ctx.deps.slotRow(record.slotId))?.slot_epoch ?? 0),
    operationId: record.operationId,
  };
  return (await keyIsCurrent(ctx, key)) && ctx.deps.freeSlotOwnership(key);
}

/**
 * Detach the branch, release ownership, and record `slotFreedAt`. Idempotent,
 * so recovery can re-drive it from the journal after a crash at any point.
 * Returns false when the transition did not complete and the record was
 * marked partial.
 */
export async function completeSlotFree(
  ctx: ParkingContext,
  runId: string,
  record: MachineParkRecord,
  options: { recovering?: boolean } = {},
): Promise<boolean> {
  const run = requireRun(ctx, runId);
  // Same guard the repair path carries. A cancel racing this park terminalizes
  // the run and runs its own slot cleanup; detaching and releasing underneath
  // that would have two owners mutating one slot. The park stops, and cancel's
  // cleanup is the single writer.
  if (isTerminalRunStatus(run.status)) {
    await appendError(
      ctx,
      runId,
      'parked',
      'slot.free',
      new Error(`run '${runId}' became '${run.status}' before its slot could be freed`),
    );
    await patchRecord(ctx, runId, (current) => ({ ...current, phase: 'partial' }));
    return false;
  }
  if (record.preservedWorkspace && !record.preservedWorkspace.detachedAt) {
    let wipSnapshot: Partial<Pick<MachineParkWorkspace, 'wipRef' | 'wipSha' | 'baseSha'>> | void;
    try {
      wipSnapshot = await ctx.deps.detachParkedWorkspace(run, record.preservedWorkspace);
    } catch (error) {
      // Fail closed BEFORE the release: leaving the branch checked out in a
      // slot dispatch can claim is how the next prepare discards its commits.
      await appendError(ctx, runId, 'parked', 'workspace.detach', error);
      await patchRecord(ctx, runId, (current) => ({ ...current, phase: 'partial' }));
      return false;
    }
    // Records the FACT. Recovery re-driving this transition skips a detach
    // that already landed, and the zero-effect guard reads it as a real
    // effect that must not be discarded.
    await patchRecord(ctx, runId, (current) => ({
      ...current,
      preservedWorkspace: current.preservedWorkspace
        ? {
            ...current.preservedWorkspace,
            detachedAt: ctx.deps.now(),
            ...(wipSnapshot?.wipRef ? { wipRef: wipSnapshot.wipRef } : {}),
            ...(wipSnapshot?.wipSha ? { wipSha: wipSnapshot.wipSha } : {}),
            ...(wipSnapshot?.baseSha ? { baseSha: wipSnapshot.baseSha } : {}),
          }
        : current.preservedWorkspace,
    }));
  }
  if (await freeByKey(ctx, record, runId)) {
    const enableDetachedCiWatch =
      record.prePauseStatus === 'ci-watching' && record.slotDisposition === 'freed';
    const detachedCiRepo = enableDetachedCiWatch
      ? await ctx.deps.resolveDetachedCiRepo?.(run).catch((error: unknown) => {
          console.warn(
            `[machine-pause] detached CI repo lookup failed for ${runId}: ${messageOf(error)}`,
          );
          return undefined;
        })
      : undefined;
    const detachedCiPrNumber =
      enableDetachedCiWatch && run.prNumber && run.prNumber > 0 ? run.prNumber : undefined;
    const detachedCiPrUrl = enableDetachedCiWatch
      ? run.links?.find(
          (link) =>
            typeof link.url === 'string' &&
            (link.label.toLowerCase().startsWith('pr') || /\/pull\/\d+/.test(link.url)),
        )?.url
      : undefined;
    await patchRecord(ctx, runId, (current) => ({
      ...current,
      slotFreedAt: current.slotFreedAt ?? ctx.deps.now(),
      ...(enableDetachedCiWatch
        ? {
            detachedCiWatch: true,
            ...(detachedCiRepo ? { detachedCiRepo } : {}),
            ...(detachedCiPrNumber ? { detachedCiPrNumber } : {}),
            ...(detachedCiPrUrl ? { detachedCiPrUrl } : {}),
          }
        : {}),
    }));
    if (enableDetachedCiWatch) {
      const updatedRun = ctx.deps.setRunDetachedCiWatch?.(runId, true);
      if (updatedRun) {
        await ctx.deps.persistRun(updatedRun, 'machine-park-detached-ci-watch');
      }
    }
    ctx.deps.onSlotFreed?.(record.slotId);
    return true;
  }
  // On the live path a refused CAS means a rival claimed or fenced the slot
  // while this park was running — an anomaly, recorded as partial below.
  //
  // Re-driving from the journal is the opposite: the record exists precisely
  // because a crash interrupted this transition, so a slot that is no longer
  // ours can be the trace of a release that DID land before the crash.
  // Leaving it unfreed there is the bug this journal exists to prevent: fleet
  // refresh would re-bind the slot to this run under whoever dispatch already
  // gave it to.
  //
  // But "not owned by us" is NOT by itself proof the release landed. A row
  // fenced mid-teardown, or one carrying a foreign handoff reservation, also
  // refuses the CAS while still holding this run's slot. Concluding "freed"
  // there would publish a fact that never happened. So the row itself has to
  // show a completed release: nobody owns it and it is back to ready, or a
  // rival already owns it.
  if (options.recovering && (await slotReleaseLanded(ctx, record.slotId, runId))) {
    await patchRecord(ctx, runId, (current) => ({
      ...current,
      slotFreedAt: current.slotFreedAt ?? ctx.deps.now(),
    }));
    return true;
  }
  await appendError(
    ctx,
    runId,
    'parked',
    'slot.free',
    new Error(`slot '${record.slotId}' ownership could not be released for run '${runId}'`),
  );
  // The detach is this park's only landed effect now, and the park is not
  // going to finish. Putting the branch back leaves the run exactly as the
  // park found it, so restore has an unambiguous starting point.
  await rollBackDetachedWorkspace(ctx, runId);
  // Abandon the write-ahead intent BEFORE the record settles. The journal
  // exists to finish a transition a crash interrupted; this transition was
  // not interrupted, it was refused and undone. Leaving the marker behind
  // means the next reconcile re-drives it and frees the slot of a run that
  // has since been restored and resumed.
  await abandonFreeSlotIntent(ctx, runId, record);
  await patchRecord(ctx, runId, (current) => ({ ...current, phase: 'partial' }));
  return false;
}

/**
 * Drop the `free-slot` write-ahead marker for a transition that will not be
 * finished. Failing to delete it is itself recorded: a stale marker is the
 * one thing that can still free this slot behind the operator's back, so it
 * must not pass silently.
 */
async function abandonFreeSlotIntent(
  ctx: ParkingContext,
  runId: string,
  record: MachineParkRecord,
): Promise<void> {
  try {
    await ctx.deps.deleteIntentJournal(record.machine, 'free-slot', record.operationId, runId);
  } catch (error) {
    await appendError(ctx, runId, 'parked', 'slot.free-journal-abandon', error);
  }
}

/**
 * Whether the slot row proves this run's ownership release actually landed.
 * A refused CAS alone does not: a releasing fence or a foreign handoff
 * reservation refuses it too while the run still holds the slot.
 */
async function slotReleaseLanded(
  ctx: ParkingContext,
  slotId: string,
  runId: string,
): Promise<boolean> {
  const row = await ctx.deps.slotRow(slotId);
  // No row at all means the slot left the pool; there is nothing left bound
  // to this run, and claiming otherwise would strand the record forever.
  if (!row) return true;
  const owner = typeof row.current_run_id === 'string' ? row.current_run_id : null;
  if (owner === runId) return false;
  if (owner) return true;
  return row.lifecycle === 'ready';
}

/**
 * Undo a detach this park performed when the park will not finish. The branch
 * goes back into the working tree at the tip it was detached from, so the run
 * is left exactly as the park found it and `detachedAt` is cleared.
 */
export async function rollBackDetachedWorkspace(ctx: ParkingContext, runId: string): Promise<void> {
  const run = ctx.deps.getRun(runId);
  const workspace = run?.park?.preservedWorkspace;
  if (!run || !workspace?.detachedAt) return;
  // The release was refused, which can mean a rival already owns this row. A
  // checkout there would run `git checkout <our branch>` inside SOMEONE
  // ELSE'S working tree, on top of whatever their prepare just laid down.
  // Ownership first: only the run that still holds the slot may touch it.
  const row = await ctx.deps.slotRow(run.park!.slotId);
  const owner = row && typeof row.current_run_id === 'string' ? row.current_run_id : null;
  if (owner !== runId) {
    await appendError(
      ctx,
      runId,
      'parked',
      'workspace.reattach',
      new Error(
        `slot '${run.slotId}' is owned by '${owner ?? 'nobody'}', not '${runId}'; leaving the detached workspace alone`,
      ),
    );
    return;
  }
  // Identity second: the tree must still be sitting on the exact commit this
  // park detached to. Anything else means another writer moved it, and a
  // checkout would be guessing at whose work is on top.
  let current: ParkWorkspaceInspection;
  try {
    current = await ctx.deps.inspectParkWorkspace(run);
  } catch (error) {
    await appendError(ctx, runId, 'parked', 'workspace.reattach', error);
    return;
  }
  if (current.branch !== null || current.headSha !== workspace.headSha) {
    await appendError(
      ctx,
      runId,
      'parked',
      'workspace.reattach',
      new Error(
        `slot workspace moved to ${current.branch ?? 'detached'}@${current.headSha ?? 'unknown'} since the park detached ${workspace.headSha}`,
      ),
    );
    return;
  }
  try {
    await ctx.deps.reattachParkedWorkspace(run, workspace);
  } catch (error) {
    // The branch ref still exists at `headSha`; only the checkout failed. The
    // record keeps `detachedAt`, so the fence stays up and the operator sees
    // an outstanding effect rather than a run that silently looks untouched.
    await appendError(ctx, runId, 'parked', 'workspace.reattach', error);
    return;
  }
  await patchRecord(ctx, runId, (currentRecord) => ({
    ...currentRecord,
    preservedWorkspace: currentRecord.preservedWorkspace
      ? {
          branch: currentRecord.preservedWorkspace.branch,
          headSha: currentRecord.preservedWorkspace.headSha,
        }
      : currentRecord.preservedWorkspace,
  }));
}
