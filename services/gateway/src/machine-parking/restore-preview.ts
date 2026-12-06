import {
  MachineParkEligibilityCodes,
  type MachineParkRecord,
  type MachinePauseRestorePreviewRun,
  type MachinePauseRestoreTarget,
  type MachinePauseSelector,
  parkOriginalSlotId,
  type Run,
} from '@farmslot/protocol';

import { settleIntentDurability } from './durability.js';
import { emitRecord, patchRecord, requireRun } from './record-store.js';
import {
  inspectRestoreWorkspace,
  parkHostOwnership,
  slotAcceptsRestore,
} from './restore-slot-checks.js';
import { resolveRestoreSlotTarget } from './restore-target.js';
import {
  assertKnownMachine,
  digestPreview,
  expectedRestoreRunnerState,
  intentFailureRecords,
  isGateParkRecord,
  isPauseMode,
  messageOf,
  owesFreedSlotStages,
  selectedBySelector,
  selectRestoreRuns,
  stableJson,
  zeroEffectRecord,
} from './state-helpers.js';
import type { ParkingContext, RestoreSlotTarget } from './types.js';

export async function buildRestorePreview(
  ctx: ParkingContext,
  machine: string,
  selector: MachinePauseSelector,
) {
  const fleet = await ctx.deps.loadFleet();
  assertKnownMachine(machine, fleet);
  const records = selectRestoreRuns(ctx.deps.allRuns(), machine, selector);
  const runs: MachinePauseRestorePreviewRun[] = await Promise.all(
    records.map(async (run) => {
      const record = structuredClone(run.park!);
      const selected = selectedBySelector(run.id, selector);
      const slot = fleet.slots.find((candidate) => candidate.slot === record.slotId);
      const freed = owesFreedSlotStages(record);
      // Resolved once and shared by the verdict and the target, so a client
      // never sees a rejection that disagrees with the target beside it. This
      // is also where a re-home becomes visible: the resolver answers with a
      // different slot, and the preview reports it before the operator
      // commits to answering the gate.
      const resolved:
        | { ok: true; target: RestoreSlotTarget }
        | { ok: false; code: string; reason: string } = freed
        ? await resolveRestoreSlotTarget(ctx, run, record, fleet)
        : { ok: true, target: { kind: 'original', slotId: record.slotId } };
      const restoreTarget: MachinePauseRestoreTarget = {
        slotId: resolved.ok ? resolved.target.slotId : record.slotId,
        originalSlotId: parkOriginalSlotId(record),
        disposition: record.slotDisposition ?? 'retained',
        available: freed
          ? resolved.ok
          : Boolean(slot) && (record.mode !== 'release' || slot!.currentRunId === run.id),
      };
      const reject = (code: string, reason: string): MachinePauseRestorePreviewRun => ({
        runId: run.id,
        generation: run.engineState?.generation ?? 0,
        selected,
        eligibility: { eligible: false, code, reason },
        restoreTarget,
        record,
      });
      if (record.phase === 'restored' || record.phase === 'cancelled') {
        return reject('NOT_PARKED', `park record is '${record.phase}'`);
      }
      if (!isPauseMode(record.mode)) {
        return reject('INVALID_MODE', `park record has invalid mode '${String(record.mode)}'`);
      }
      if (zeroEffectRecord(run, record)) {
        return {
          runId: run.id,
          generation: record.generation,
          selected,
          eligibility: {
            eligible: true,
            code: 'ELIGIBLE_ZERO_EFFECT_REPAIR',
            reason: 'No pause side effect landed; restore will settle the durable record only.',
          },
          restoreTarget,
          record,
        };
      }
      // A gate park deliberately PRESERVES the run's status — the run stays at
      // its gate rather than moving to `paused`. Requiring `paused` here would
      // therefore refuse every gate park that needs restoring, which is the
      // only exit a partial one has: its runner is already stopped, so the run
      // is fenced out of answering its gate until restore reloads the worker.
      if (run.status !== 'paused' && !isGateParkRecord(record)) {
        return reject('RUN_NOT_PAUSED', `run status is '${run.status}'`);
      }
      if ((run.engineState?.generation ?? 0) !== record.generation) {
        return reject('GENERATION_CHANGED', 'run generation changed while parked');
      }
      if (!slot || slot.machine !== machine) {
        return reject(
          'MACHINE_MISMATCH',
          'recorded slot no longer belongs to the selected machine',
        );
      }
      if (record.mode === 'release' && !record.recoveryHandle) {
        return reject('RECOVERY_HANDLE_MISSING', 'release park has no runner recovery handle');
      }
      if (freed) {
        // Every check below is READ-ONLY on purpose: a refusal here has
        // changed nothing, so the record stays parked and its gate stays
        // answerable once a slot comes back. The resolver above already
        // proved the target — including, for a re-home, that its workspace
        // and host can take the run — so its refusal is the verdict.
        if (!resolved.ok) return reject(resolved.code, resolved.reason);
        const rehoming = resolved.target.kind === 'rehome';
        // The run as it would be at the target. For the ordinary restore this
        // IS the run; for a re-home it is what asks the checks below about the
        // slot the restore is going to rather than the one it is leaving.
        const runAtTarget: Run = rehoming ? { ...run, slotId: resolved.target.slotId } : run;
        // Only when the resolver has NOT already proved it. A re-home target
        // reaches here having passed both proofs inside the resolver; asking
        // again costs a second round of git and tmux reads per candidate and
        // can answer differently, which would leave the preview refusing a
        // target its own resolver just approved.
        if (resolved.target.kind === 'original' && record.preservedWorkspace?.detachedAt) {
          const workspace = await inspectRestoreWorkspace(
            ctx,
            runAtTarget,
            record.preservedWorkspace,
          );
          if (!workspace.ok) {
            return reject(
              MachineParkEligibilityCodes.restoreWorkspaceUnavailable,
              workspace.reason,
            );
          }
        }
        // The pane the park recorded is routinely gone: freeing the slot hands
        // its tmux session to the next occupant. What must still hold is the
        // persisted session and the runner's declared reload — the pane is a
        // host the restore re-creates.
        const host =
          resolved.target.kind === 'rehome'
            ? resolved.target.host
            : await ctx.deps.inspectParkHost(
                runAtTarget,
                record.recoveryHandle!,
                await parkHostOwnership(ctx, run, record),
              );
        if (!host.ok) {
          return reject(MachineParkEligibilityCodes.restoreRunnerReloadFailed, host.reason);
        }
        return {
          runId: run.id,
          generation: record.generation,
          selected,
          eligibility: {
            eligible: true,
            code: rehoming
              ? MachineParkEligibilityCodes.restoreRehomed
              : 'ELIGIBLE_FREED_SLOT_RESTORE',
            reason:
              resolved.target.kind === 'rehome'
                ? `${resolved.target.reason}; the run will be restored into '${resolved.target.slotId}' with its preserved branch checked out there.`
                : host.disposition === 'exact'
                  ? 'The freed slot is still free and the persisted runner session is reloadable in place.'
                  : 'The freed slot is still free and the persisted runner session will be re-hosted on a new pane.',
          },
          restoreTarget,
          record,
        };
      }
      if (record.mode === 'release' && slot.currentRunId !== run.id) {
        return reject('SLOT_OWNERSHIP_CHANGED', 'slot no longer has the reviewed run ownership');
      }
      if (record.mode === 'release') {
        try {
          await ctx.deps.inspectRecoveryHandle(
            run,
            record.recoveryHandle!,
            expectedRestoreRunnerState(record),
          );
        } catch (error) {
          return reject('RECOVERY_HANDLE_STALE', messageOf(error));
        }
      }
      return {
        runId: run.id,
        generation: record.generation,
        selected,
        eligibility: {
          eligible: true,
          code: 'ELIGIBLE_RESTORE',
          reason:
            record.mode === 'release'
              ? 'The parked generation and exact slot ownership still match the durable record.'
              : 'The parked orchestration generation still belongs to the recorded machine slot.',
        },
        restoreTarget,
        record,
      };
    }),
  );
  return {
    machine,
    selector: structuredClone(selector),
    previewId: digestPreview('restore', {
      machine,
      selector,
      runs: runs.filter((run) => run.selected),
    }),
    runs,
  };
}

export async function persistRestoreIntents(
  ctx: ParkingContext,
  items: MachinePauseRestorePreviewRun[],
  operationId: string,
  previewId: string,
): Promise<{ records: MachineParkRecord[]; durable: boolean }> {
  const fleet = await ctx.deps.loadFleet();
  // Re-resolved INSIDE the machine transition, because the preview's read
  // happened outside it: a dispatch that took the target in between must stop
  // this restore before it writes an intent, and a re-home whose candidate
  // has since gone must be re-picked rather than executed from a stale read.
  const restoreTargets = new Map<string, RestoreSlotTarget>();
  for (const item of items) {
    if (!owesFreedSlotStages(item.record)) continue;
    const resolved = await resolveRestoreSlotTarget(
      ctx,
      requireRun(ctx, item.runId),
      item.record,
      fleet,
    );
    if (!resolved.ok) throw new Error(resolved.reason);
    restoreTargets.set(item.runId, resolved.target);
  }
  await Promise.all(
    items.map(async (item) => {
      if (item.eligibility.code === 'ELIGIBLE_ZERO_EFFECT_REPAIR') return;
      if (item.record.mode !== 'release') return;
      const run = requireRun(ctx, item.runId);
      if (!item.record.recoveryHandle) throw new Error(`run ${item.runId} has no recovery handle`);
      if (owesFreedSlotStages(item.record)) {
        // A freed park's recorded pane belongs to whoever dispatch gave the
        // slot to, so probing it would refuse every restore this slice
        // exists to allow. The persisted session and the runner's declared
        // reload are what must still hold.
        //
        // Asked about the TARGET, which a re-home has moved: probing the
        // original's session here would refuse the very restore the preview
        // just approved, and approving on the original's host would prove
        // nothing about the slot the reload will actually run in.
        const target = restoreTargets.get(item.runId);
        const rehoming = target?.kind === 'rehome';
        const coldContinuation = rehoming && target.reloadTier === 'cold-continuation';
        const host =
          coldContinuation && ctx.deps.inspectColdContinuationHost
            ? await ctx.deps.inspectColdContinuationHost(
                { ...run, slotId: target.slotId },
                target.handle,
              )
            : await ctx.deps.inspectParkHost(
                rehoming ? { ...run, slotId: target.slotId } : run,
                rehoming ? target.handle : item.record.recoveryHandle,
                rehoming ? undefined : await parkHostOwnership(ctx, run, item.record),
              );
        if (!host.ok) throw new Error(host.reason);
        return;
      }
      await ctx.deps.inspectRecoveryHandle(
        run,
        item.record.recoveryHandle,
        expectedRestoreRunnerState(item.record),
      );
    }),
  );
  for (const item of items) {
    const current = requireRun(ctx, item.runId);
    const slot = fleet.slots.find((candidate) => candidate.slot === item.record.slotId);
    const zeroEffect = item.eligibility.code === 'ELIGIBLE_ZERO_EFFECT_REPAIR';
    // Re-proved INSIDE the machine transition, because the preview's read
    // happened outside it: a dispatch that claimed the slot in between must
    // stop this restore before it writes an intent, not after.
    if (owesFreedSlotStages(item.record)) {
      const target = restoreTargets.get(item.runId);
      if (!target) throw new Error(`run ${item.runId} has no resolvable restore slot`);
      const availability = await slotAcceptsRestore(ctx, target.slotId, item.runId);
      if (!availability.ok) throw new Error(availability.reason);
    }
    if (
      // Same relaxation the preview applies: a gate park preserves the run's
      // status by design, so `paused` is the wrong precondition for it. Left
      // in place here, the preflight would refuse the very restore the
      // preview just declared eligible.
      (zeroEffect
        ? !current.park || !zeroEffectRecord(current, current.park)
        : current.status !== 'paused' && !isGateParkRecord(item.record)) ||
      (current.engineState?.generation ?? 0) !== item.generation ||
      current.slotId !== item.record.slotId ||
      !current.park ||
      stableJson(current.park) !== stableJson(item.record) ||
      !slot ||
      slot.machine !== item.record.machine ||
      // A freed park has no slot ownership by construction; its availability
      // was just re-proved above.
      (item.record.mode === 'release' &&
        !owesFreedSlotStages(item.record) &&
        slot.currentRunId !== item.runId)
    ) {
      throw new Error(`run ${item.runId} changed during restore preflight; preview again`);
    }
  }
  const nextRecords = items.map((item) => {
    const run = requireRun(ctx, item.runId);
    return {
      run,
      record: {
        ...structuredClone(run.park!),
        operationId,
        previewId,
        restoreDisposition:
          item.eligibility.code === 'ELIGIBLE_ZERO_EFFECT_REPAIR' ? 'zero-effect' : 'effectful',
        phase:
          item.eligibility.code === 'ELIGIBLE_ZERO_EFFECT_REPAIR'
            ? run.park!.phase
            : run.park!.mode === 'release'
              ? 'resources-restoring'
              : 'orchestration-resuming',
        updatedAt: ctx.deps.now(),
      } satisfies MachineParkRecord,
    };
  });
  try {
    await ctx.deps.writeIntentJournal(
      'restore',
      nextRecords.map(({ record }) => record),
    );
  } catch (error) {
    return {
      records: intentFailureRecords(
        nextRecords.map(({ record }) => record),
        error,
        ctx.deps.now(),
      ),
      durable: false,
    };
  }
  const updated = nextRecords.map(({ run, record }) => ctx.deps.updatePark(run.id, record));
  const durable = await settleIntentDurability(ctx, updated, 'restore', 'machine-restore-intent');
  for (const run of updated) await emitRecord(ctx, run.park!);
  return { records: updated.map((run) => structuredClone(run.park!)), durable };
}

export async function settleZeroEffectRestore(
  ctx: ParkingContext,
  item: MachinePauseRestorePreviewRun,
  operationId: string,
  previewId: string,
): Promise<void> {
  const run = requireRun(ctx, item.runId);
  if (!run.park || !zeroEffectRecord(run, run.park)) {
    throw new Error(`run ${item.runId} no longer has a zero-effect restore record`);
  }
  await patchRecord(ctx, run.id, (record) => ({
    ...record,
    operationId,
    previewId,
    phase: 'restored',
    restoredAt: ctx.deps.now(),
    restoredGeneration: run.engineState?.generation ?? record.generation,
  }));
}
