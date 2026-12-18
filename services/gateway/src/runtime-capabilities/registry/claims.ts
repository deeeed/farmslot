import {
  type RuntimeCapabilityCatalogEntry,
  type RuntimeCapabilityLease,
  type RuntimeCapabilityLeaseClaim,
  widerRuntimeCapabilityClaimScope,
} from '@farmslot/protocol';

import type { RuntimeCapabilityStoreSnapshot } from '../store.js';

import { claimsOfEntry } from './lease-factory.js';
import {
  claimQueueOrder,
  claimReachesSlot,
  holdsClaim,
  holdsClaimAgainst,
} from './lease-predicates.js';
import type { ClaimConflict, ClaimRequest, RuntimeCapabilityCatalogContext } from './types.js';

/**
 * The claims a lease holds, as it holds them.
 *
 * `lease.claims` is the authority: it is what the catalog said when the lease
 * was taken, so a catalog edit since then cannot rewrite what is already
 * running. A lease with no `claims` was written before scopes existed; it is
 * read from the catalog only when it is on the acquiring slot, which is
 * exactly the arbitration it had then, and contributes nothing across slots.
 */
export function claimsHeldByLease(
  lease: RuntimeCapabilityLease,
  catalog: RuntimeCapabilityCatalogContext | undefined,
  sameSlot: boolean,
): RuntimeCapabilityLeaseClaim[] {
  if (lease.claims) return lease.claims;
  if (!sameSlot || !catalog) return [];
  const holder = catalog.capabilities.find((capability) => capability.id === lease.capabilityId);
  return holder ? claimsOfEntry(holder, lease.parameters) : [];
}

/**
 * Whether this conflict is one a caller may take a place in line behind.
 *
 * Two conditions, and both are about not changing what already worked:
 *
 * CROSS-SLOT only. A same-slot conflict is the behaviour every project had
 * before scopes existed, and the spec is explicit that a default `slot` claim
 * changes nothing — so it still returns `lease-conflict` immediately and the
 * device guard still runs for it. Queueing there also had nowhere to go: the
 * blocker is on the same slot, and the run has no second slot to wait on.
 *
 * NEVER behind yourself. A run holding capability X can need capability Y
 * that claims the same resource; queueing made it wait for a lease only it
 * could release, which is a deadlock with a durable record. A family sibling
 * is refused for the same reason — family cleanup releases the whole family
 * together, so a sibling cannot be relied on to free anything first.
 */
export function canQueueBehind(
  conflict: ClaimConflict,
  ownerRunId: string,
  ownerFamilyId: string | undefined,
): boolean {
  if (conflict.independentRecording) return true;
  if (!conflict.crossSlot) return false;
  if (conflict.holder.owner.runId === ownerRunId) return false;
  return !(ownerFamilyId !== undefined && conflict.holder.owner.familyId === ownerFamilyId);
}

function isSameSlotSharePolicyExempt(
  lease: RuntimeCapabilityLease,
  request: ClaimRequest,
  sameSlot: boolean,
  boundedShared: boolean,
): boolean {
  if (!sameSlot || lease.capabilityId !== request.capabilityId) return false;
  const bothUninvoked = lease.invocationId === undefined && request.invocationId === undefined;
  if (!boundedShared && bothUninvoked) return true;
  return lease.owner.runId === request.ownerRunId && lease.invocationId === request.invocationId;
}

function isIndependentRecording(lease: RuntimeCapabilityLease, invocationId?: string): boolean {
  return (
    invocationId !== undefined &&
    lease.purpose === 'recording' &&
    lease.invocationId !== invocationId
  );
}

interface SharedClaimOccupancy {
  capacity: number;
  holders: Map<string, ClaimConflict>;
}

function evaluateLeaseClaims(
  lease: RuntimeCapabilityLease,
  request: ClaimRequest,
  requested: ReadonlyMap<string, RuntimeCapabilityLeaseClaim>,
  catalog: RuntimeCapabilityCatalogContext | undefined,
  shared: Map<string, SharedClaimOccupancy>,
): ClaimConflict | null {
  const sameSlot = lease.slotId === request.slotId;
  for (const held of claimsHeldByLease(lease, catalog, sameSlot)) {
    const wanted = requested.get(held.id);
    if (!wanted) continue;
    const boundedShared =
      wanted.access === 'shared' &&
      held.access === 'shared' &&
      (wanted.capacity !== undefined || held.capacity !== undefined);
    if (isSameSlotSharePolicyExempt(lease, request, sameSlot, boundedShared)) continue;
    if (!holdsClaimAgainst(lease, sameSlot, request.ownerRunId, boundedShared)) continue;
    const scope = widerRuntimeCapabilityClaimScope(wanted.scope, held.scope);
    if (!claimReachesSlot(lease, scope, request.slotId, request.machine)) continue;
    const conflict: ClaimConflict = {
      holder: lease,
      claimId: held.id,
      scope,
      crossSlot: !sameSlot,
      independentRecording: isIndependentRecording(lease, request.invocationId),
    };
    if (wanted.access === 'exclusive' || held.access === 'exclusive') return conflict;
    let occupancy = shared.get(held.id);
    if (!occupancy) {
      occupancy = { capacity: wanted.capacity ?? Infinity, holders: new Map() };
      shared.set(held.id, occupancy);
    }
    occupancy.capacity = Math.min(occupancy.capacity, held.capacity ?? Infinity);
    occupancy.holders.set(lease.id, conflict);
  }
  return null;
}

function findSharedCapacityConflict(
  shared: ReadonlyMap<string, SharedClaimOccupancy>,
  request: ClaimRequest,
): ClaimConflict | null {
  for (const occupancy of shared.values()) {
    if (occupancy.holders.size < occupancy.capacity) continue;
    const holders = [...occupancy.holders.values()];
    const conflict =
      holders.find(
        (holder) => holder.crossSlot && holder.holder.owner.runId !== request.ownerRunId,
      ) ?? holders[0];
    if (conflict) {
      return {
        ...conflict,
        sharedCapacity: occupancy.capacity,
        independentRecording: isIndependentRecording(conflict.holder, request.invocationId),
      };
    }
  }
  return null;
}

/** Acquisition and queue reservations apply the same persisted claim limits. */
export function findHeldClaimConflict(
  snapshot: RuntimeCapabilityStoreSnapshot,
  request: ClaimRequest,
  catalog?: RuntimeCapabilityCatalogContext,
): ClaimConflict | null {
  const requested = new Map(request.claims.map((claim) => [claim.id, claim]));
  const shared = new Map<string, SharedClaimOccupancy>();
  for (const lease of snapshot.leases) {
    if (lease.id === request.excludeLeaseId) continue;
    const exclusive = evaluateLeaseClaims(lease, request, requested, catalog, shared);
    if (exclusive) return exclusive;
  }
  return findSharedCapacityConflict(shared, request);
}

/**
 * The first live lease whose claims collide with what this entry wants.
 *
 * The same provider on the same slot is deliberately skipped: that is share
 * policy, decided by the exclusive/shared checks above, and counting it here
 * would make every second reference of a shared provider a resource conflict.
 * The same provider on ANOTHER slot is not skipped — two slots each running
 * `recording` against one fleet-scoped helper is precisely the contention
 * this exists to catch.
 */
export function findClaimConflict(
  snapshot: RuntimeCapabilityStoreSnapshot,
  catalog: RuntimeCapabilityCatalogContext,
  entry: RuntimeCapabilityCatalogEntry,
  slotId: string,
  /** Whose acquire this is, so its own queue place cannot block it. */
  acquiringRunId: string,
  parameters: Record<string, unknown>,
  invocationId?: string,
): ClaimConflict | null {
  const claims = claimsOfEntry(entry, parameters);
  return (
    findHeldClaimConflict(
      snapshot,
      {
        slotId,
        machine: catalog.machine,
        capabilityId: entry.id,
        ownerRunId: acquiringRunId,
        claims,
        invocationId,
      },
      catalog,
    ) ?? sharedDeviceQueueAhead(snapshot, catalog, claims, slotId, acquiringRunId)
  );
}

/**
 * ADR-080 B2 FIFO: a free shared device still goes to the waiters already in
 * its queue. A head that is blocked on another claim holds the line, so a
 * fresh acquire queues behind it instead of taking the device first.
 */
function sharedDeviceQueueAhead(
  snapshot: RuntimeCapabilityStoreSnapshot,
  catalog: RuntimeCapabilityCatalogContext,
  claims: readonly RuntimeCapabilityLeaseClaim[],
  slotId: string,
  acquiringRunId: string,
): ClaimConflict | null {
  const physicalId = catalog.sharedDevice?.device.physicalId;
  if (!physicalId || !claims.some((claim) => claim.id === physicalId)) return null;
  const mine = snapshot.leases.filter((lease) => lease.owner.runId === acquiringRunId);
  // Granted by the drain, or already on the device: this run is the line.
  if (mine.some((lease) => holdsClaim(lease) && lease.claims?.some((c) => c.id === physicalId))) {
    return null;
  }
  const order = claimQueueOrder(snapshot.leases, physicalId);
  const own = order.findIndex((lease) => lease.owner.runId === acquiringRunId);
  const head = (own >= 0 ? order.slice(0, own) : order)[0];
  return head
    ? { holder: head, claimId: physicalId, scope: 'fleet', crossSlot: head.slotId !== slotId }
    : null;
}

/**
 * Whether anything still holds `claimId` in a way that reaches this waiter.
 *
 * Reads only persisted `claims`, never a catalog: the waiter can be on any
 * slot, and loading a foreign project's config here would put a file read
 * inside the release lock. Every lease taken since scoped claims landed
 * carries its claims, so the only blind spot is a lease that predates them
 * and is still live — and those arbitrate at slot scope, where the acquire
 * that completes the reservation re-checks them against the real catalog.
 */
export function claimStillHeld(
  snapshot: RuntimeCapabilityStoreSnapshot,
  waiter: RuntimeCapabilityLease,
  claimId: string,
): boolean {
  const wanted = waiter.claims?.find((claim) => claim.id === claimId);
  if (!wanted) return false;
  return (
    findHeldClaimConflict(snapshot, {
      slotId: waiter.slotId,
      machine: waiter.machine,
      capabilityId: waiter.capabilityId,
      ownerRunId: waiter.owner.runId,
      claims: [wanted],
      excludeLeaseId: waiter.id,
      invocationId: waiter.invocationId,
    }) !== null
  );
}
