import type { MachineParkRecord, SlotResource } from '@farmslot/protocol';

import {
  appendError,
  completeRestoreStage,
  patchCapability,
  patchResource,
  recordRestoreEffect,
} from './record-store.js';
import { messageOf } from './state-helpers.js';
import type { ParkingContext } from './types.js';

/**
 * Prove every `retain` resource in the manifest is still running, before the
 * restore is allowed to acquire or boot anything. Returns false and records a
 * typed failure per dead resource; the caller then settles `partial` and the
 * fence stays up, because a retained resource that stopped means something
 * outside this run took down a lifecycle the park promised to leave alone.
 */
export async function verifyRetainedResources(
  ctx: ParkingContext,
  runId: string,
  record: MachineParkRecord,
  statusById: Map<string, SlotResource['status']> | null,
): Promise<boolean> {
  const retained = record.resourceManifest.resources.filter(
    (resource) => resource.releaseEffect === 'retain' && !resource.warmAffinityRetained,
  );
  if (retained.length === 0) return true;
  if (!statusById) return false;
  let intact = true;
  for (const resource of retained) {
    const status = statusById.get(resource.resourceId);
    if (status === 'running') {
      await recordRestoreEffect(ctx, runId, {
        resourceId: resource.resourceId,
        action: 'verified',
        ok: true,
      });
      continue;
    }
    intact = false;
    await recordRestoreEffect(ctx, runId, {
      resourceId: resource.resourceId,
      action: 'verified',
      ok: false,
      reason: `observed '${status ?? 'missing'}'`,
    });
    const failure = new Error(
      `retained resource '${resource.resourceId}' is '${status ?? 'missing'}'; park never stopped it, so restore will not boot it`,
    );
    await patchResource(ctx, runId, resource.resourceId, {
      phase: 'failed',
      error: failure.message,
    });
    await appendError(
      ctx,
      runId,
      'resources-restoring',
      'resource.retained-verify',
      failure,
      resource.resourceId,
    );
  }
  return intact;
}

/**
 * Execute the resource & capability restoration phase inside an active
 * `runWithResourceLifecycleContext` scope. Mutates `state.failed` on any
 * verification, capability, or boot failure (including drained forbidden
 * lifecycle effects).
 */
export async function restoreSlotResources(
  ctx: ParkingContext,
  params: {
    runId: string;
    record: MachineParkRecord;
    freedSlot: boolean;
    restoreOperationId: string;
    preAcquire: Map<string, SlotResource['status']> | null;
    actedOn: ReadonlySet<string>;
    drainPerformed: () => Promise<void>;
    state: { failed: boolean };
  },
): Promise<void> {
  const {
    runId,
    record,
    freedSlot,
    restoreOperationId,
    preAcquire,
    actedOn,
    drainPerformed,
    state,
  } = params;

  const retainedFailure = !(await verifyRetainedResources(ctx, runId, record, preAcquire));
  if (retainedFailure) {
    state.failed = true;
    // Say plainly which resources this restore never touched, so the record
    // reads as a complete account rather than a silence to interpret.
    for (const resource of record.resourceManifest.resources) {
      if (resource.releaseEffect === 'retain') continue;
      await recordRestoreEffect(ctx, runId, {
        resourceId: resource.resourceId,
        action: 'skipped',
        ok: false,
        reason: 'a retained resource failed verification, so nothing was acquired or booted',
      });
    }
  }
  for (const lease of retainedFailure ? [] : record.resourceManifest.capabilityLeases) {
    let shouldAcquire = lease.state === 'released';
    if (lease.state === 'held' || lease.state === 'reacquired') continue;
    if (!shouldAcquire) {
      try {
        const status = await ctx.deps.capabilityStatus(record.slotId, runId);
        const persisted = status.leases.find((candidate) => candidate.id === lease.leaseId);
        if (persisted?.state === 'released') {
          shouldAcquire = true;
        } else if (persisted?.state === 'acquired') {
          await patchCapability(ctx, runId, lease.leaseId, {
            state: 'held',
            error: undefined,
          });
          continue;
        } else {
          throw new Error(
            `capability '${lease.capabilityId}' cannot be safely reacquired from state '${persisted?.state ?? 'missing'}'`,
          );
        }
      } catch (error) {
        state.failed = true;
        await patchCapability(ctx, runId, lease.leaseId, {
          state: 'failed',
          error: messageOf(error),
        });
        await appendError(ctx, runId, 'resources-restoring', 'capability.reconcile', error);
        continue;
      }
    }
    if (!shouldAcquire) continue;
    await patchCapability(ctx, runId, lease.leaseId, {
      state: 'reacquiring',
      error: undefined,
    });
    try {
      const result = await ctx.deps.acquireCapability({
        slotId: record.slotId,
        capabilityId: lease.capabilityId,
        ownerRunId: runId,
        ...(lease.ownerFamilyId ? { ownerFamilyId: lease.ownerFamilyId } : {}),
        proofRequirement: structuredClone(lease.proofRequirement),
        parameters: structuredClone(lease.parameters),
      });
      if (!result.ok) throw new Error(result.conflict.reason);
      await patchCapability(ctx, runId, lease.leaseId, {
        state: 'reacquired',
        restoredLeaseId: result.lease.id,
        error: undefined,
      });
    } catch (error) {
      state.failed = true;
      await patchCapability(ctx, runId, lease.leaseId, {
        state: 'failed',
        error: messageOf(error),
      });
      await appendError(ctx, runId, 'resources-restoring', 'capability.acquire', error);
    }
  }
  await drainPerformed();
  let observed = retainedFailure ? [] : await ctx.deps.observeResources(record.slotId);
  const observedById = new Map(observed.map((resource) => [resource.id, resource.status]));
  for (const resource of retainedFailure ? [] : record.resourceManifest.resources) {
    await patchResource(ctx, runId, resource.resourceId, {
      phase: 'restoring',
      error: undefined,
    });
    try {
      const status = observedById.get(resource.resourceId);
      if (resource.releaseEffect === 'retain' && !resource.warmAffinityRetained) {
        // Park never stopped this one, so booting it here would start a
        // second copy of something already running. Restore's job is to
        // prove the claim held: it is still up.
        if (status !== 'running') {
          throw new Error(
            `retained resource '${resource.resourceId}' is '${status ?? 'missing'}'; park never stopped it, so restore will not boot it`,
          );
        }
      } else if (status === 'stopped') {
        // No effect recorded here: the code that runs the boot hook reports
        // it, so a boot reached through a capability acquire and a boot
        // reached from this line land in the record the same way.
        const result = await ctx.deps.startResource(record.slotId, resource.resourceId);
        if (!result.ok) throw new Error(result.detail ?? 'resource boot failed');
        observedById.set(resource.resourceId, 'running');
      } else if (status === 'running') {
        // Only when the restore did nothing to it. A resource an
        // acquisition already booted is running for a reason the record
        // states; adding a verification on top would report the same
        // resource twice and hide which of the two actually happened.
        if (!actedOn.has(resource.resourceId)) {
          await recordRestoreEffect(ctx, runId, {
            resourceId: resource.resourceId,
            action: 'verified',
            ok: true,
          });
        }
      } else {
        throw new Error(
          `resource '${resource.resourceId}' is '${status ?? 'missing'}'; refusing an unobserved boot`,
        );
      }
      await patchResource(ctx, runId, resource.resourceId, {
        phase: 'restored',
        restoredAt: ctx.deps.now(),
        error: undefined,
      });
    } catch (error) {
      state.failed = true;
      await patchResource(ctx, runId, resource.resourceId, {
        phase: 'failed',
        error: messageOf(error),
      });
      await appendError(
        ctx,
        runId,
        'resources-restoring',
        'resource.boot',
        error,
        resource.resourceId,
      );
    }
  }
  await drainPerformed();
  try {
    observed = retainedFailure ? [] : await ctx.deps.observeResources(record.slotId);
    const finalById = new Map(observed.map((resource) => [resource.id, resource.status]));
    for (const resource of retainedFailure ? [] : record.resourceManifest.resources) {
      if (finalById.get(resource.resourceId) === 'running') continue;
      state.failed = true;
      await appendError(
        ctx,
        runId,
        'resources-restoring',
        'resource.restore-verify',
        new Error(
          `resource '${resource.resourceId}' is '${finalById.get(resource.resourceId) ?? 'missing'}' after restore`,
        ),
        resource.resourceId,
      );
    }
  } catch (error) {
    state.failed = true;
    await appendError(ctx, runId, 'resources-restoring', 'resource.restore-verify', error);
  }
  if (freedSlot && !state.failed) {
    await completeRestoreStage(ctx, runId, restoreOperationId, 'reacquire');
  }
}
