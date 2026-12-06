import type { MachineParkPhase, MachineParkRecord, Run, SlotResource } from '@farmslot/protocol';

import type { MachineParkingIntentKind } from './journal.js';
import { appendError, emitRecord, patchRecord, requireRun } from './record-store.js';
import { intentFailureRecords, messageOf } from './state-helpers.js';
import type { ParkingContext } from './types.js';

export async function observeResiduals(ctx: ParkingContext, run: Run, record: MachineParkRecord) {
  // Once the slot is freed it belongs to whoever dispatch handed it to.
  // Probing it here would report the SUCCESSOR's runner and providers as this
  // run's residuals, so `machine.pause.status` would show a parked run
  // holding processes it does not own. The record is the authority instead:
  // the free only lands after the runner and every manifest resource were
  // observed stopped, so those observations are what it carries.
  //
  // Only while the slot is still ANOTHER's, though. `slotFreedAt` survives the
  // whole restore as the obligation marker, so reading it alone kept reporting
  // a restored run's live worker as stopped from a record written before the
  // rebind. Once `slotReboundAt` says the slot is ours again, probing it is
  // both safe and the only way to report what is actually there.
  if (record.slotFreedAt && !record.slotReboundAt) {
    return {
      runner: 'stopped' as const,
      resources: record.resourceManifest.resources.map((resource) => ({
        resourceId: resource.resourceId,
        state:
          resource.phase === 'stopped'
            ? ('stopped' as const)
            : // A retained resource was verified still running before the free;
              // the successor now shares it, so the record stays the authority.
              resource.phase === 'retained'
              ? ('running' as const)
              : ('unknown' as const),
        detail: 'observed before the slot was freed',
      })),
    };
  }
  let runner: 'running' | 'stopped' | 'unknown' =
    record.mode === 'orchestration' ? 'running' : 'unknown';
  if (record.recoveryHandle) {
    try {
      runner = await ctx.deps.runnerRunning(run, record.recoveryHandle);
    } catch {
      // Same fail-closed contract as the resource probe below: this function
      // reports what it could observe and never throws. It runs on the
      // settlement path of an operation that has already had its effects, so
      // a probe failure here must not erase the durable result of that
      // operation — `unknown` is the honest answer and the operator sees it.
      runner = 'unknown';
    }
  }
  let observed: SlotResource[] = [];
  try {
    observed = await ctx.deps.observeResources(record.slotId);
  } catch {
    // Residual collection is intentionally fail-closed: unknown is reported instead of
    // erasing the durable operation result when the node is temporarily unreachable.
    observed = [];
  }
  return {
    runner,
    resources: record.resourceManifest.resources.map((resource) => {
      const status = observed.find((item) => item.id === resource.resourceId)?.status;
      return {
        resourceId: resource.resourceId,
        state:
          status === 'running'
            ? ('running' as const)
            : status === 'stopped'
              ? ('stopped' as const)
              : ('unknown' as const),
        ...(status ? { detail: `observed ${status}` } : {}),
      };
    }),
  };
}

export async function failRecord(
  ctx: ParkingContext,
  runId: string,
  phase: MachineParkPhase,
  action: string,
  error: unknown,
): Promise<void> {
  await appendError(ctx, runId, phase, action, error);
  const run = requireRun(ctx, runId);
  const residuals = await observeResiduals(ctx, run, run.park!);
  await patchRecord(ctx, runId, (record) => ({ ...record, phase: 'partial', residuals }));
}

export async function persistIntentRecords(
  ctx: ParkingContext,
  runs: Run[],
  reason: string,
): Promise<boolean> {
  const results = await Promise.allSettled(runs.map((run) => ctx.deps.persistRun(run, reason)));
  const failures = results.flatMap((result, index) =>
    result.status === 'rejected' ? [{ run: runs[index]!, error: result.reason }] : [],
  );
  if (failures.length === 0) return true;
  const occurredAt = ctx.deps.now();
  const failedIds = failures.map(({ run }) => run.id).join(', ');
  for (const run of runs) {
    const current = run.park!;
    ctx.deps.updatePark(run.id, {
      ...structuredClone(current),
      phase: 'failed',
      updatedAt: occurredAt,
      errors: [
        ...current.errors,
        {
          phase: 'failed',
          action: 'intent.persist',
          code: 'INTENT_BATCH_NOT_DURABLE',
          message: `zero effects applied because intent persistence failed for: ${failedIds}`,
          occurredAt,
          retryable: true,
        },
      ],
    });
  }
  await Promise.allSettled(
    runs.map((run) => ctx.deps.persistRun(requireRun(ctx, run.id), `${reason}-failed`)),
  );
  return false;
}

export async function settleIntentDurability(
  ctx: ParkingContext,
  runs: Run[],
  kind: MachineParkingIntentKind,
  reason: string,
): Promise<boolean> {
  let durable = await persistIntentRecords(ctx, runs, reason);
  const operationId = runs[0]?.park?.operationId;
  if (!operationId) return false;
  if (durable) {
    try {
      await ctx.deps.deleteIntentJournal(runs[0]!.park!.machine, kind, operationId);
      return true;
    } catch (error) {
      const failed = intentFailureRecords(
        runs.map((run) => run.park!),
        error,
        ctx.deps.now(),
      );
      for (const record of failed) ctx.deps.updatePark(record.runId, record);
      await Promise.allSettled(
        failed.map((record) =>
          ctx.deps.persistRun(requireRun(ctx, record.runId), `${reason}-journal-cleanup-failed`),
        ),
      );
      durable = false;
    }
  }
  try {
    await ctx.deps.writeIntentJournal(
      kind,
      runs.map((run) => structuredClone(run.park!)),
    );
  } catch (error) {
    console.error(`[machine-pause] intent journal repair failed: ${messageOf(error)}`);
  }
  return durable;
}

export async function settleUnexpectedFailure(
  ctx: ParkingContext,
  runId: string,
  phase: MachineParkPhase,
  action: string,
  error: unknown,
  options: { syncGeneration?: boolean } = {},
): Promise<void> {
  const run = ctx.deps.getRun(runId);
  if (!run?.park) {
    console.error(
      `[machine-pause] ${action} for ${runId} failed without a park record: ${messageOf(error)}`,
    );
    return;
  }
  const residuals = await observeResiduals(ctx, run, run.park);
  const occurredAt = ctx.deps.now();
  // Bring the record's generation up to the run's — but ONLY for the caller
  // that can legitimately advance it.
  //
  // A restore advances it on purpose: the gate replay takes ownership, and
  // only afterwards can a write throw — the final `patchRecord` persists
  // outside the resume's own catch, so a persistence failure lands here.
  // Cloning the record verbatim would settle `partial` describing a
  // generation that no longer exists, and every retry would then be refused
  // by the preview's GENERATION_CHANGED check and the execute preflight.
  //
  // A PAUSE never advances it, so any bump seen on that path is foreign — a
  // replay or another actor moving the run while it parked. Absorbing it
  // there would defeat the GENERATION_CHANGED check for this record's later
  // restore, which is precisely the drift that check exists to catch.
  const liveGeneration =
    options.syncGeneration === true
      ? (run.engineState?.generation ?? run.park.generation)
      : run.park.generation;
  const next: MachineParkRecord = {
    ...structuredClone(run.park),
    generation: liveGeneration,
    phase,
    residuals,
    updatedAt: occurredAt,
    errors: [
      ...run.park.errors,
      {
        phase,
        action,
        code: 'UNEXPECTED_EFFECT_FAILURE',
        message: messageOf(error),
        occurredAt,
        retryable: true,
      },
    ],
  };
  const updated = ctx.deps.updatePark(runId, next);
  try {
    await ctx.deps.persistRun(updated, action);
  } catch (persistError) {
    console.error(
      `[machine-pause] could not persist ${action} failure for ${runId}: ${messageOf(persistError)}`,
    );
  }
  await emitRecord(ctx, next);
}
