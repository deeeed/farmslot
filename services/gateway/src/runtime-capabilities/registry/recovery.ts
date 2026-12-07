import type { RuntimeCapabilityLease } from '@farmslot/protocol';

import type { RuntimeCapabilityStoreSnapshot } from '../store.js';

import { drainFreedClaims } from './claim-drain.js';
import type { RegistryContext } from './core.js';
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
import { sweepWarmProviders } from './warm-sweep.js';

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
    await recoverLiveLease(ctx, snapshot, slotId, lease, entry, reclaimed);
  }
}

export async function recoverCapabilities(ctx: RegistryContext, slotIds?: string[]): Promise<void> {
  // The retained-provider sweep owns physical dependency ordering and keeps
  // dependencies when a parent stop fails. Recovery must use that same path.
  const swept = await sweepWarmProviders(
    ctx,
    (lease) =>
      (!slotIds || slotIds.includes(lease.slotId)) &&
      ctx.isFencedOwner(lease.owner.runId, lease.owner.familyId) &&
      (runsProvider(lease) || Boolean(lease.cleanupFailure)),
  );
  const stillShared = new Set(swept.stillHeld.map((lease) => lease.id));
  await ctx.mutate(async () => {
    const snapshot = ctx.options.store.copyForWrite();
    const active = snapshot.leases.filter(
      (lease) =>
        (ACTIVE_STATES.has(lease.state) || stillShared.has(lease.id)) &&
        (!slotIds || slotIds.includes(lease.slotId)),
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
    // After the whole recovery pass, so nothing is handed on while the fleet
    // is still being reconciled.
    drainFreedClaims(ctx, snapshot, reclaimed);
    await ctx.persist(snapshot);
  });
}
