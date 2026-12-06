import type {
  RuntimeCapabilityAcquireParams,
  RuntimeCapabilityAcquireResult,
  RuntimeCapabilityCatalogEntry,
  RuntimeCapabilityLease,
} from '@farmslot/protocol';

import { sameCapabilityParameters, stableJson } from '../parameters.js';
import type { RuntimeCapabilityStoreSnapshot } from '../store.js';

import type { RegistryContext } from './core.js';
import { parametersForDependency } from './lease-factory.js';
import { blocksAcquisition, holdsProvider, recordCleanupFailure } from './lease-predicates.js';
import type { RuntimeCapabilityCatalogContext } from './types.js';

export type AcquireInternalFn = (
  ctx: RegistryContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  catalog: RuntimeCapabilityCatalogContext,
  params: RuntimeCapabilityAcquireParams,
  recordPlan: boolean,
) => Promise<RuntimeCapabilityAcquireResult>;

async function revalidateHealthyDependencies(
  ctx: RegistryContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  catalog: RuntimeCapabilityCatalogContext,
  entry: RuntimeCapabilityCatalogEntry,
  ownedParams: RuntimeCapabilityAcquireParams,
  sameOwner: RuntimeCapabilityLease,
  deferredRefusal: RuntimeCapabilityAcquireResult | undefined,
  acquireDependency: AcquireInternalFn,
): Promise<
  | { ok: true; dependencies: RuntimeCapabilityLease[] }
  | { ok: false; result: RuntimeCapabilityAcquireResult }
> {
  // A healthy parent proves nothing about what it runs on. Walk the
  // dependencies under the same revalidation so a dead one is cleaned up
  // and reacquired instead of silently passing preparation.
  const revalidatedDependencies: RuntimeCapabilityLease[] = [];
  for (const dependencyId of entry.dependencies ?? []) {
    if (
      deferredRefusal &&
      !sameOwner.dependencyLeaseIds.some((id) => {
        const lease = snapshot.leases.find((candidate) => candidate.id === id);
        return lease?.capabilityId === dependencyId && lease.state === 'acquired';
      })
    )
      return { ok: false, result: deferredRefusal };
    const revalidateDependencyParameters = parametersForDependency(
      snapshot,
      ownedParams,
      dependencyId,
    );
    const dependency = await acquireDependency(
      ctx,
      snapshot,
      catalog,
      {
        ...ownedParams,
        capabilityId: dependencyId,
        invocationId: undefined,
        proofRequirement: {
          capabilityId: dependencyId,
          reason: `Required by ${entry.id}: ${ownedParams.proofRequirement.reason}`,
          mode: ownedParams.proofRequirement.mode,
          ...(Object.keys(revalidateDependencyParameters).length > 0
            ? { parameters: revalidateDependencyParameters }
            : {}),
        },
        parameters: revalidateDependencyParameters,
        queueOnPressure: false,
        // A dependency never queues on its own. A parent that cannot
        // finish rolls its dependencies back, and a queued lease left
        // behind by that rollback would hold a place in line for an
        // acquire nobody is waiting on.
        queueOnConflict: false,
        revalidateHealth: true,
      },
      false,
    );
    if (!dependency.ok) return { ok: false, result: dependency };
    revalidatedDependencies.push(dependency.lease, ...dependency.dependencyLeases);
  }
  // Revalidation can replace a dependency lease (the dead one was
  // released and a fresh one acquired). Relink the parent, dropping ids
  // that no longer hold a provider: otherwise a parent-scoped release
  // walks a stale id and the replacement leaks.
  const replacementIds = new Set(revalidatedDependencies.map((lease) => lease.id));
  sameOwner.dependencyLeaseIds = [
    ...new Set([
      ...sameOwner.dependencyLeaseIds.filter((id) => {
        if (replacementIds.has(id)) return true;
        const existing = snapshot.leases.find((lease) => lease.id === id);
        return Boolean(existing && blocksAcquisition(existing));
      }),
      ...replacementIds,
    ]),
  ];
  sameOwner.updatedAt = ctx.timestamp();
  return { ok: true, dependencies: revalidatedDependencies };
}

async function cleanupUnhealthyRetainedLease(
  ctx: RegistryContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  entry: RuntimeCapabilityCatalogEntry,
  ownedParams: RuntimeCapabilityAcquireParams,
  sameOwner: RuntimeCapabilityLease,
  healthDetail: string | undefined,
): Promise<{ done: true; result: RuntimeCapabilityAcquireResult } | { done: false }> {
  // Unhealthy: clean the provider up before anything reuses it. A failed
  // cleanup is durable as an error lease and blocks the action.
  sameOwner.health = {
    state: 'unhealthy',
    checkedAt: sameOwner.updatedAt,
    ...(healthDetail ? { detail: healthDetail } : {}),
  };
  const otherHolders = snapshot.leases.some(
    (candidate) =>
      candidate.id !== sameOwner.id &&
      candidate.slotId === sameOwner.slotId &&
      candidate.capabilityId === sameOwner.capabilityId &&
      holdsProvider(candidate),
  );
  const cleanup = otherHolders ? { ok: true } : await ctx.releaseProvider(sameOwner, entry);
  sameOwner.updatedAt = ctx.timestamp();
  if (!cleanup.ok) {
    sameOwner.state = 'error';
    const failure = recordCleanupFailure(sameOwner, cleanup, 'unhealthy provider cleanup failed');
    ctx.recordEvent(snapshot, {
      kind: 'cleanup-failed',
      slotId: ownedParams.slotId,
      capabilityId: entry.id,
      leaseId: sameOwner.id,
      owner: sameOwner.owner,
      detail: failure,
    });
    return {
      done: true,
      result: {
        ok: false,
        conflict: { kind: 'unavailable', capabilityId: entry.id, reason: failure },
      },
    };
  }
  sameOwner.state = 'released';
  sameOwner.releasedAt = sameOwner.updatedAt;
  sameOwner.referenceCount = 0;
  sameOwner.keepWarmUntil = undefined;
  ctx.recordEvent(snapshot, {
    kind: 'released',
    slotId: ownedParams.slotId,
    capabilityId: entry.id,
    leaseId: sameOwner.id,
    owner: sameOwner.owner,
    detail: `unhealthy retained provider cleaned up before reacquire: ${
      healthDetail ?? 'health check failed'
    }`,
  });
  return { done: false };
}

function mismatchedIdempotentLeaseResult(
  snapshot: RuntimeCapabilityStoreSnapshot,
  entry: RuntimeCapabilityCatalogEntry,
  sameOwner: RuntimeCapabilityLease,
): RuntimeCapabilityAcquireResult {
  // Say WHY the held lease exists when it is not this caller's own doing.
  // A device provider pinned as another capability's dependency is the
  // usual cause, and "different parameters" alone sent the operator
  // looking at the wrong requirement.
  const dependents = snapshot.leases
    .filter(
      (candidate) =>
        candidate.dependencyLeaseIds.includes(sameOwner.id) && blocksAcquisition(candidate),
    )
    .map((candidate) => candidate.capabilityId);
  return {
    ok: false,
    conflict: {
      kind: 'invalid-request',
      capabilityId: entry.id,
      reason: dependents.length
        ? `Existing idempotent lease has different parameters; it is held as a dependency of ${dependents.join(', ')}, which acquired it as ${stableJson(sameOwner.parameters)}`
        : 'Existing idempotent lease has different parameters',
    },
  };
}

/**
 * Handle an existing acquired lease for the same owner: check parameter
 * compatibility, optionally revalidate provider + dependency health (ADR-054),
 * and clean up unhealthy providers so acquisition can proceed fresh.
 */
export async function handleIdempotentReuse(
  ctx: RegistryContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  catalog: RuntimeCapabilityCatalogContext,
  entry: RuntimeCapabilityCatalogEntry,
  ownedParams: RuntimeCapabilityAcquireParams,
  parameters: Record<string, unknown>,
  sameOwner: RuntimeCapabilityLease,
  deferredRefusal: RuntimeCapabilityAcquireResult | undefined,
  recordPlan: () => void,
  acquireDependency: AcquireInternalFn,
): Promise<{ done: true; result: RuntimeCapabilityAcquireResult } | { done: false }> {
  if (!sameCapabilityParameters(sameOwner.parameters, parameters)) {
    return { done: true, result: mismatchedIdempotentLeaseResult(snapshot, entry, sameOwner) };
  }
  if (!ownedParams.revalidateHealth) {
    recordPlan();
    return {
      done: true,
      result: {
        ok: true,
        lease: structuredClone(sameOwner),
        dependencyLeases: [],
        idempotent: true,
      },
    };
  }
  // ADR-054: a validation or recipe rerun must prove the retained provider is
  // actually alive before it reuses the lease. Without this a provider that
  // died while the run waited would pass preparation and the action would run
  // against nothing.
  const health = await ctx.runAction(
    ownedParams.slotId,
    entry.actions.health,
    sameOwner.parameters,
    entry,
  );
  sameOwner.updatedAt = ctx.timestamp();
  if (health.ok) {
    sameOwner.health = {
      state: 'healthy',
      checkedAt: sameOwner.updatedAt,
      ...(health.detail ? { detail: health.detail } : {}),
    };
    ctx.recordEvent(snapshot, {
      kind: 'health-changed',
      slotId: ownedParams.slotId,
      capabilityId: entry.id,
      leaseId: sameOwner.id,
      owner: sameOwner.owner,
      detail: 'retained provider revalidated healthy',
    });
    const deps = await revalidateHealthyDependencies(
      ctx,
      snapshot,
      catalog,
      entry,
      ownedParams,
      sameOwner,
      deferredRefusal,
      acquireDependency,
    );
    if (!deps.ok) return { done: true, result: deps.result };
    recordPlan();
    return {
      done: true,
      result: {
        ok: true,
        lease: structuredClone(sameOwner),
        dependencyLeases: deps.dependencies,
        idempotent: true,
      },
    };
  }
  if (health.unavailable) {
    sameOwner.health = { state: 'unknown', checkedAt: sameOwner.updatedAt, detail: health.detail };
    ctx.recordEvent(snapshot, {
      kind: 'health-changed',
      slotId: ownedParams.slotId,
      capabilityId: entry.id,
      leaseId: sameOwner.id,
      owner: sameOwner.owner,
      detail: 'Provider observation unavailable; retaining ownership',
    });
    return {
      done: true,
      result: {
        ok: false,
        conflict: {
          kind: 'unavailable',
          capabilityId: entry.id,
          reason: health.detail ?? 'Provider observation unavailable',
        },
      },
    };
  }
  if (deferredRefusal) return { done: true, result: deferredRefusal };
  return cleanupUnhealthyRetainedLease(ctx, snapshot, entry, ownedParams, sameOwner, health.detail);
}
