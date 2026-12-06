import type {
  MachineParkResourceReleaseEffect,
  RuntimeCapabilityCatalogEntry,
  RuntimeCapabilityStatusResult,
} from '@farmslot/protocol';

import type { EffectiveAffectedResource } from './types.js';

export function capabilityLeaseBlocksStop(
  lease: RuntimeCapabilityStatusResult['leases'][number],
): boolean {
  return (
    lease.state === 'queued' ||
    lease.state === 'acquiring' ||
    lease.state === 'acquired' ||
    lease.state === 'releasing' ||
    (lease.state === 'error' && Boolean(lease.cleanupFailure)) ||
    (lease.state === 'released' && Boolean(lease.keepWarmUntil || lease.providerCleanupDeferred))
  );
}

/**
 * The claims one provider makes on slot resources. A catalog that declares
 * `affectedResources` is taken at its word, including an empty array. A catalog
 * that omits the field derives exactly what `capabilityProvidersForResource`
 * derived before this metadata existed: every resource named by a resource-kind
 * action ref, owned by the capability and stopped on release.
 */
export function effectiveAffectedResources(
  entry: RuntimeCapabilityCatalogEntry,
): EffectiveAffectedResource[] {
  if (entry.affectedResources) {
    return entry.affectedResources.map((claim) => ({
      resourceId: claim.resourceId,
      ownership: claim.ownership,
      releaseEffect: claim.releaseEffect,
      declared: true,
    }));
  }
  const derived = new Map<string, EffectiveAffectedResource>();
  for (const action of Object.values(entry.actions)) {
    if (action.kind !== 'resource') continue;
    derived.set(action.resourceId, {
      resourceId: action.resourceId,
      ownership: 'capability',
      releaseEffect: 'stop',
      declared: false,
    });
  }
  return [...derived.values()];
}

/** Providers claiming `resourceId`, keyed by capability id. */
export function capabilityClaimsForResource(
  status: RuntimeCapabilityStatusResult,
  resourceId: string,
): Map<string, EffectiveAffectedResource> {
  const claims = new Map<string, EffectiveAffectedResource>();
  for (const entry of status.catalog) {
    const claim = effectiveAffectedResources(entry).find(
      (candidate) => candidate.resourceId === resourceId,
    );
    if (claim) claims.set(entry.id, claim);
  }
  return claims;
}

/**
 * What parking does to a resource. Every claimant must already agree — a
 * catalog whose providers disagree is refused with `CAPABILITY_CLAIM_CONFLICT`
 * before this runs — so this reports the one agreed effect rather than picking
 * a winner. An unclaimed resource is stopped, which is what parking always did.
 */
export function resourceReleaseEffect(
  claims: Map<string, EffectiveAffectedResource>,
): MachineParkResourceReleaseEffect {
  const [first] = claims.values();
  return first?.releaseEffect ?? 'stop';
}

export function capabilityProvidersForResource(
  status: RuntimeCapabilityStatusResult,
  resourceId: string,
): Set<string> {
  return new Set(capabilityClaimsForResource(status, resourceId).keys());
}
