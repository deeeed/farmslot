import type { RuntimeCapabilityLease } from '@farmslot/protocol';

import { recoverSharedDevices } from '../shared-devices/recovery.js';
import { sharedDeviceOfLease } from '../shared-devices/registry-hooks.js';
import type { RuntimeCapabilityStoreSnapshot } from '../store.js';

import { drainClaimIds, drainFreedClaims } from './claim-drain.js';
import type { RegistryContext } from './core.js';
import type { DeviceLock } from './device-locks.js';
import { claimsOfEntry } from './lease-factory.js';
import {
  ACTIVE_STATES,
  holdsClaim,
  holdsProvider,
  isClaimReservation,
  runsProvider,
  updateReferenceCounts,
} from './lease-predicates.js';
import {
  recoverFencedLease,
  recoverLiveLease,
  recoverQueuedLease,
  recoverReleasingLease,
  recoverReservationLease,
  rejectSlotLeasesForMissingCatalog,
} from './recovery-handlers.js';
import type { RuntimeCapabilityCatalogContext } from './types.js';
import { sweepUnlockedProviders } from './warm-sweep.js';

/**
 * ADR-080 pool conversion. A lease taken before its slot moved the device to
 * `$shared` holds the old slot-scoped claim, so nothing would stop another
 * slot from opening a window on the same physical device. It takes the
 * physical claim now, with `legacy-unattributed` authority (only its run or an
 * admin may act on it); the next borrower then gets a first-admission
 * preflight with no prior marker, which quarantines anything left behind.
 */
function convertPreSharedLeases(
  ctx: RegistryContext,
  catalog: RuntimeCapabilityCatalogContext,
  leases: readonly RuntimeCapabilityLease[],
): void {
  const physicalId = catalog.sharedDevice?.device.physicalId;
  if (!physicalId) return;
  for (const lease of leases) {
    if (lease.state === 'queued' || isClaimReservation(lease)) continue;
    if (lease.claims?.some((claim) => claim.id === physicalId)) continue;
    const entry = catalog.capabilities.find((capability) => capability.id === lease.capabilityId);
    const claims = entry ? claimsOfEntry(entry, lease.parameters) : [];
    if (!claims.some((claim) => claim.id === physicalId)) continue;
    lease.claims = claims;
    lease.authority ??= { kind: 'legacy-unattributed', adoptedAt: ctx.timestamp() };
  }
}

/**
 * A shared lease is adoptable only behind a `ready` window, or as a converted
 * pre-`$shared` lease (authority set, never admitted through a window). A
 * lease with neither crashed between its creation and its admission.
 */
function admittedOrConverted(
  snapshot: RuntimeCapabilityStoreSnapshot,
  lease: RuntimeCapabilityLease,
): boolean {
  const window = (snapshot.windows ?? []).find((candidate) =>
    candidate.leaseIds.includes(lease.id),
  );
  if (!window) return lease.authority?.kind === 'legacy-unattributed';
  return window.state === 'ready';
}

async function recoverSlotLeases(
  ctx: RegistryContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  slotId: string,
  leases: readonly RuntimeCapabilityLease[],
  reclaimed: RuntimeCapabilityLease[],
): Promise<void> {
  let catalog: RuntimeCapabilityCatalogContext;
  try {
    catalog = await ctx.options.catalogForSlot(slotId);
  } catch (error) {
    rejectSlotLeasesForMissingCatalog(ctx, snapshot, slotId, leases, error);
    return;
  }
  convertPreSharedLeases(ctx, catalog, leases);
  const initialProviderHolderCounts = new Map<string, number>();
  for (const candidate of leases) {
    if (!holdsProvider(candidate)) continue;
    initialProviderHolderCounts.set(
      candidate.capabilityId,
      (initialProviderHolderCounts.get(candidate.capabilityId) ?? 0) + 1,
    );
  }
  for (const lease of leases) {
    if (isClaimReservation(lease)) {
      recoverReservationLease(ctx, snapshot, slotId, lease, reclaimed);
      continue;
    }
    if (lease.state === 'queued') {
      recoverQueuedLease(ctx, snapshot, slotId, lease);
      continue;
    }
    const entry = catalog.capabilities.find((capability) => capability.id === lease.capabilityId);
    const sameCapabilityHolders = snapshot.leases.filter(
      (candidate) =>
        candidate.slotId === slotId &&
        candidate.capabilityId === lease.capabilityId &&
        holdsClaim(candidate),
    );
    const ambiguous =
      entry?.sharePolicy === 'exclusive' &&
      (initialProviderHolderCounts.get(lease.capabilityId) ?? 0) > 1;
    if (!entry || entry.provenance.digest !== lease.provenance.digest || ambiguous) {
      lease.state = 'error';
      lease.updatedAt = ctx.timestamp();
      lease.cleanupFailure = ambiguous
        ? 'Ambiguous exclusive ownership after restart; cleanup refused'
        : 'Stale or missing provider provenance after restart; cleanup refused';
      ctx.recordEvent(snapshot, {
        kind: 'recovery-rejected',
        slotId,
        capabilityId: lease.capabilityId,
        leaseId: lease.id,
        owner: lease.owner,
        detail: lease.cleanupFailure,
      });
      continue;
    }
    if (lease.state === 'releasing') {
      await recoverReleasingLease(
        ctx,
        snapshot,
        slotId,
        lease,
        entry,
        sameCapabilityHolders,
        reclaimed,
      );
      continue;
    }
    // Terminal fence applies BEFORE the health probe can re-adopt a live
    // provider for a run that already had its terminal cleanup (while sparing
    // the physical provider if a non-fenced sibling still holds it).
    if (ctx.isFencedOwner(lease.owner.runId, lease.owner.familyId)) {
      await recoverFencedLease(
        ctx,
        snapshot,
        slotId,
        lease,
        entry,
        sameCapabilityHolders,
        reclaimed,
      );
      continue;
    }
    // ADR-080 B5.2: readiness is never inferred from health. A shared-device
    // lease whose window has no durable incoming receipt is cleaned up, and
    // the shared recovery below quarantines whatever its admission touched.
    const unadmitted =
      sharedDeviceOfLease(catalog.sharedDevice, lease) && !admittedOrConverted(snapshot, lease)
        ? 'shared-device admission did not finish before the restart'
        : undefined;
    await recoverLiveLease(ctx, snapshot, slotId, lease, entry, reclaimed, unadmitted);
  }
}

export async function recoverCapabilities(ctx: RegistryContext, slotIds?: string[]): Promise<void> {
  const wanted = (slotId: string) => !slotIds || slotIds.includes(slotId);
  const waiting = await recoverUnlockedSlots(ctx, wanted, !slotIds);
  for (const [slotId, lock] of waiting) {
    await lock.freed;
    await recoverCapabilities(ctx, [slotId]);
  }
}

/**
 * One pass over the wanted slots, except those whose device an install holds: read now, such a
 * window would look never admitted and its device would be stopped. They are returned, so the
 * other slots do not wait with them.
 */
async function recoverUnlockedSlots(
  ctx: RegistryContext,
  wanted: (slotId: string) => boolean,
  afterRestart: boolean,
): Promise<Map<string, DeviceLock>> {
  // The retained-provider sweep owns physical dependency ordering and keeps
  // dependencies when a parent stop fails. Recovery must use that same path.
  const { summary: swept } = await sweepUnlockedProviders(
    ctx,
    (lease) =>
      wanted(lease.slotId) &&
      ctx.isFencedOwner(lease.owner.runId, lease.owner.familyId) &&
      (runsProvider(lease) || Boolean(lease.cleanupFailure)),
  );
  const stillShared = new Set(swept.stillHeld.map((lease) => lease.id));
  return ctx.mutate(async () => {
    const snapshot = ctx.options.store.copyForWrite();
    const locked = new Map<string, DeviceLock>();
    for (const window of snapshot.windows ?? []) {
      const lock = ctx.deviceLocks.ofWindow(window.id);
      if (lock && wanted(window.slotId)) locked.set(window.slotId, lock);
    }
    const recovering = (slotId: string) => wanted(slotId) && !locked.has(slotId);
    const active = snapshot.leases.filter(
      (lease) =>
        (ACTIVE_STATES.has(lease.state) || stillShared.has(lease.id)) && recovering(lease.slotId),
    );
    const bySlot = new Map<string, RuntimeCapabilityLease[]>();
    for (const lease of active) {
      const leases = bySlot.get(lease.slotId) ?? [];
      leases.push(lease);
      bySlot.set(lease.slotId, leases);
    }
    /**
     * Leases recovery itself released — an unhealthy holder it cleaned up, a
     * fenced owner's lease, a dropped queue place. Each frees a claim, and
     * without the drain below the waiter behind it would sit queued forever:
     * the release that would have woken it already happened, here.
     */
    const reclaimed: RuntimeCapabilityLease[] = [];
    for (const [slotId, leases] of bySlot) {
      await recoverSlotLeases(ctx, snapshot, slotId, leases, reclaimed);
    }
    for (const lease of active) updateReferenceCounts(snapshot, lease.slotId, lease.capabilityId);
    // Shared devices next: a window whose leases recovery just let go runs its
    // outgoing leg here, so the drain below can only hand on a clean device.
    const sharedClean = await recoverSharedDevices(
      ctx,
      snapshot,
      async (slotId) =>
        recovering(slotId) ? (await ctx.options.catalogForSlot(slotId)).sharedDevice : undefined,
      afterRestart,
    );
    // After the whole recovery pass, so nothing is handed on while the fleet
    // is still being reconciled.
    drainFreedClaims(ctx, snapshot, reclaimed);
    drainClaimIds(ctx, snapshot, sharedClean);
    await ctx.persist(snapshot);
    return locked;
  });
}
