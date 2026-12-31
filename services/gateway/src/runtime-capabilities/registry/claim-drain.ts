import type { RuntimeCapabilityLease } from '@farmslot/protocol';

import { sharedDeviceGrantBlocked } from '../shared-devices/windows.js';
import type { RuntimeCapabilityStoreSnapshot } from '../store.js';

import { claimsHeldByLease, claimStillHeld } from './claims.js';
import type { RegistryContext } from './core.js';
import { claimQueueOrder, holdsClaim, isClaimReservation } from './lease-predicates.js';
import type { RuntimeCapabilityCatalogContext } from './types.js';

/**
 * Release a lease that is only WAITING — a queue place, or a reservation no
 * provider ever booted for — and drain the claim it was holding.
 *
 * Deliberately does not read the project catalog. Every other release needs
 * one to find the provider's stop action; these have no provider to stop, so
 * asking for it bought nothing and cost the only thing that matters here:
 * `catalogForSlot` reads slot and project config from disk and throws for a
 * slot removed from the pool or a config that will not parse. That turned
 * "give this claim back" into a rejection, which reached an unhandled
 * rejection through the detached completion path, and made a single broken
 * slot poison the sweep for every other slot's stranded claim.
 *
 * Callers persist; this only mutates the snapshot, so a caller settling
 * several leases writes once.
 */
export function releaseWaitingLease(
  ctx: RegistryContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  lease: RuntimeCapabilityLease,
  detail: string,
  kind: 'released' | 'recovery-rejected',
  /**
   * Whether to drain here. A caller releasing SEVERAL of one owner's waits
   * drains once at the end instead: draining between them promotes that
   * owner's own next place in line, and the grant that follows boots a
   * provider for the very run that is walking away.
   */
  drain: 'drain' | 'defer' = 'drain',
): RuntimeCapabilityLease | undefined {
  const reservation = isClaimReservation(lease);
  ctx.recordEvent(snapshot, {
    kind,
    slotId: lease.slotId,
    capabilityId: lease.capabilityId,
    leaseId: lease.id,
    owner: lease.owner,
    detail,
  });
  lease.state = 'released';
  lease.updatedAt = ctx.timestamp();
  lease.releasedAt = lease.updatedAt;
  lease.referenceCount = 0;
  lease.wait = undefined;
  lease.health = { state: 'unknown', checkedAt: lease.releasedAt };
  // Only a RESERVATION was holding anything. A queue place holds nothing, so
  // handing it to the drain would free a claim its real holder still has.
  const freed = reservation ? lease : undefined;
  if (drain === 'drain') drainFreedClaims(ctx, snapshot, freed ? [freed] : []);
  return freed;
}

function collectFreedClaimIds(
  releasedLeases: readonly RuntimeCapabilityLease[],
  catalog?: RuntimeCapabilityCatalogContext,
): string[] {
  const freed = new Set<string>();
  for (const lease of releasedLeases) {
    // A keep-warm release frees nothing: the provider is deliberately still
    // running and `holdsClaim` still counts it. The sweeper that finally
    // stops it drains from here itself.
    if (lease.keepWarmUntil !== undefined || lease.providerCleanupDeferred !== undefined) continue;
    // Same-slot is the lease's own question, not the caller's. A catalog is
    // only the right fallback for a lease that predates `claims` AND lives on
    // the slot the catalog describes; trusting `catalog !== undefined` read a
    // foreign slot's lease through this slot's project.
    for (const claim of claimsHeldByLease(lease, catalog, catalog?.slotId === lease.slotId)) {
      freed.add(claim.id);
    }
  }
  return [...freed].sort();
}

/**
 * THE chokepoint. Every path that frees a claim ends here.
 *
 * A freed claim that never reaches this stalls its queue forever: nothing
 * else re-examines a `queued` lease, and no release will fire for a claim
 * that is already free. So a release, a failed acquire's rollback, restart
 * recovery, and the keep-warm sweeper all call this after their own pass has
 * finished — after, never during, so a teardown cannot hand a device to a
 * waiter while the slot it lives on is still being taken apart.
 *
 * Exactly one waiter is promoted per freed claim, to `acquiring` WITH its
 * wait record kept. That pair is the reservation: the claim is now held for
 * that owner, no provider action has run, and the record is durable enough
 * for a restart to find it and re-announce it. Saying `acquired` here would
 * report a live device that does not exist.
 */
export function drainFreedClaims(
  ctx: RegistryContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  /**
   * Leases whose claims this pass actually freed. A released QUEUE PLACE does
   * not belong here: it never held a claim — `holdsClaim` excludes `queued` —
   * so counting it would drain a claim that is still held and hand the head
   * waiter a reservation it could not complete. Callers know which of their
   * releases held a provider; only they can tell the two apart once the lease
   * has already been rewritten to `released`.
   */
  releasedLeases: readonly RuntimeCapabilityLease[],
  /** Only needed to read claims off a lease written before scopes existed. */
  catalog?: RuntimeCapabilityCatalogContext,
  options: DrainOptions = {},
): void {
  drainClaimIds(ctx, snapshot, collectFreedClaimIds(releasedLeases, catalog), options);
}

/**
 * The claims whose queue `leases` stand in, read BEFORE they are released. Leaving a queue frees no
 * claim, yet the run that left may have been the blocked head everyone behind it was waiting for:
 * pass these to {@link drainClaimIds} once the release is done. A claim whose recorded blocker still
 * holds and predates `claims` is left out: the drain's own re-check cannot see that holder.
 */
export function queuedClaimIds(
  snapshot: RuntimeCapabilityStoreSnapshot,
  leases: readonly RuntimeCapabilityLease[],
): string[] {
  return leases.flatMap(({ wait, ...lease }) =>
    wait?.kind === 'scoped-claim' &&
    lease.state === 'queued' &&
    !snapshot.leases.some(
      (other) =>
        other.id === wait.blockingLeaseId && other.claims === undefined && holdsClaim(other),
    )
      ? [wait.claimId]
      : [],
  );
}

export interface DrainOptions {
  /**
   * An owner that must not be served by this drain. Set by a caller that is
   * giving that run's places up: it can hold a wait on another slot, and
   * promoting it here would hand a claim back to the run that just said it
   * had stopped waiting.
   */
  skipOwnerRunId?: string;
}

/**
 * Drain named claims. Also the entry for ADR-080 drain triggers that free
 * nothing themselves (a cleared quarantine, a cancelled queued window, a config
 * reload): every waiter is re-checked below, so draining a claim that is still
 * held grants nothing.
 */
export function drainClaimIds(
  ctx: RegistryContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  claimIds: readonly string[],
  options: DrainOptions = {},
): void {
  for (const claimId of claimIds) {
    // A shared device is granted only with a clean receipt and no open window.
    if (sharedDeviceGrantBlocked(snapshot, claimId)) continue;
    for (const waiter of claimQueueOrder(snapshot.leases, claimId)) {
      // The run walking away from its waits is skipped, never served, and the
      // foreign waiters behind it still are.
      if (options.skipOwnerRunId === waiter.owner.runId) continue;
      // A queue place handed to a run that is already gone is a leak: nothing
      // would ever release the provider it is about to be given. Dropped
      // outright, with no provider action, because a queued lease has none.
      if (ctx.isFencedOwner(waiter.owner.runId, waiter.owner.familyId)) {
        // 'defer': a queue place frees nothing, and this is already inside the
        // drain — re-entering it here would be a loop over an empty set.
        releaseWaitingLease(
          ctx,
          snapshot,
          waiter,
          `queue slot for '${claimId}' dropped: owner run '${waiter.owner.runId}' already had its terminal capability cleanup`,
          'released',
          'defer',
        );
        continue;
      }
      // EVERY claim this waiter needs must be free, not just the one that was
      // released. A provider can declare several exclusive claims, and
      // reserving on one of them handed a run a lease it could never complete:
      // the acquire that finishes it re-checks them all, found the other still
      // held, and left the lease `acquiring` with nothing able to move it.
      //
      // A holder that is still there stops the queue at its HEAD rather than
      // being skipped past: the queue is FIFO, and serving someone further
      // back because the head is still blocked is not.
      //
      // A waiter carrying NO claims is never reserved. `claims` is written on
      // every lease taken since scopes existed, so a queued lease without them
      // predates the queue itself and cannot be a scoped waiter — `?? []` read
      // that as "nothing blocks it" and reserved it unconditionally, on a claim
      // it had never asked for.
      if (waiter.claims === undefined) break;
      const blocked = waiter.claims.some((claim) => claimStillHeld(snapshot, waiter, claim.id));
      if (blocked) break;
      waiter.state = 'acquiring';
      waiter.updatedAt = ctx.timestamp();
      ctx.recordEvent(snapshot, {
        kind: 'acquiring',
        slotId: waiter.slotId,
        capabilityId: waiter.capabilityId,
        leaseId: waiter.id,
        owner: waiter.owner,
        detail: `resource '${claimId}' was released; reserved for the next run in the queue`,
      });
      ctx.announceGrant(waiter, claimId);
      const reservedClaim = waiter.claims.find((claim) => claim.id === claimId);
      if (reservedClaim?.access !== 'shared' || reservedClaim.capacity === undefined) break;
    }
  }
}
