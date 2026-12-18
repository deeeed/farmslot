import type { RuntimeCapabilityLease } from '@farmslot/protocol';

import { closeReleasedSharedWindows } from '../shared-devices/registry-hooks.js';
import type { RuntimeCapabilityStoreSnapshot } from '../store.js';

import { drainFreedClaims } from './claim-drain.js';
import type { RegistryContext } from './core.js';
import {
  ACTIVE_STATES,
  holdsClaim,
  holdsProvider,
  recordCleanupFailure,
  releaseOrder,
  updateReferenceCounts,
} from './lease-predicates.js';
import type { RuntimeCapabilityCatalogContext } from './types.js';

/**
 * Roll back leases created during a failed acquire or batch pass in reverse
 * dependency order, retaining dependencies of any failed cleanup and draining
 * all freed claims at the end.
 *
 * `neverStartedId` names a lease refused before its provider action ran: its
 * claim is freed and drained, but no release hook runs for it.
 */
export async function rollbackLeases(
  ctx: RegistryContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  catalog: RuntimeCapabilityCatalogContext,
  leaseIds: string[],
  neverStartedId?: string,
): Promise<void> {
  // A rollback frees claims exactly like a release does. Without the drain at
  // the end, a reservation whose provider acquire failed released its claim
  // and left the next waiter queued behind nothing, with no future release to
  // wake it.
  const rolledBack: RuntimeCapabilityLease[] = [];
  const selectedIds = new Set(leaseIds);
  const roots = snapshot.leases.filter(
    (lease) => selectedIds.has(lease.id) && ACTIVE_STATES.has(lease.state),
  );
  const order = releaseOrder(snapshot, roots).filter((lease) => selectedIds.has(lease.id));
  const stillHolding = new Set<string>();

  for (const lease of order) {
    const entry = catalog.capabilities.find((capability) => capability.id === lease.capabilityId);
    if (!entry) {
      lease.state = 'error';
      lease.cleanupFailure = 'Provider is no longer in the project capability catalog';
      lease.updatedAt = ctx.timestamp();
      stillHolding.add(lease.id);
      ctx.recordEvent(snapshot, {
        kind: 'cleanup-failed',
        slotId: lease.slotId,
        capabilityId: lease.capabilityId,
        leaseId: lease.id,
        owner: lease.owner,
        detail: lease.cleanupFailure,
      });
      continue;
    }
    const stillRequired = snapshot.leases.some(
      (candidate) =>
        candidate.id !== lease.id &&
        (!selectedIds.has(candidate.id) || stillHolding.has(candidate.id)) &&
        holdsClaim(candidate) &&
        candidate.dependencyLeaseIds.includes(lease.id),
    );
    if (stillRequired) {
      // Failed cleanup retains the entire dependency chain, just as release does.
      stillHolding.add(lease.id);
      continue;
    }
    const otherHolders = snapshot.leases.some(
      (candidate) =>
        candidate.id !== lease.id &&
        !selectedIds.has(candidate.id) &&
        candidate.slotId === lease.slotId &&
        candidate.capabilityId === lease.capabilityId &&
        holdsProvider(candidate),
    );
    const previousState = lease.state;
    // A reservation cannot reach here: every caller selects only leases this
    // acquire just created, and the one it may reuse has already had its wait
    // record cleared. Giving a reservation back is `releaseWaitingLease`,
    // which runs no provider action at all.
    const providerless = previousState === 'queued' || lease.id === neverStartedId;
    lease.state = 'releasing';
    lease.updatedAt = ctx.timestamp();
    ctx.recordEvent(snapshot, {
      kind: 'releasing',
      slotId: lease.slotId,
      capabilityId: lease.capabilityId,
      leaseId: lease.id,
      owner: lease.owner,
      detail: 'rolling back failed capability acquisition',
    });
    await ctx.persist(snapshot);

    const cleanup =
      otherHolders || providerless ? { ok: true } : await ctx.releaseProvider(lease, entry);
    lease.updatedAt = ctx.timestamp();
    if (!cleanup.ok) {
      lease.state = 'error';
      recordCleanupFailure(lease, cleanup, 'acquisition rollback failed');
      stillHolding.add(lease.id);
      ctx.recordEvent(snapshot, {
        kind: 'cleanup-failed',
        slotId: lease.slotId,
        capabilityId: lease.capabilityId,
        leaseId: lease.id,
        owner: lease.owner,
        detail: lease.cleanupFailure,
      });
      continue;
    }
    lease.state = 'released';
    lease.releasedAt = lease.updatedAt;
    lease.referenceCount = 0;
    lease.wait = undefined;
    // A rolled-back QUEUE PLACE frees nothing: it never held the claim it was
    // waiting for. Only leases that were holding one are handed to the drain.
    if (previousState !== 'queued') rolledBack.push(lease);
    ctx.recordEvent(snapshot, {
      kind: 'released',
      slotId: lease.slotId,
      capabilityId: lease.capabilityId,
      leaseId: lease.id,
      owner: lease.owner,
      detail: 'failed acquisition rolled back',
    });
    updateReferenceCounts(snapshot, lease.slotId, lease.capabilityId);
  }
  // ADR-080: a rolled-back dependency may have been the only holder of a shared
  // device window; it cleans up before the drain can offer the device on.
  await closeReleasedSharedWindows(ctx, snapshot, catalog.sharedDevice);
  drainFreedClaims(ctx, snapshot, rolledBack, catalog);
}
