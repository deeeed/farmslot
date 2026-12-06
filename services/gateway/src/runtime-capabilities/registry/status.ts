import type {
  RuntimeCapabilityClaimWaiter,
  RuntimeCapabilityListResult,
  RuntimeCapabilityStatusParams,
  RuntimeCapabilityStatusResult,
} from '@farmslot/protocol';

import { leaseNeedsRetention } from '../store.js';

import type { RegistryContext } from './core.js';
import { claimQueueOrder, scopedWaitOf } from './lease-predicates.js';

export async function listCapabilities(
  ctx: RegistryContext,
  slotId: string,
): Promise<RuntimeCapabilityListResult> {
  await ctx.initialize();
  const catalog = await ctx.options.catalogForSlot(slotId);
  return {
    slotId,
    project: catalog.project,
    ...(catalog.recordingCapability ? { recordingCapability: catalog.recordingCapability } : {}),
    capabilities: structuredClone(catalog.capabilities),
  };
}

export async function getCapabilityStatus(
  ctx: RegistryContext,
  params: RuntimeCapabilityStatusParams,
): Promise<RuntimeCapabilityStatusResult> {
  await ctx.initialize();
  const [catalog, snapshot] = await Promise.all([
    ctx.options.catalogForSlot(params.slotId),
    Promise.resolve(ctx.options.store.snapshot()),
  ]);
  const leases = snapshot.leases.filter(
    (lease) =>
      lease.slotId === params.slotId &&
      (!params.ownerRunId || lease.owner.runId === params.ownerRunId),
  );
  // A queued lease's pressure is why it is waiting; an ACTIVE lease only
  // carries pressure when the gate was off and the acquire went through
  // anyway. Both are worth surfacing, and a queued one wins because it
  // describes a lease that is still blocked.
  // An advisory only describes a lease that still exists: a released one's
  // snapshot is a record of what the machine looked like at an acquire that
  // is over, and reporting it would keep a dead reading on the slot forever.
  const pressure =
    [...leases].reverse().find((lease) => lease.state === 'queued' && lease.pressure)?.pressure ??
    [...leases]
      .reverse()
      .find(
        (lease) =>
          lease.pressure?.kind === 'host-pressure-advisory' &&
          lease.state !== 'released' &&
          lease.state !== 'error',
      )?.pressure;
  // Derived across EVERY slot, not just this one. `leases` is slot-filtered,
  // so on its own it cannot say how many runs are ahead of this slot's waiter
  // when the claim is machine- or fleet-scoped.
  const claimWaiters: RuntimeCapabilityClaimWaiter[] = [];
  const claimIds = new Set(
    leases.map((lease) => scopedWaitOf(lease)?.claimId).filter((id): id is string => Boolean(id)),
  );
  for (const claimId of [...claimIds].sort()) {
    claimQueueOrder(snapshot.leases, claimId).forEach((waiter, index) => {
      const wait = scopedWaitOf(waiter)!;
      claimWaiters.push({
        claimId,
        scope: wait.scope,
        position: index + 1,
        leaseId: waiter.id,
        slotId: waiter.slotId,
        capabilityId: waiter.capabilityId,
        owner: structuredClone(waiter.owner),
        enqueuedAt: wait.enqueuedAt,
        blockingOwner: structuredClone(wait.blockingOwner),
        blockingLeaseId: wait.blockingLeaseId,
      });
    });
  }
  return {
    slotId: params.slotId,
    project: catalog.project,
    catalog: structuredClone(catalog.capabilities),
    leases,
    ...(claimWaiters.length > 0 ? { claimWaiters } : {}),
    proofPlans: Object.fromEntries(
      Object.entries(snapshot.proofPlans).filter(
        ([runId, plan]) =>
          plan.slotId === params.slotId && (!params.ownerRunId || runId === params.ownerRunId),
      ),
    ),
    events: snapshot.events.filter(
      (event) =>
        event.slotId === params.slotId &&
        (!params.ownerRunId || event.owner?.runId === params.ownerRunId),
    ),
    ...(pressure ? { pressure: structuredClone(pressure) } : {}),
    ...(catalog.posture ? { posture: structuredClone(catalog.posture) } : {}),
  };
}

/** Lifecycle ownership inspection needs a snapshot after in-flight provider starts settle. */
export async function settledCapabilityStatus(
  ctx: RegistryContext,
  slotId: string,
): Promise<RuntimeCapabilityStatusResult> {
  await ctx.waitMutationTail();
  return getCapabilityStatus(ctx, { slotId });
}

/**
 * A slot resource boot or shutdown, checked under the acquisition lock but run
 * outside it: one slot's controls queue behind each other, never other slots'.
 * A device control stays visible to the cross-slot device guard while it runs.
 * `onWait` fires when an earlier control on this slot is still running.
 * `retainDevice` keeps the device holder until work the callback leaves running
 * settles, while the slot's queue moves on.
 */
export async function withSlotResourceShutdown<T>(
  ctx: RegistryContext,
  slotId: string,
  ownerRunId: string,
  resourceId: string,
  device: boolean,
  shutdown: (retainDevice: (stillRunning: Promise<unknown>) => void) => Promise<T>,
  onWait?: () => void,
): Promise<{ ok: true; value: T } | { ok: false; reason: string }> {
  const previous = ctx.slotControlTails.get(slotId);
  let release!: () => void;
  const tail = new Promise<void>((resolve) => {
    release = resolve;
  });
  ctx.slotControlTails.set(slotId, tail);
  try {
    if (previous) {
      onWait?.();
      await previous;
    }
    const control = { slotId, ownerRunId, resourceId };
    const refusal = await ctx.mutate(async () => {
      const leases = ctx.options.store.snapshot().leases.filter(leaseNeedsRetention);
      if (leases.some((lease) => lease.slotId === slotId && lease.owner.runId !== ownerRunId))
        return 'Another runtime capability owner still uses this slot';
      if (device) {
        if (!ctx.options.assertTargetAvailable) return 'Device ownership inspection is unavailable';
        const reason = await ctx.options.assertTargetAvailable({
          slotId,
          ownerRunId,
          capabilityId: resourceId,
          parameters: {},
          claimsDevice: true,
          activeLeases: leases,
          controls: [...ctx.deviceControls],
        });
        if (reason) return reason;
        // Registered under the same lock as its checks, so no acquire slips between.
        ctx.deviceControls.add(control);
      }
      return null;
    });
    if (refusal) return { ok: false, reason: refusal };
    let stillRunning: Promise<unknown> | undefined;
    try {
      return {
        ok: true,
        value: await shutdown((running) => {
          stillRunning = running;
        }),
      };
    } finally {
      const retained = stillRunning;
      if (retained)
        void retained.then(
          () => ctx.deviceControls.delete(control),
          () => ctx.deviceControls.delete(control),
        );
      else ctx.deviceControls.delete(control);
    }
  } finally {
    release();
    if (ctx.slotControlTails.get(slotId) === tail) ctx.slotControlTails.delete(slotId);
  }
}

/** Run eviction must retain every unresolved provider, even after slot detach. */
export async function assertRunReleased(ctx: RegistryContext, ownerRunId: string): Promise<void> {
  await ctx.initialize();
  await ctx.waitMutationTail();
  const retained = ctx.options.store
    .snapshot()
    .leases.find(
      (lease) =>
        lease.owner.runId === ownerRunId &&
        (lease.state === 'queued' || leaseNeedsRetention(lease)),
    );
  if (retained)
    throw new Error(
      `Run ${ownerRunId} still owns capability ${retained.capabilityId} on slot ${retained.slotId}; finish provider cleanup before eviction`,
    );
}
