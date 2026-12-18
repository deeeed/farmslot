import type { MachineParkRecord, MachinePausePreviewResult, Run } from '@farmslot/protocol';

import { failRecord, observeResiduals, settleIntentDurability } from './durability.js';
import {
  appendError,
  emitRecord,
  patchCapability,
  patchRecord,
  patchResource,
  requireRun,
  withQueuedEmit,
} from './record-store.js';
import { finishSlotFree, journalSlotFree } from './slot-free.js';
import {
  expectedResidualState,
  intentFailureRecords,
  messageOf,
  recoveryHandleKey,
  settledPhase,
} from './state-helpers.js';
import type { ParkingContext } from './types.js';

/**
 * ADR-080 B5: the epoch each park acts under is fixed with its intent, so the
 * free it later journals can only release the slot this exact claim holds.
 */
async function readSlotEpochs(
  ctx: ParkingContext,
  runs: readonly Run[],
): Promise<Map<string, number>> {
  const rows = await Promise.all(runs.map((run) => ctx.deps.slotRow(run.slotId!)));
  return new Map(runs.map((run, index) => [run.id, Number(rows[index]?.slot_epoch)]));
}

export async function persistPauseIntents(
  ctx: ParkingContext,
  preview: MachinePausePreviewResult,
  operationId: string,
): Promise<{ records: MachineParkRecord[]; durable: boolean }> {
  const now = ctx.deps.now();
  const records = preview.runs
    .filter((item) => item.selected)
    .map((item) => {
      const run = requireRun(ctx, item.runId);
      const handle =
        preview.mode === 'release'
          ? Promise.resolve(
              ctx.recoveryHandles.get(recoveryHandleKey(run.id, item.generation)) ?? null,
            )
          : Promise.resolve(null);
      return { item, run, handle };
    });
  // Resolve every recovery input before the first in-memory or durable park write. A handle
  // drifting after preview rejects the entire batch without leaving a half-created record.
  const preflight = await Promise.all(
    records.map(async ({ item, run, handle }) => {
      const recoveryHandle = await handle;
      if (preview.mode === 'release') {
        if (!recoveryHandle) throw new Error(`run ${run.id} has no fresh recovery handle`);
        await ctx.deps.inspectRecoveryHandle(
          run,
          recoveryHandle,
          item.slotDisposition === 'freed' ? 'stopped-or-live' : 'live',
        );
      }
      return { item, run, recoveryHandle };
    }),
  );
  const fleet = await ctx.deps.loadFleet();
  for (const { item, run } of preflight) {
    const current = requireRun(ctx, run.id);
    const slot = fleet.slots.find((candidate) => candidate.slot === item.slotId);
    if (
      current.status !== item.status ||
      (current.engineState?.generation ?? 0) !== item.generation ||
      current.slotId !== item.slotId ||
      Boolean(current.park && !settledPhase(current.park.phase)) ||
      !slot ||
      slot.machine !== preview.machine ||
      (preview.mode === 'release' && slot.currentRunId !== run.id)
    ) {
      throw new Error(`run ${run.id} changed during final preflight; preview the batch again`);
    }
  }
  const slotEpochs = await readSlotEpochs(
    ctx,
    preflight.map(({ run }) => run),
  );
  const nextRecords = preflight.map(({ item, run, recoveryHandle }) => {
    const slotEpoch = slotEpochs.get(run.id);
    const record: MachineParkRecord = {
      version: 1,
      operationId,
      previewId: preview.previewId,
      runId: run.id,
      generation: item.generation,
      machine: preview.machine,
      slotId: run.slotId!,
      ...(Number.isSafeInteger(slotEpoch) ? { slotEpoch } : {}),
      mode: preview.mode,
      phase: 'intent-persisted',
      slotDisposition: item.slotDisposition,
      ...(item.slotDisposition === 'freed'
        ? (() => {
            const workspace = ctx.parkWorkspaces.get(recoveryHandleKey(run.id, item.generation));
            return workspace ? { preservedWorkspace: structuredClone(workspace) } : {};
          })()
        : {}),
      prePauseStatus: run.status,
      prePauseCurrentStep: item.currentStep,
      resourceManifest: structuredClone(item.resourceManifest),
      recoveryHandle,
      errors: [],
      residuals: {
        runner: 'running',
        resources: item.resourceManifest.resources.map((resource) => ({
          resourceId: resource.resourceId,
          state: 'running',
        })),
      },
      createdAt: now,
      updatedAt: now,
    };
    return { run, record };
  });
  try {
    await ctx.deps.writeIntentJournal(
      'pause',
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
  const resolved = nextRecords.map(({ run, record }) => ctx.deps.updatePark(run.id, record));
  const durable = await settleIntentDurability(ctx, resolved, 'pause', 'machine-pause-intent');
  for (const run of resolved) await emitRecord(ctx, run.park!);
  for (const { item } of preflight) {
    ctx.recoveryHandles.delete(recoveryHandleKey(item.runId, item.generation));
    ctx.parkWorkspaces.delete(recoveryHandleKey(item.runId, item.generation));
  }
  return { records: resolved.map((run) => structuredClone(run.park!)), durable };
}

export async function parkOne(ctx: ParkingContext, runId: string): Promise<void> {
  const run = requireRun(ctx, runId);
  const record = run.park!;
  try {
    await patchRecord(ctx, runId, (current) => ({ ...current, phase: 'orchestration-pausing' }));
    await withQueuedEmit(ctx, (emit) => ctx.deps.pauseRun(runId, emit));
    await patchRecord(ctx, runId, (current) => ({
      ...current,
      phase: 'orchestration-paused',
    }));
  } catch (error) {
    await failRecord(ctx, runId, 'orchestration-pausing', 'run.pause', error);
    return;
  }
  if (record.mode === 'orchestration') {
    const latest = requireRun(ctx, runId);
    const residuals = await observeResiduals(ctx, latest, latest.park!);
    await patchRecord(ctx, runId, (current) => ({
      ...current,
      phase: 'parked',
      residuals,
      parkedAt: ctx.deps.now(),
    }));
    return;
  }
  const handle = record.recoveryHandle!;
  try {
    await patchRecord(ctx, runId, (current) => ({ ...current, phase: 'runner-stopping' }));
    await ctx.deps.stopRunner(requireRun(ctx, runId), handle);
    await patchRecord(ctx, runId, (current) => ({ ...current, phase: 'runner-stopped' }));
  } catch (error) {
    await failRecord(ctx, runId, 'runner-stopping', 'runner.stop', error);
    return;
  }
  await patchRecord(ctx, runId, (current) => ({ ...current, phase: 'resources-stopping' }));
  let failed = false;
  const beforeCapabilityStatus =
    record.resourceManifest.capabilityLeases.length > 0
      ? await ctx.deps.capabilityStatus(record.slotId)
      : null;
  for (const lease of record.resourceManifest.capabilityLeases) {
    const currentLease = beforeCapabilityStatus?.leases.find(
      (candidate) => candidate.id === lease.leaseId,
    );
    const alreadyReleased =
      currentLease?.state === 'released' &&
      (lease.warmAffinityRetained ||
        (!currentLease.keepWarmUntil && !currentLease.providerCleanupDeferred));
    if (alreadyReleased) {
      await patchCapability(ctx, runId, lease.leaseId, {
        state: 'released',
        error: undefined,
      });
      continue;
    }
    await patchCapability(ctx, runId, lease.leaseId, { state: 'releasing', error: undefined });
    try {
      const result = await ctx.deps.releaseCapability({
        slotId: record.slotId,
        runId,
        leaseId: lease.leaseId,
        capabilityId: lease.capabilityId,
        ...(lease.warmAffinityRetained ? { keepWarm: true } : {}),
      });
      const failure = result.failures.find((item) => item.leaseId === lease.leaseId);
      if (!result.ok || failure) throw new Error(failure?.reason ?? 'capability release failed');
      if (result.retained.some((item) => item.id === lease.leaseId)) {
        await patchCapability(ctx, runId, lease.leaseId, {
          state: 'held',
          error: 'capability registry retained this lease',
        });
        continue;
      }
      const released = result.released.some((item) => item.id === lease.leaseId);
      if (!released) {
        throw new Error('capability registry did not release or retain the exact lease');
      }
      await patchCapability(ctx, runId, lease.leaseId, {
        state: 'released',
        error: undefined,
      });
    } catch (error) {
      failed = true;
      await patchCapability(ctx, runId, lease.leaseId, {
        state: 'failed',
        error: messageOf(error),
      });
      await appendError(ctx, runId, 'resources-stopping', 'capability.release', error);
    }
  }
  for (const resource of record.resourceManifest.resources) {
    if (resource.capabilityLeaseIds.length > 0) continue;
    // A retained resource is one the catalog says nothing in this release
    // stops. Parking must not stop it either, or it would take down a
    // lifecycle it does not own (the sandbox gateway UI, for one).
    if (resource.releaseEffect === 'retain') continue;
    await patchResource(ctx, runId, resource.resourceId, { phase: 'stopping', error: undefined });
    try {
      const result = await ctx.deps.stopResource(record.slotId, resource.resourceId);
      if (!result.ok) throw new Error(result.detail ?? 'resource shutdown failed');
      await patchResource(ctx, runId, resource.resourceId, {
        phase: 'stopped',
        stoppedAt: ctx.deps.now(),
        error: undefined,
      });
    } catch (error) {
      failed = true;
      await patchResource(ctx, runId, resource.resourceId, {
        phase: 'failed',
        error: messageOf(error),
      });
      await appendError(
        ctx,
        runId,
        'resources-stopping',
        'resource.shutdown',
        error,
        resource.resourceId,
      );
    }
  }
  if (record.resourceManifest.capabilityLeases.length > 0) {
    const finalCapabilityStatus = await ctx.deps.capabilityStatus(record.slotId);
    for (const lease of record.resourceManifest.capabilityLeases) {
      const finalLease = finalCapabilityStatus.leases.find(
        (candidate) => candidate.id === lease.leaseId,
      );
      const state = finalLease?.state;
      const releaseSettled =
        state === 'released' &&
        (lease.warmAffinityRetained ||
          (!finalLease?.keepWarmUntil && !finalLease?.providerCleanupDeferred));
      if (releaseSettled) {
        await patchCapability(ctx, runId, lease.leaseId, {
          state: 'released',
          error: undefined,
        });
        continue;
      }
      failed = true;
      await patchCapability(ctx, runId, lease.leaseId, {
        state: 'failed',
        error: `capability lease remained '${state ?? 'missing'}' after release`,
      });
      await appendError(
        ctx,
        runId,
        'resources-stopping',
        'capability.release-retained',
        new Error(`capability lease '${lease.leaseId}' remained '${state ?? 'missing'}'`),
      );
    }
  }
  if (await recordOpenSharedWindows(ctx, runId)) failed = true;
  const latest = requireRun(ctx, runId);
  const residuals = await observeResiduals(ctx, latest, latest.park!);
  if (residuals.runner !== 'stopped') {
    failed = true;
    await appendError(
      ctx,
      runId,
      'runner-stopping',
      'runner.residual',
      new Error(`runner remained '${residuals.runner}' after release pause`),
    );
  }
  for (const resource of record.resourceManifest.resources) {
    const residual = residuals.resources.find(
      (candidate) => candidate.resourceId === resource.resourceId,
    );
    const expected = expectedResidualState(resource);
    if (residual?.state === expected) {
      await patchResource(ctx, runId, resource.resourceId, {
        // A retained resource was never stopped, so it carries no stoppedAt;
        // its settled phase records that park verified it still running.
        ...(expected === 'stopped'
          ? { phase: 'stopped' as const, stoppedAt: ctx.deps.now() }
          : { phase: 'retained' as const }),
        error: undefined,
      });
      continue;
    }
    failed = true;
    await appendError(
      ctx,
      runId,
      'resources-stopping',
      'resource.residual',
      new Error(
        `resource '${resource.resourceId}' is '${residual?.state ?? 'missing'}'; expected '${expected}'`,
      ),
      resource.resourceId,
    );
  }
  await publishPark(ctx, runId, record.slotDisposition, failed, residuals);
}

/**
 * ADR-080 B5: shared-device windows close (outgoing leg, clean receipt) with
 * their leases; a window still open means the device is not handed back.
 */
async function recordOpenSharedWindows(ctx: ParkingContext, runId: string): Promise<boolean> {
  const open = (await ctx.deps.sharedWindowsHeld?.(runId)) ?? [];
  for (const windowId of open) {
    await appendError(
      ctx,
      runId,
      'resources-stopping',
      'shared.window-open',
      new Error(`shared-device window '${windowId}' is open or quarantined; the slot cannot park`),
    );
  }
  return open.length > 0;
}

/**
 * Gated on a clean park: freeing the slot publishes it for dispatch, so a run
 * whose runner or resources are still up must keep it. ADR-080 B5: the
 * free-slot journal, with the verified residuals, is durable BEFORE `parked`.
 */
async function publishPark(
  ctx: ParkingContext,
  runId: string,
  disposition: MachineParkRecord['slotDisposition'],
  failed: boolean,
  residuals: MachineParkRecord['residuals'],
): Promise<void> {
  const freeing = !failed && disposition === 'freed';
  const verified = { residuals, ...(freeing ? { residualsVerifiedAt: ctx.deps.now() } : {}) };
  const journalled = { ...requireRun(ctx, runId).park!, ...verified };
  if (freeing && !(await journalSlotFree(ctx, runId, journalled))) return;
  await patchRecord(ctx, runId, (current) => ({
    ...current,
    ...verified,
    phase: failed ? 'partial' : 'parked',
    parkedAt: ctx.deps.now(),
  }));
  if (freeing) await finishSlotFree(ctx, runId, requireRun(ctx, runId).park!);
}
