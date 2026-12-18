import {
  Events,
  isTerminalRunStatus,
  MachineParkEligibilityCodes,
  type MachineParkError,
  type MachineParkPhase,
  type MachineParkRecord,
  needsGateParkRestore,
  type Run,
} from '@farmslot/protocol';

import { withMachineRunTransition } from '../run-lifecycle/transition-coordinator.js';

import { observeResiduals } from './durability.js';
import { appendError, patchRecord, recordRestoreRefusal, requireRun } from './record-store.js';
import { slotAcceptsRestore } from './restore-slot-checks.js';
import { reattachWorkspaceStage, rebindSlotStage } from './restore-slot-stage.js';
import { completeSlotFree } from './slot-free.js';
import {
  manifestResidualsSettled,
  messageOf,
  settledPhase,
  zeroEffectIntent,
} from './state-helpers.js';
import type { MachineParkingCancelEffect, ParkingContext } from './types.js';

export async function reconcileMachineParks(
  ctx: ParkingContext,
): Promise<{ reconciled: number; partial: number }> {
  const journalBlockedRuns = await repairIntentJournals(ctx);
  const machines = [
    ...new Set(
      ctx.deps
        .allRuns()
        .flatMap((run) => (run.park && !settledPhase(run.park.phase) ? [run.park.machine] : [])),
    ),
  ];
  let reconciled = 0;
  let partial = 0;
  for (const machine of machines) {
    await withMachineRunTransition(machine, async () => {
      for (const run of ctx.deps
        .allRuns()
        .filter((candidate) =>
          Boolean(
            candidate.park?.machine === machine &&
            !settledPhase(candidate.park.phase) &&
            !journalBlockedRuns.has(candidate.id),
          ),
        )) {
        const record = run.park!;
        const residuals = await observeResiduals(ctx, run, record);
        if (record.restoreDisposition === 'zero-effect') {
          await patchRecord(ctx, run.id, (current) => ({
            ...current,
            phase: 'restored',
            residuals,
            restoredAt: current.restoredAt ?? ctx.deps.now(),
            restoredGeneration: current.restoredGeneration ?? current.generation,
          }));
          reconciled += 1;
          continue;
        }
        if (zeroEffectIntent(run, record, residuals)) {
          const cleared = ctx.deps.updatePark(run.id, null);
          await ctx.deps.persistRun(cleared, 'machine-pause-zero-effect-recovery');
          try {
            await ctx.deps.emit(Events.RUN_UPDATED, { run: cleared });
          } catch (error) {
            console.warn(`[machine-pause] zero-effect recovery emit failed: ${messageOf(error)}`);
          }
          reconciled += 1;
          continue;
        }
        let phase: MachineParkPhase = 'partial';
        const stopped =
          residuals.runner === 'stopped' && manifestResidualsSettled(record, residuals);
        if (isTerminalRunStatus(run.status)) phase = 'cancelled';
        else if (record.mode === 'orchestration' && run.status === 'paused') phase = 'parked';
        else if (record.mode === 'release' && run.status === 'paused' && stopped) {
          phase = 'parked';
        } else if (
          // A gate park never moves the run to `paused` — its gate must stay
          // answerable — so its parked proof is the record's own slot release
          // plus stopped residuals, not the run status.
          record.mode === 'release' &&
          record.slotDisposition === 'freed' &&
          Boolean(record.slotFreedAt) &&
          // Not once a restore has re-bound the slot. `slotFreedAt` survives
          // the restore, and `observeResiduals` reported `stopped` from the
          // same record, so this re-phased a mid-restore `partial` back to a
          // clean `parked` — self-confirmed by the very field that made it
          // look freed, and erasing the `partial` an operator needs to see.
          !record.slotReboundAt &&
          stopped
        ) {
          phase = 'parked';
        } else if (
          run.status === record.prePauseStatus &&
          record.phase === 'orchestration-resuming'
        ) {
          phase = 'restored';
        }
        await patchRecord(ctx, run.id, (current) => ({
          ...current,
          phase,
          residuals,
          ...(phase === 'parked' ? { parkedAt: current.parkedAt ?? ctx.deps.now() } : {}),
          ...(phase === 'restored' ? { restoredAt: current.restoredAt ?? ctx.deps.now() } : {}),
          ...(phase === 'cancelled' ? { cancelledAt: current.cancelledAt ?? ctx.deps.now() } : {}),
        }));
        reconciled += 1;
        if (phase === 'partial') partial += 1;
      }
    });
  }
  return { reconciled, partial };
}

export async function prepareRunCancel(ctx: ParkingContext, runId: string): Promise<boolean> {
  const run = ctx.deps.getRun(runId);
  if (!run?.park) return false;
  const residuals = await observeResiduals(ctx, run, run.park);
  await patchRecord(ctx, runId, (record) => ({
    ...record,
    phase: 'cancelling',
    residuals,
  }));
  return true;
}

export async function finalizeRunCancel(
  ctx: ParkingContext,
  runId: string,
  effects: readonly MachineParkingCancelEffect[],
): Promise<void> {
  const run = ctx.deps.getRun(runId);
  if (!run?.park) return;
  const failures = effects.filter((effect) => effect.status === 'failed');
  if (run.detachedCiWatch) {
    ctx.deps.setRunDetachedCiWatch?.(runId, false);
  }
  if (failures.length === 0) {
    const cleared = ctx.deps.updatePark(runId, null);
    await ctx.deps.persistRun(cleared, 'machine-pause-cancel-cleared');
    await ctx.deps.emit(Events.RUN_UPDATED, { run: cleared });
    return;
  }
  const residuals = await observeResiduals(ctx, run, run.park);
  const occurredAt = ctx.deps.now();
  await patchRecord(ctx, runId, (record) => ({
    ...record,
    phase: 'cancelled',
    detachedCiWatch: false,
    cancelledAt: record.cancelledAt ?? occurredAt,
    residuals,
    errors: [
      ...record.errors,
      ...failures.map(
        (effect): MachineParkError => ({
          phase: 'cancelled',
          action: `cancel.${effect.name}`,
          code: 'TERMINAL_CLEANUP_FAILED',
          message: effect.detail ?? `${effect.name} failed`,
          occurredAt,
          retryable: true,
        }),
      ),
    ],
  }));
}

async function repairIntentJournals(ctx: ParkingContext): Promise<Set<string>> {
  const blockedRunIds = new Set<string>();
  const journals = await ctx.deps.loadIntentJournals();
  for (const journal of journals) {
    const { records } = journal;
    if (records.length === 0) continue;
    if (journal.kind === 'free-slot' || journal.kind === 'restore-slot') {
      for (const record of records) {
        const repaired =
          journal.kind === 'free-slot'
            ? await repairFreeSlotIntent(ctx, record)
            : await repairRestoreSlotIntent(ctx, record);
        if (!repaired) blockedRunIds.add(record.runId);
      }
      if (!records.some((record) => blockedRunIds.has(record.runId))) {
        await ctx.deps.deleteIntentJournal(
          journal.machine,
          journal.kind,
          journal.operationId,
          journal.scopeId,
        );
      }
      continue;
    }
    const repaired: Run[] = [];
    for (const record of records) {
      const run = ctx.deps.getRun(record.runId);
      if (!run) continue;
      if (run.park?.operationId === record.operationId && run.park.phase !== 'intent-persisted') {
        repaired.push(run);
        continue;
      }
      repaired.push(ctx.deps.updatePark(run.id, structuredClone(record)));
    }
    const results = await Promise.allSettled(
      repaired.map((run) => ctx.deps.persistRun(run, 'machine-pause-journal-repair')),
    );
    if (results.every((result) => result.status === 'fulfilled')) {
      await ctx.deps.deleteIntentJournal(journal.machine, journal.kind, journal.operationId);
    } else {
      for (const record of records) blockedRunIds.add(record.runId);
    }
  }
  return blockedRunIds;
}

/**
 * Finish a `free-slot` transition interrupted by a crash.
 *
 * Without this, a record already at `parked` is skipped by the phase
 * reconciler, so a run whose slot release landed but whose `slotFreedAt`
 * write did not would keep reading as an occupant — and fleet refresh would
 * re-bind the slot to it under whoever dispatch had already given it to.
 * Re-driving the idempotent completion settles both outcomes: the release is
 * finished, or it is proven already done.
 */
async function repairFreeSlotIntent(
  ctx: ParkingContext,
  record: MachineParkRecord,
): Promise<boolean> {
  // Phase is deliberately not consulted: a crash after the release landed
  // leaves a `partial` record that still needs finishing.
  //
  // The marker being on disk does NOT prove the transition was interrupted.
  // Only the CAS-refused path abandons it; the detach-failure and terminality
  // paths return with the marker intact, on purpose, so a later reconcile can
  // retry a transition that never touched the slot. Those retries are safe
  // because every step below is idempotent and re-checks its preconditions.
  const run = ctx.deps.getRun(record.runId);
  // Nothing to finish: the run is gone, terminal cleanup cleared the record,
  // or a restore already reclaimed the slot.
  if (!run?.park) return true;
  if (run.park.operationId !== record.operationId) return true;
  if (run.park.phase === 'restored' || run.park.phase === 'cancelled') return true;
  if (run.park.slotFreedAt) return true;
  if (isTerminalRunStatus(run.status)) return true;
  const freed = await completeSlotFree(ctx, record.runId, run.park, { recovering: true });
  // ADR-080 B5: a crash after the journal and before `parked` was published.
  // The journal carries the verified residuals, so the park finishes here.
  if (freed && record.residualsVerifiedAt && run.park.phase === 'resources-stopping') {
    await patchRecord(ctx, record.runId, (current) => ({
      ...current,
      phase: 'parked',
      residuals: record.residuals,
      residualsVerifiedAt: record.residualsVerifiedAt,
      parkedAt: current.parkedAt ?? ctx.deps.now(),
    }));
  }
  return freed;
}

/**
 * Finish a `restore-slot` transition interrupted by a crash.
 *
 * The mirror of {@link repairFreeSlotIntent}. Without it a restore that
 * claimed the slot and crashed before clearing `slotFreedAt` leaves a row
 * bound to a run that every reader still treats as parked-and-freed: fleet
 * refresh skips it, dispatch keeps offering the slot, and the operator's gate
 * stays fenced. Re-driving the idempotent rebind settles both outcomes.
 *
 * Returns false only when the repair should be retried on the next reconcile.
 * A slot a rival took in the meantime is NOT a retry: the record goes back to
 * being an ordinary freed park with the refusal recorded, which is exactly
 * the state a fresh restore attempt starts from, so the marker is dropped.
 */
async function repairRestoreSlotIntent(
  ctx: ParkingContext,
  record: MachineParkRecord,
): Promise<boolean> {
  const run = ctx.deps.getRun(record.runId);
  // Nothing to finish: the run is gone, terminal cleanup cleared the record,
  // or a later operation already settled it.
  if (!run?.park) return true;
  if (run.park.operationId !== record.operationId) return true;
  if (run.park.phase === 'restored' || run.park.phase === 'cancelled') return true;
  if (isTerminalRunStatus(run.status)) return true;
  // Nothing is owed any more, so the marker outlived its transition. Keyed on
  // the obligation rather than the stage list: every stage can be complete and
  // the record still `partial`, because the resume after them failed.
  if (!needsGateParkRestore(run)) return true;
  // The slot this record is homed to NOW, which a re-home moved before the
  // claim it crashed inside. Reading the journalled snapshot's `slotId` would
  // re-drive the rebind against the slot a successor holds — and then record
  // a `RESTORE_SLOT_TAKEN` refusal for a restore that had already picked a
  // different home.
  const homedSlotId = run.park.rehome?.toSlotId ?? run.park.slotId;
  const availability = await slotAcceptsRestore(ctx, homedSlotId, record.runId);
  if (!availability.ok) {
    await recordRestoreRefusal(
      ctx,
      record.runId,
      MachineParkEligibilityCodes.restoreSlotTaken,
      availability.reason,
    );
    return true;
  }
  const operationId = run.park.restoreProgress?.operationId ?? record.operationId;
  const done =
    run.park.restoreProgress?.operationId === operationId ? run.park.restoreProgress.completed : [];
  // Re-driving stages this attempt already landed costs four record patches
  // and a slot read every reconcile tick, for as long as the park sits
  // unrestored. Keeping the marker is right; repeating finished work is not.
  if (done.includes('rebind') && done.includes('reattach')) {
    return !needsGateParkRestore(requireRun(ctx, record.runId));
  }
  try {
    // Resumes from the recorded stage. Only the two FLEET-VISIBLE stages are
    // finished here: a crash between them leaves a row bound to a run every
    // reader still treats as freed, or a branch out of its working tree, and
    // both strand the fleet without an operator present. Reacquiring
    // capabilities and relaunching a worker are the operator's restore to
    // ask for, so those stages are left for it — and the marker stays until
    // they land, so nothing reads the restore as finished.
    // The record already names its home, so this is a plain re-drive rather
    // than a fresh selection: repair finishes the transition that was chosen,
    // it does not choose again.
    await rebindSlotStage(ctx, record.runId, run.park, operationId, {
      // `original` because the record already NAMES its home: repair finishes
      // the transition that was chosen, it never chooses again — and it must
      // not look like a fresh move, or the rollback would fire on a claim
      // race and drag the record back off the slot it is homed to.
      kind: 'original',
      slotId: homedSlotId,
    });
    await reattachWorkspaceStage(ctx, record.runId, operationId);
  } catch (error) {
    await appendError(ctx, record.runId, 'resources-restoring', 'slot.rebind', error);
    return false;
  }
  // The marker is dropped only when the record owes nothing at all. Reading
  // the stage list instead dropped it for a record whose stages all landed
  // and whose orchestration resume then failed — a `partial` that still needs
  // a restore, with nothing left on disk to finish it from.
  return !needsGateParkRestore(requireRun(ctx, record.runId));
}
