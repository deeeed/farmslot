import {
  type RuntimeCapabilityAcquireConflict,
  type RuntimeCapabilityAcquireParams,
  runtimeCapabilityClaimScope,
  type RuntimeCapabilityLease,
} from '@farmslot/protocol';

import type { RuntimeCapabilityStoreSnapshot } from '../store.js';

import { drainFreedClaims, releaseWaitingLease } from './claim-drain.js';
import { canQueueBehind, findClaimConflict } from './claims.js';
import type { RegistryContext } from './core.js';
import { InvalidRecordingClaimError } from './lease-factory.js';
import { holdsClaim, isClaimReservation, scopedWaitOf } from './lease-predicates.js';
import type { RuntimeCapabilityCatalogContext } from './types.js';

/**
 * ADR-080 D1: no borrower waits while holding a scoped claim.
 *
 * Before any provider in a plan boots, the registry decides whether the plan
 * would take a queue place. If it would, the owner must hold nothing scoped:
 * a reservation (claim, no provider) is given back first; a running provider
 * refuses the whole plan with `hold-and-wait-refused` so the caller lets go
 * before queueing. Either way the plan never ends up holding X while waiting
 * on Y, which is what let two runs deadlock with booted providers.
 */
export const HOLD_AND_WAIT_REFUSED = 'hold-and-wait-refused';

export function isHoldAndWaitRefusal(conflict: RuntimeCapabilityAcquireConflict): boolean {
  return conflict.kind === 'unavailable' && conflict.reason.startsWith(HOLD_AND_WAIT_REFUSED);
}

function scoped(lease: RuntimeCapabilityLease): boolean {
  return (lease.claims ?? []).some((claim) => runtimeCapabilityClaimScope(claim) !== 'slot');
}

/** Scoped claims this owner holds anywhere: running providers and bare reservations. */
export function heldScopedLeases(
  snapshot: RuntimeCapabilityStoreSnapshot,
  ownerRunId: string,
): RuntimeCapabilityLease[] {
  return snapshot.leases.filter(
    (lease) =>
      lease.owner.runId === ownerRunId &&
      (holdsClaim(lease) || isClaimReservation(lease)) &&
      scoped(lease),
  );
}

/** The first request that would take (or already has) a queue place. Pure. */
export function firstWaitingRequest(
  ctx: RegistryContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  catalog: RuntimeCapabilityCatalogContext,
  requests: readonly RuntimeCapabilityAcquireParams[],
): RuntimeCapabilityAcquireParams | undefined {
  for (const request of requests) {
    if (request.queueOnConflict !== true) continue;
    const entry = catalog.capabilities.find((candidate) => candidate.id === request.capabilityId);
    if (!entry) continue;
    const alreadyQueued = snapshot.leases.some(
      (lease) =>
        lease.slotId === request.slotId &&
        lease.capabilityId === entry.id &&
        lease.owner.runId === request.ownerRunId &&
        scopedWaitOf(lease) !== undefined,
    );
    if (alreadyQueued) return request;
    let conflict: ReturnType<typeof findClaimConflict>;
    try {
      conflict = findClaimConflict(
        snapshot,
        catalog,
        entry,
        request.slotId,
        request.ownerRunId,
        request.parameters ?? {},
        request.invocationId,
      );
    } catch (error) {
      // The acquire itself refuses an invalid recording claim with its own
      // typed reason; the pre-check only decides queueing.
      if (error instanceof InvalidRecordingClaimError) continue;
      throw error;
    }
    const familyId = request.ownerFamilyId ?? ctx.options.familyForRun?.(request.ownerRunId);
    if (conflict && canQueueBehind(conflict, request.ownerRunId, familyId)) return request;
  }
  return undefined;
}

export type HoldAndWaitDecision =
  | { kind: 'proceed' }
  | { kind: 'refuse'; conflict: RuntimeCapabilityAcquireConflict; capabilityId: string }
  | { kind: 'queue-only'; request: RuntimeCapabilityAcquireParams };

/**
 * Decide, under the registry mutex, how a plan that would wait may proceed.
 * Mutates the snapshot only to give back bare reservations.
 */
export function decideHoldAndWait(
  ctx: RegistryContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  catalog: RuntimeCapabilityCatalogContext,
  requests: readonly RuntimeCapabilityAcquireParams[],
): HoldAndWaitDecision {
  const waiting = firstWaitingRequest(ctx, snapshot, catalog, requests);
  if (!waiting) return { kind: 'proceed' };
  const held = heldScopedLeases(snapshot, waiting.ownerRunId).filter(
    (lease) => !(lease.slotId === waiting.slotId && lease.capabilityId === waiting.capabilityId),
  );
  const providers = held.filter((lease) => !isClaimReservation(lease));
  if (providers.length > 0) {
    return {
      kind: 'refuse',
      capabilityId: waiting.capabilityId,
      conflict: {
        kind: 'unavailable',
        capabilityId: waiting.capabilityId,
        reason:
          `${HOLD_AND_WAIT_REFUSED}: run '${waiting.ownerRunId}' holds ` +
          `${providers.map((lease) => lease.capabilityId).join(', ')}; ` +
          `release it before queueing for '${waiting.capabilityId}'`,
      },
    };
  }
  const freed = held
    .map((lease) =>
      releaseWaitingLease(
        ctx,
        snapshot,
        lease,
        `run '${lease.owner.runId}' let go of its reservation before queueing for '${waiting.capabilityId}' (no hold-and-wait)`,
        'released',
        'defer',
      ),
    )
    .filter((lease): lease is RuntimeCapabilityLease => lease !== undefined);
  drainFreedClaims(ctx, snapshot, freed, undefined, { skipOwnerRunId: waiting.ownerRunId });
  return { kind: 'queue-only', request: waiting };
}
