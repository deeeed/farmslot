import {
  type ResourcePostureTransitionFailure,
  type RuntimeCapabilityAcquireParams,
  runtimeCapabilityClaimScope,
  type RuntimeCapabilityLease,
} from '@farmslot/protocol';

import { isHoldAndWaitRefusal } from './registry/acquire-hold-and-wait.js';
import { holdsClaim, isClaimReservation } from './registry/lease-predicates.js';
import type { RunResourcePostureDeps } from './posture.js';
import type { RuntimeCapabilityBatchAcquireResult } from './registry.js';

function holdsScoped(lease: RuntimeCapabilityLease, runId: string): boolean {
  return (
    lease.owner.runId === runId &&
    (holdsClaim(lease) || isClaimReservation(lease)) &&
    (lease.claims ?? []).some((claim) => runtimeCapabilityClaimScope(claim) !== 'slot')
  );
}

/**
 * ADR-080 D1 for a posture plan: acquire the whole plan, and if the registry
 * refuses because the run would wait while holding a scoped claim, let go of
 * what it holds on this slot and ask again. The second ask holds nothing, so it
 * either completes or takes one queue place for the whole plan; it never
 * leaves the run holding X while waiting on Y.
 */
export async function acquireWithoutHoldAndWait(
  deps: Pick<
    RunResourcePostureDeps,
    'acquireCapabilities' | 'capabilityStatus' | 'releaseForPosture'
  >,
  slotId: string,
  runId: string,
  requests: readonly RuntimeCapabilityAcquireParams[],
  effects: Set<string>,
  failures: ResourcePostureTransitionFailure[],
): Promise<RuntimeCapabilityBatchAcquireResult> {
  const first = await deps.acquireCapabilities(requests);
  if (first.ok || !isHoldAndWaitRefusal(first.conflict)) return first;
  const held = (await deps.capabilityStatus(slotId)).leases.filter((lease) =>
    holdsScoped(lease, runId),
  );
  if (held.length === 0) return first;
  const released = await deps.releaseForPosture(
    slotId,
    held.map((lease) => ({ leaseId: lease.id, keepWarm: false })),
  );
  for (const effect of released.effects) effects.add(effect);
  if (released.failures.length > 0) {
    failures.push(
      ...released.failures.map((failure) => ({
        capabilityId: failure.capabilityId,
        leaseId: failure.leaseId,
        reason: `letting go before queueing failed: ${failure.reason}`,
      })),
    );
    return first;
  }
  return deps.acquireCapabilities(requests);
}
