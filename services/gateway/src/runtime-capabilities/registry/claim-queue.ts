import type {
  RuntimeCapabilityAcquireParams,
  RuntimeCapabilityAcquireResult,
  RuntimeCapabilityCatalogEntry,
  RuntimeCapabilityLease,
  RuntimeCapabilityScopedClaimWait,
  RuntimeCapabilityScopedWaitConflict,
} from '@farmslot/protocol';

import { sameCapabilityParameters } from '../parameters.js';
import { sharedTargetRefusal } from '../shared-devices/registry-hooks.js';
import type { RuntimeCapabilityStoreSnapshot } from '../store.js';

import { heldScopedLeases } from './acquire-hold-and-wait.js';
import { drainClaimIds, drainFreedClaims, releaseWaitingLease } from './claim-drain.js';
import { canQueueBehind, findClaimConflict } from './claims.js';
import type { RegistryContext } from './core.js';
import { createLease, InvalidRecordingClaimError } from './lease-factory.js';
import {
  claimConflictReason,
  claimQueueOrder,
  holdsClaim,
  isClaimReservation,
  RETAINED_RESERVATION_DETAIL,
  scopedWaitOf,
} from './lease-predicates.js';
import {
  type ClaimConflict,
  type RuntimeCapabilityCatalogContext,
  STALE_RESERVATION_MS,
} from './types.js';

/**
 * Take a place in line behind a scoped claim, and say where that place is.
 *
 * An owner that is already queued for this claim keeps its ORIGINAL
 * `enqueuedAt`: preparation retries, and a retry that re-enqueued would send
 * the run to the back of the queue every time it asked how it was doing.
 */
export function enqueueClaimWaiter(
  ctx: RegistryContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  catalog: RuntimeCapabilityCatalogContext,
  entry: RuntimeCapabilityCatalogEntry,
  params: RuntimeCapabilityAcquireParams,
  parameters: Record<string, unknown>,
  conflict: ClaimConflict,
): RuntimeCapabilityAcquireResult {
  const now = ctx.timestamp();
  // Keyed on slot+capability+OWNER, deliberately not on the claim id. A
  // provider can declare several exclusive claims, and keying on the claim
  // let one run collect a second queued lease when a retry blocked on a
  // different claim of the same provider — the first was then orphaned with
  // its claim already free, and since a queued lease blocks acquisition it
  // shut every other run out of that capability for good.
  const existing = snapshot.leases.find(
    (lease) =>
      lease.slotId === params.slotId &&
      lease.capabilityId === entry.id &&
      lease.owner.runId === params.ownerRunId &&
      lease.invocationId === params.invocationId &&
      scopedWaitOf(lease) !== undefined,
  );
  const reason = claimConflictReason(conflict);
  const wait: RuntimeCapabilityScopedClaimWait = {
    kind: 'scoped-claim',
    claimId: conflict.claimId,
    scope: conflict.scope,
    blockingOwner: structuredClone(conflict.holder.owner),
    blockingLeaseId: conflict.holder.id,
    // The queue place survives a re-point onto another claim: the run has
    // been waiting since it first asked, and sending it to the back for
    // asking again is what FIFO exists to prevent.
    enqueuedAt: existing ? (scopedWaitOf(existing)?.enqueuedAt ?? now) : now,
  };
  let lease = existing;
  if (lease) {
    // Only who is blocking is refreshed; the queue place is not.
    lease.wait = wait;
    lease.updatedAt = now;
  } else {
    lease = createLease(ctx.leaseId(), catalog, entry, params, parameters, [], now, 'queued');
    lease.wait = wait;
    snapshot.leases.push(lease);
    ctx.recordEvent(snapshot, {
      kind: 'queued',
      slotId: params.slotId,
      capabilityId: entry.id,
      leaseId: lease.id,
      owner: lease.owner,
      detail: reason,
    });
  }
  const position =
    claimQueueOrder(snapshot.leases, conflict.claimId).findIndex(
      (candidate) => candidate.id === lease!.id,
    ) + 1;
  return {
    ok: false,
    conflict: {
      kind: 'scoped-wait',
      capabilityId: entry.id,
      claimId: conflict.claimId,
      scope: conflict.scope,
      owner: structuredClone(conflict.holder.owner),
      leaseId: conflict.holder.id,
      queuedLeaseId: lease.id,
      position,
      reason,
    },
  };
}

/**
 * Take a place in line for an acquire that has not run yet, and say whether
 * one was needed.
 *
 * For the caller that has to give something up before it can acquire: a
 * re-target releases the device it holds, and only then discovers the device
 * it was asked for is claimed by another slot. Asking here first means it
 * refuses before releasing and waits with what it has.
 *
 * Records nothing but the queue place. No provider action, no release, no
 * proof plan — the acquire that follows the grant records all of that through
 * the ordinary path. Returns null whenever the acquire would NOT queue, so an
 * uncontended re-target behaves exactly as it did.
 */
export async function enqueueScopedClaimWaiter(
  ctx: RegistryContext,
  params: RuntimeCapabilityAcquireParams,
): Promise<RuntimeCapabilityScopedWaitConflict | null> {
  return ctx.mutate(async () => {
    const snapshot = ctx.options.store.copyForWrite();
    const catalog = await ctx.options.catalogForSlot(params.slotId);
    const entry = catalog.capabilities.find((capability) => capability.id === params.capabilityId);
    // Every refusal that is not a queue is left to the acquire itself, which
    // is the one place that reports them. Saying nothing here means "no queue
    // place was needed", never "this acquire will succeed".
    if (!entry || entry.availability.state !== 'available') return null;
    const familyId = params.ownerFamilyId ?? ctx.options.familyForRun?.(params.ownerRunId);
    if (ctx.fenceVerdict(params.ownerRunId, familyId)) return null;
    // A run that already holds this capability on this slot holds its claims
    // too, so there is nothing to queue behind — and a second lease for the
    // same slot, capability and owner would collide with the idempotent reuse
    // the completing acquire depends on. This is the same exclusion
    // `acquireInternal` applies before its own queue decision.
    const alreadyHolding = snapshot.leases.some(
      (lease) =>
        lease.slotId === params.slotId &&
        lease.capabilityId === entry.id &&
        lease.owner.runId === params.ownerRunId &&
        lease.invocationId === params.invocationId &&
        holdsClaim(lease),
    );
    if (alreadyHolding) return null;
    // ADR-080 D1: a run holding another scoped claim never takes a queue place
    // here. The ordinary path then lets go before it queues, so a re-target
    // never waits on the new device while keeping the old one.
    if (
      heldScopedLeases(snapshot, params.ownerRunId).some(
        (lease) => !(lease.slotId === params.slotId && lease.capabilityId === entry.id),
      )
    )
      return null;

    const parameters = structuredClone(
      params.parameters ?? params.proofRequirement.parameters ?? {},
    );
    const priorBoundWaiter = entry.cost.resources.some(
      (claim) => claim.binding === 'recording-target',
    )
      ? snapshot.leases.find(
          (lease) =>
            lease.slotId === params.slotId &&
            lease.capabilityId === entry.id &&
            lease.owner.runId === params.ownerRunId &&
            lease.invocationId === params.invocationId &&
            scopedWaitOf(lease),
        )
      : undefined;
    if (priorBoundWaiter && !sameCapabilityParameters(priorBoundWaiter.parameters, parameters))
      return null;

    // Acquire refuses a foreign target; it must not leave a queue place behind.
    if (sharedTargetRefusal(catalog.sharedDevice, entry, parameters)) return null;
    let conflict: ClaimConflict | null;
    try {
      conflict = findClaimConflict(
        snapshot,
        catalog,
        entry,
        params.slotId,
        params.ownerRunId,
        parameters,
        params.invocationId,
      );
    } catch (error) {
      if (!(error instanceof InvalidRecordingClaimError)) throw error;
      // Preflight cannot report invalid requests; acquire returns the typed refusal.
      // It must not create a queue place for an invalid identity.
      return null;
    }
    if (!conflict || !canQueueBehind(conflict, params.ownerRunId, familyId)) return null;
    const ownedParams: RuntimeCapabilityAcquireParams = {
      ...params,
      ...(familyId ? { ownerFamilyId: familyId } : {}),
    };
    const result = enqueueClaimWaiter(
      ctx,
      snapshot,
      catalog,
      entry,
      ownedParams,
      parameters,
      conflict,
    );
    await ctx.persist(snapshot);
    return result.ok || result.conflict.kind !== 'scoped-wait' ? null : result.conflict;
  });
}

/**
 * Settle a reservation whose completion did not happen.
 *
 * The drain reserves a claim and hands it to the run engine to finish. If that
 * completion is refused or throws, the claim is held by a lease with no
 * provider and no one left to complete it — every other slot queued behind a
 * device nothing is using. This is the only way back out.
 *
 * `retain` KEEPS the reservation for a refusal that is about the host rather
 * than the run: host pressure clears on its own and the owner keeps the claim
 * it was given, re-driven by its own next preparation. The reservation is what
 * makes that safe — see the branch itself for why giving the claim back here
 * would kill the queue outright — and the stale-reservation window still
 * bounds it, because retaining does not restart that clock.
 *
 * Anything else rolls the lease back: released, claim freed, queue drained, so
 * the next waiter is served instead of stranded. Returns what it did, so the
 * caller can report it rather than guess.
 */
export async function settleReservation(
  ctx: RegistryContext,
  leaseId: string,
  outcome: { retain: boolean; detail: string },
): Promise<'retained' | 'released' | 'not-reserved'> {
  return ctx.mutate(async () => {
    const snapshot = ctx.options.store.copyForWrite();
    const lease = snapshot.leases.find((candidate) => candidate.id === leaseId);
    // Completed, released, or already settled. Not an error: the ordinary
    // outcome is that the completion took the lease over.
    if (!lease || !isClaimReservation(lease)) return 'not-reserved';
    if (outcome.retain) {
      // Left exactly as it is: still `acquiring`, still holding the claim,
      // still the head of its own queue.
      //
      // The alternative — flipping it back to `queued` — frees the claim, and
      // nothing would ever pick it up again: a grant is only ever produced by
      // the drain, every drain is reached from a release, and no release can
      // happen for a claim nobody holds. The stale sweep would not see it
      // either, because that matches reservations. The head waiter would lose
      // its only completer and every waiter behind it with it, durably and
      // across restarts. Draining immediately instead would just re-reserve
      // this same lease, since it is still the head, and spin.
      //
      // Holding it costs nothing real here: host pressure is why the
      // completion was refused, and it would refuse the next waiter for the
      // same reason. `updatedAt` is deliberately NOT touched, so the
      // stale-reservation window keeps running from the grant and a pressure
      // spell that never clears still ends with the claim reclaimed and
      // handed on rather than held forever.
      // Once, not once per refusal. The poll re-drives every few seconds for
      // as long as the pressure lasts, and a lifecycle event per attempt would
      // bury the real history of the lease under hundreds of copies of a
      // NON-transition: retaining changes nothing about the lease.
      const latest = [...snapshot.events].reverse().find((event) => event.leaseId === lease.id);
      if (!latest?.detail?.startsWith(RETAINED_RESERVATION_DETAIL)) {
        ctx.recordEvent(snapshot, {
          kind: 'acquiring',
          slotId: lease.slotId,
          capabilityId: lease.capabilityId,
          leaseId: lease.id,
          owner: lease.owner,
          detail: `${RETAINED_RESERVATION_DETAIL}${outcome.detail}`,
        });
      }
      await ctx.persist(snapshot);
      return 'retained';
    }
    releaseWaitingLease(ctx, snapshot, lease, outcome.detail, 'recovery-rejected');
    await ctx.persist(snapshot);
    return 'released';
  });
}

/**
 * Give up every place in line this run holds on a slot.
 *
 * For a caller that stops waiting: the operator cancelled the rerun, the run
 * finished under it, or the wait passed its bound. A queue place left behind
 * is not inert — `blocksAcquisition` counts a `queued` lease, so nothing else
 * on that slot can take the capability until the run ends, and worse, the next
 * release DRAINS to it: the abandoned place is reserved, granted, and
 * completed, booting a fleet-exclusive device for a rerun nobody is waiting on
 * any more.
 *
 * Scoped to owner and slot rather than to one capability. A proof plan can
 * queue on any of its requirements, and the caller that is giving up does not
 * know which one it stopped on; releasing by owner cannot miss it. A
 * reservation already granted to this run is released too — it holds the claim
 * outright, so leaving it is the same strand with a shorter fuse.
 */
export async function abandonClaimWaits(
  ctx: RegistryContext,
  slotId: string,
  ownerRunId: string,
): Promise<RuntimeCapabilityLease[]> {
  return ctx.mutate(async () => {
    const snapshot = ctx.options.store.copyForWrite();
    const waiting = snapshot.leases.filter(
      (lease) =>
        lease.slotId === slotId &&
        lease.owner.runId === ownerRunId &&
        (scopedWaitOf(lease) !== undefined || isClaimReservation(lease)),
    );
    if (waiting.length === 0) return [];
    // Every one of this owner's waits goes FIRST, then one drain at the end.
    // Draining per lease promoted the owner's own remaining place: releasing
    // the first of two claims freed it, the drain found this same run at the
    // head of that claim's queue, announced a grant, and the completion booted
    // the provider for the rerun that had just given up.
    const cancelled = waiting.flatMap((lease) =>
      lease.wait?.kind === 'scoped-claim' && !isClaimReservation(lease) ? [lease.wait.claimId] : [],
    );
    const freed: RuntimeCapabilityLease[] = [];
    for (const lease of waiting) {
      const claimLabel =
        lease.wait?.kind === 'scoped-claim' ? lease.wait.claimId : lease.capabilityId;
      const released = releaseWaitingLease(
        ctx,
        snapshot,
        lease,
        `run '${ownerRunId}' stopped waiting for '${claimLabel}'; its place in line was given up`,
        'released',
        'defer',
      );
      if (released) freed.push(released);
    }
    // And never back to this owner. Its waits on OTHER slots are outside this
    // call and would otherwise be promoted by the very release that says it
    // has stopped waiting.
    drainFreedClaims(ctx, snapshot, freed, undefined, { skipOwnerRunId: ownerRunId });
    // ADR-080 drain trigger: a cancelled queue place frees nothing, yet it can
    // unblock the waiters behind it. Re-checking a held claim grants nothing.
    drainClaimIds(ctx, snapshot, cancelled, { skipOwnerRunId: ownerRunId });
    await ctx.persist(snapshot);
    return waiting.map((lease) => structuredClone(lease));
  });
}

/**
 * Reclaim reservations nobody is completing any more.
 *
 * The backstop for the one failure `settleReservation` cannot catch: the
 * Gateway went down between the grant and the completion's own error
 * handling, or the completer died. A reservation is `acquiring` WITH its wait
 * record, and the completing acquire clears that record the moment it takes
 * the lease over — so age here measures only the time a claim has been held
 * with nothing running and nothing started. A provider boot never appears in
 * this window.
 *
 * The bound is deliberately generous: the completion waits on the registry's
 * own mutation lock, which another slot's provider boot can hold for minutes.
 * Ten minutes is far past that and far short of a shift, so a stranded fleet
 * device frees itself long before anyone files a ticket about it.
 */
export async function reclaimStaleReservations(
  ctx: RegistryContext,
  maxAgeMs: number = STALE_RESERVATION_MS,
): Promise<RuntimeCapabilityLease[]> {
  return ctx.mutate(async () => {
    const snapshot = ctx.options.store.copyForWrite();
    const cutoff = ctx.now().getTime() - maxAgeMs;
    const stale = snapshot.leases.filter(
      (lease) => isClaimReservation(lease) && Date.parse(lease.updatedAt) <= cutoff,
    );
    if (stale.length === 0) return [];
    for (const lease of stale) {
      releaseWaitingLease(
        ctx,
        snapshot,
        lease,
        `reserved claim '${lease.wait!.claimId}' was never completed within ` +
          `${Math.round(maxAgeMs / 60_000)}m; releasing it to the next waiter`,
        'recovery-rejected',
      );
    }
    await ctx.persist(snapshot);
    return stale.map((lease) => structuredClone(lease));
  });
}
