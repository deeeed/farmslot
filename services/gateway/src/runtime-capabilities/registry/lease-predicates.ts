import { createHash } from 'node:crypto';

import type {
  RuntimeCapabilityCatalogEntry,
  RuntimeCapabilityClaimScope,
  RuntimeCapabilityLease,
  RuntimeCapabilityScopedClaimWait,
} from '@farmslot/protocol';

import { stableJson } from '../parameters.js';
import type { RuntimeCapabilityStoreSnapshot } from '../store.js';

import type { ClaimConflict, RuntimeCapabilityActionResult } from './types.js';

/**
 * Prefix on the one lifecycle event a retained reservation records, so a repeat
 * of the same retention can recognise itself and stay silent.
 */
export const RETAINED_RESERVATION_DETAIL = 'reservation kept for its owner: ';

export const ACTIVE_STATES = new Set<RuntimeCapabilityLease['state']>([
  'queued',
  'acquiring',
  'acquired',
  'releasing',
]);

export function runtimeCapabilityProviderDigest(
  entry: Omit<RuntimeCapabilityCatalogEntry, 'provenance' | 'availability' | 'project' | 'id'>,
): string {
  return createHash('sha256').update(stableJson(entry)).digest('hex');
}

export function blocksAcquisition(lease: RuntimeCapabilityLease): boolean {
  return (
    ACTIVE_STATES.has(lease.state) || (lease.state === 'error' && Boolean(lease.cleanupFailure))
  );
}

/**
 * Record a provider cleanup that ran and failed. A failure to reach the slot's
 * node is also kept in `cleanupUnreachable`, so the node's reconnect retries it.
 */
export function recordCleanupFailure(
  lease: RuntimeCapabilityLease,
  result: RuntimeCapabilityActionResult,
  fallback: string,
): string {
  lease.cleanupFailure = result.detail ?? fallback;
  lease.cleanupUnreachable = result.unavailable ? lease.cleanupFailure : undefined;
  return lease.cleanupFailure;
}

export function holdsProvider(lease: RuntimeCapabilityLease): boolean {
  return ACTIVE_STATES.has(lease.state) && lease.state !== 'queued';
}

/**
 * Whether this lease's PROVIDER is running, which is not the same question as
 * whether the lease still holds it. A keep-warm lease is `released` with a
 * deadline and its provider is deliberately still up — the one state where a
 * device runs under no active lease. Anything asking "is this device in use"
 * has to see those, or a second slot adopts the device and the warm sweeper
 * later stops it under the run that adopted it.
 *
 * An ELAPSED deadline counts too, exactly as the warm-lease adoption path
 * treats it: the deadline is a schedule, not proof the sweeper has run.
 */
export function runsProvider(lease: RuntimeCapabilityLease): boolean {
  return (
    holdsProvider(lease) ||
    (lease.state === 'released' &&
      (lease.keepWarmUntil !== undefined || lease.providerCleanupDeferred !== undefined))
  );
}

/**
 * Whether this lease HOLDS its resource claims.
 *
 * Two states decide it, and both are load-bearing:
 *
 * A queued lease holds nothing. It has no provider and never ran an acquire
 * action, so counting it would make two waiters block each other and stall the
 * drain that exists to serve them.
 *
 * A KEEP-WARM lease still holds everything. It reads `released` with a deadline
 * and its provider is deliberately still up — the one state where a device runs
 * under no active lease. Arbitrating on `blocksAcquisition` alone made a warm
 * fleet claim invisible: a second slot was handed the device, and the warm
 * sweeper then stopped it under the run that had just been given it. The
 * sweeper drains the queue itself once the provider is really gone.
 */
export function holdsClaim(lease: RuntimeCapabilityLease): boolean {
  return runsProvider(lease) || (lease.state === 'error' && Boolean(lease.cleanupFailure));
}

/**
 * Whether this lease is a RESERVATION: the drain gave it a claim, but no
 * provider has booted for it yet.
 *
 * The state that makes the queue survive a restart. A reservation is durable —
 * it is `acquiring` with its wait record still attached — so a Gateway that
 * comes back up can tell it apart from a lease that was mid-boot, keep the
 * claim held for its owner, and ask the run engine to complete it. Nothing
 * in-memory is needed to find it again.
 */
export function isClaimReservation(lease: RuntimeCapabilityLease): boolean {
  return lease.state === 'acquiring' && lease.wait?.kind === 'scoped-claim';
}

/** The wait record of a queued lease, or undefined when it is not a claim waiter. */
export function scopedWaitOf(
  lease: RuntimeCapabilityLease,
): RuntimeCapabilityScopedClaimWait | undefined {
  return lease.state === 'queued' && lease.wait?.kind === 'scoped-claim' ? lease.wait : undefined;
}

/**
 * Whether this lease holds its claims AGAINST an acquire on `sameSlot` by
 * `acquiringRunId`.
 *
 * Cross-slot, keep-warm counts, for the reason above: the provider is still up
 * and a second slot handed the device would have it stopped underneath it.
 *
 * Same-slot it does not, because `blocksAcquisition` is the rule that was in
 * force before scopes existed and the spec is explicit that a default `slot`
 * claim changes nothing. The pre-PR baseline is the whole answer to what
 * same-slot should do. Being concrete about who that relaxation affects, since
 * the earlier note here was wrong: `findClaimConflict` returns immediately when
 * an entry declares no `cost.resources`, so a project with no claims never
 * reaches this at all. The set that changes is projects that DO declare a
 * shared claim, where two providers on one slot can now hold the same exclusive
 * claim at once while one of them is warm. For a device claim that is already
 * covered elsewhere — `assertTargetAvailable` refuses a second boot and counts
 * warm leases — but a non-device claim like `capture-helper` (`kind: 'process'`)
 * has no such guard, and same-slot warm contention on one is a real gap the
 * baseline leaves open.
 *
 * Two states this PR invented are excluded from the same-slot rule, because
 * `blocksAcquisition` counts `queued` and neither of them is a holder:
 *
 * A scoped-claim QUEUE PLACE holds nothing at all. Counting it made a run's own
 * queued lease for capability X block its acquire of capability Y sharing the
 * claim — a same-slot conflict, so `canQueueBehind` refuses it, preparation
 * reports a hard failure instead of a wait, and the rerun dies for good with X's
 * place still in the queue. That fires on a re-drive pass whenever Y is walked
 * before X.
 *
 * A RESERVATION owned by the acquiring run is likewise not a blocker: it is the
 * claim being handed to this very run, and letting it block would deadlock the
 * completion against itself. Another run's reservation on the slot does still
 * hold the claim, and still blocks.
 */
export function holdsClaimAgainst(
  lease: RuntimeCapabilityLease,
  sameSlot: boolean,
  acquiringRunId: string,
  boundedShared = false,
): boolean {
  if (!sameSlot || boundedShared) return holdsClaim(lease);
  if (scopedWaitOf(lease) !== undefined) return false;
  if (isClaimReservation(lease) && lease.owner.runId === acquiringRunId) return false;
  return blocksAcquisition(lease) || lease.providerCleanupDeferred !== undefined;
}

/**
 * Whether a holder's claim reaches the acquiring slot.
 *
 * `slot` never reaches past its own slot, which is exactly how every claim
 * behaved before scopes existed. `machine` needs both sides to know their
 * machine — an unknown machine is not a match, so a Gateway with no fleet
 * arbitrates machine claims as slot claims rather than as fleet claims.
 */
export function claimReachesSlot(
  holder: RuntimeCapabilityLease,
  scope: RuntimeCapabilityClaimScope,
  acquiringSlotId: string,
  acquiringMachine: string | undefined,
): boolean {
  if (holder.slotId === acquiringSlotId) return true;
  if (scope === 'fleet') return true;
  if (scope === 'machine') {
    return (
      holder.machine !== undefined &&
      acquiringMachine !== undefined &&
      holder.machine === acquiringMachine
    );
  }
  return false;
}

/**
 * Queue order for one claim: enqueue time, then lease id as the tiebreak.
 *
 * Derived on every read and never stored. A restart therefore preserves the
 * order for free, and nothing ever has to renumber a queue.
 */
export function claimQueueOrder(
  leases: readonly RuntimeCapabilityLease[],
  claimId: string,
): RuntimeCapabilityLease[] {
  return leases
    .filter((lease) => scopedWaitOf(lease)?.claimId === claimId)
    .sort(
      (left, right) =>
        scopedWaitOf(left)!.enqueuedAt.localeCompare(scopedWaitOf(right)!.enqueuedAt) ||
        left.id.localeCompare(right.id),
    );
}

export function claimConflictReason(conflict: ClaimConflict): string {
  if (conflict.sharedCapacity !== undefined)
    return `Resource '${conflict.claimId}' has reached shared capacity ${conflict.sharedCapacity} at ${conflict.scope} scope`;
  return conflict.crossSlot
    ? `Resource '${conflict.claimId}' is claimed at ${conflict.scope} scope by capability ` +
        `'${conflict.holder.capabilityId}' on slot '${conflict.holder.slotId}' for ` +
        `${conflict.holder.owner.runId}`
    : `Resource '${conflict.claimId}' is already claimed by capability ` +
        `'${conflict.holder.capabilityId}' for ${conflict.holder.owner.runId}`;
}

export function updateReferenceCounts(
  snapshot: RuntimeCapabilityStoreSnapshot,
  slotId: string,
  capabilityId: string,
): void {
  const active = snapshot.leases.filter(
    (lease) =>
      lease.slotId === slotId && lease.capabilityId === capabilityId && lease.state === 'acquired',
  );
  for (const lease of active) lease.referenceCount = active.length;
}

export function releaseOrder(
  snapshot: RuntimeCapabilityStoreSnapshot,
  roots: RuntimeCapabilityLease[],
): RuntimeCapabilityLease[] {
  const byId = new Map(snapshot.leases.map((lease) => [lease.id, lease]));
  const reachable = new Map<string, RuntimeCapabilityLease>();
  const collect = (lease: RuntimeCapabilityLease): void => {
    if (reachable.has(lease.id)) return;
    reachable.set(lease.id, lease);
    for (const dependencyId of lease.dependencyLeaseIds) {
      const dependency = byId.get(dependencyId);
      if (dependency) collect(dependency);
    }
  };
  const sortedRoots = [...roots].sort((a, b) => a.capabilityId.localeCompare(b.capabilityId));
  for (const root of sortedRoots) collect(root);

  const incomingParents = new Map([...reachable.keys()].map((id) => [id, 0]));
  for (const lease of reachable.values()) {
    for (const dependencyId of lease.dependencyLeaseIds) {
      if (reachable.has(dependencyId)) {
        incomingParents.set(dependencyId, (incomingParents.get(dependencyId) ?? 0) + 1);
      }
    }
  }
  const compareLease = (left: RuntimeCapabilityLease, right: RuntimeCapabilityLease) =>
    left.capabilityId.localeCompare(right.capabilityId) || left.id.localeCompare(right.id);
  const ready = [...reachable.values()]
    .filter((lease) => incomingParents.get(lease.id) === 0)
    .sort(compareLease);
  const ordered: RuntimeCapabilityLease[] = [];
  while (ready.length > 0) {
    const lease = ready.shift()!;
    ordered.push(lease);
    for (const dependencyId of lease.dependencyLeaseIds) {
      if (!reachable.has(dependencyId)) continue;
      const remaining = (incomingParents.get(dependencyId) ?? 0) - 1;
      incomingParents.set(dependencyId, remaining);
      if (remaining === 0) {
        ready.push(reachable.get(dependencyId)!);
        ready.sort(compareLease);
      }
    }
  }
  return ordered;
}
