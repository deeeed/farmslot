import type {
  RuntimeCapabilityAcquireParams,
  RuntimeCapabilityAcquireResult,
  RuntimeCapabilityCatalogEntry,
  RuntimeCapabilityLease,
} from '@farmslot/protocol';

import { windowById } from '../shared-devices/windows.js';
import type { RuntimeCapabilityStoreSnapshot } from '../store.js';

import {
  checkPressureAndConflicts,
  checkTargetAvailabilityAndDeferred,
  recordRequestedProofPlan,
} from './acquire-admission.js';
import { bootAndVerifyProvider } from './acquire-boot.js';
import { decideHoldAndWait } from './acquire-hold-and-wait.js';
import { handleIdempotentReuse } from './acquire-reuse.js';
import { validateAcquireRequest } from './acquire-validation.js';
import { resolveWarmProviderAdoption } from './acquire-warm.js';
import type { RegistryContext } from './core.js';
import { parametersForDependency } from './lease-factory.js';
import { rollbackLeases } from './rollback.js';
import type {
  RuntimeCapabilityBatchAcquireResult,
  RuntimeCapabilityCatalogContext,
} from './types.js';

async function acquireDependencies(
  ctx: RegistryContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  catalog: RuntimeCapabilityCatalogContext,
  entry: RuntimeCapabilityCatalogEntry,
  ownedParams: RuntimeCapabilityAcquireParams,
  existingLeaseIds: ReadonlySet<string>,
): Promise<
  | { ok: true; dependencyLeases: RuntimeCapabilityLease[] }
  | { ok: false; result: RuntimeCapabilityAcquireResult }
> {
  const dependencyLeases: RuntimeCapabilityLease[] = [];
  for (const dependencyId of entry.dependencies ?? []) {
    const dependencyParameters = parametersForDependency(snapshot, ownedParams, dependencyId);
    const requirement = {
      capabilityId: dependencyId,
      reason: `Required by ${entry.id}: ${ownedParams.proofRequirement.reason}`,
      mode: ownedParams.proofRequirement.mode,
      ...(Object.keys(dependencyParameters).length > 0 ? { parameters: dependencyParameters } : {}),
    };
    const dependency = await acquireInternal(
      ctx,
      snapshot,
      catalog,
      {
        ...ownedParams,
        capabilityId: dependencyId,
        invocationId: undefined,
        proofRequirement: requirement,
        parameters: dependencyParameters,
        queueOnPressure: false,
        // See the revalidation path: a dependency's queue place would outlive
        // the parent acquire that asked for it.
        queueOnConflict: false,
      },
      false,
    );
    if (!dependency.ok) {
      await rollbackLeases(
        ctx,
        snapshot,
        catalog,
        snapshot.leases.filter((lease) => !existingLeaseIds.has(lease.id)).map((lease) => lease.id),
      );
      return { ok: false, result: dependency };
    }
    dependencyLeases.push(dependency.lease, ...dependency.dependencyLeases);
  }
  return { ok: true, dependencyLeases };
}

/**
 * The window's own run while a build goes onto its device. Reuse could probe or stop the provider
 * under the build, or hand back a lease whose install is about to fail. Other borrowers never get
 * here: the claim still holds them off, so they queue or are refused as always.
 */
function installRefusal(
  ctx: RegistryContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  entry: RuntimeCapabilityCatalogEntry,
  params: RuntimeCapabilityAcquireParams,
): RuntimeCapabilityAcquireResult | undefined {
  const lock = entry.cost.resources
    .map((claim) => ctx.deviceLocks.of(claim.id))
    .find((candidate) => candidate !== undefined);
  if (!lock || windowById(snapshot, lock.windowId)?.owner.runId !== params.ownerRunId) return;
  const reason = `A build is being installed on ${lock.physicalId}; retry once it has ended`;
  return { ok: false, conflict: { kind: 'unavailable', capabilityId: entry.id, reason } };
}

export async function acquireInternal(
  ctx: RegistryContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  catalog: RuntimeCapabilityCatalogContext,
  params: RuntimeCapabilityAcquireParams,
  recordPlan: boolean,
): Promise<RuntimeCapabilityAcquireResult> {
  const validation = validateAcquireRequest(ctx, snapshot, catalog, params);
  if (!validation.ok) return validation.result;
  const { validated } = validation;
  const { entry, ownedParams, acquiringFamilyId, parameters } = validated;

  const busy = installRefusal(ctx, snapshot, entry, ownedParams);
  if (busy) return busy;

  const targetCheck = await checkTargetAvailabilityAndDeferred(ctx, snapshot, validated, params);
  if (!targetCheck.ok) return targetCheck.result;
  const { sameOwner, deferredRefusal } = targetCheck;

  const recordPlanForRequest = (preserveExisting = false) =>
    recordRequestedProofPlan(
      ctx,
      snapshot,
      catalog,
      entry,
      params,
      acquiringFamilyId,
      parameters,
      recordPlan,
      preserveExisting,
    );

  let staleOwnerLease = false;
  if (sameOwner?.state === 'acquired') {
    const reuse = await handleIdempotentReuse(
      ctx,
      snapshot,
      catalog,
      entry,
      ownedParams,
      parameters,
      sameOwner,
      deferredRefusal,
      () => recordPlanForRequest(true),
      acquireInternal,
    );
    if (reuse.done) return reuse.result;
    staleOwnerLease = true;
  }

  recordPlanForRequest();

  const admission = await checkPressureAndConflicts(
    ctx,
    snapshot,
    catalog,
    validated,
    params,
    sameOwner,
  );
  if (!admission.ok) return admission.result;
  const { active, pressureAdvisory } = admission;

  const existingLeaseIds = new Set(snapshot.leases.map((lease) => lease.id));
  const deps = await acquireDependencies(
    ctx,
    snapshot,
    catalog,
    entry,
    ownedParams,
    existingLeaseIds,
  );
  if (!deps.ok) return deps.result;

  const warm = await resolveWarmProviderAdoption(
    ctx,
    snapshot,
    catalog,
    entry,
    params.slotId,
    parameters,
    active,
    existingLeaseIds,
  );
  if (!warm.ok) return warm.result;

  return bootAndVerifyProvider(
    ctx,
    snapshot,
    catalog,
    entry,
    ownedParams,
    parameters,
    active,
    existingLeaseIds,
    deps.dependencyLeases,
    staleOwnerLease ? undefined : sameOwner,
    warm.warmLease,
    warm.warmProviderHealthy,
    pressureAdvisory,
  );
}

export async function acquireCapability(
  ctx: RegistryContext,
  params: RuntimeCapabilityAcquireParams,
): Promise<RuntimeCapabilityAcquireResult> {
  return ctx.mutate(async () => {
    const snapshot = ctx.options.store.copyForWrite();
    const catalog = await ctx.options.catalogForSlot(params.slotId);
    const decision = decideHoldAndWait(ctx, snapshot, catalog, [params]);
    if (decision.kind === 'refuse') {
      await ctx.persist(snapshot);
      return { ok: false, conflict: decision.conflict };
    }
    const result = await acquireInternal(ctx, snapshot, catalog, params, true);
    await ctx.persist(snapshot);
    return result;
  });
}

/** Acquire one posture plan under the existing lock, rolling back only this pass. */
export async function acquireCapabilityBatch(
  ctx: RegistryContext,
  requests: readonly RuntimeCapabilityAcquireParams[],
): Promise<RuntimeCapabilityBatchAcquireResult> {
  if (requests.length === 0) return { ok: true, completed: 0 };
  const first = requests[0]!;
  if (
    requests.some(
      (request) => request.slotId !== first.slotId || request.ownerRunId !== first.ownerRunId,
    )
  )
    throw new Error('A posture acquisition batch must have one slot and run owner');
  return ctx.mutate(async () => {
    const snapshot = ctx.options.store.copyForWrite();
    const catalog = await ctx.options.catalogForSlot(first.slotId);
    const held = new Set(
      snapshot.leases
        .filter(
          (lease) =>
            lease.state === 'acquired' ||
            (lease.state === 'acquiring' && lease.wait?.kind === 'scoped-claim'),
        )
        .map((lease) => lease.id),
    );
    // ADR-080 D1: decided before ANY provider boots. A plan that would wait
    // holds nothing scoped while it waits, and takes exactly one queue place.
    const decision = decideHoldAndWait(ctx, snapshot, catalog, requests);
    if (decision.kind === 'refuse') {
      await ctx.persist(snapshot);
      return {
        ok: false,
        completed: 0,
        capabilityId: decision.capabilityId,
        conflict: decision.conflict,
        cleanupFailures: [],
      };
    }
    if (decision.kind === 'queue-only') {
      const queued = await acquireInternal(ctx, snapshot, catalog, decision.request, true);
      await ctx.persist(snapshot);
      if (!queued.ok) {
        return {
          ok: false,
          completed: 0,
          capabilityId: decision.request.capabilityId,
          conflict: queued.conflict,
          cleanupFailures: [],
        };
      }
    }
    let completed = 0;
    for (const request of requests) {
      const result = await acquireInternal(ctx, snapshot, catalog, request, true);
      if (!result.ok) {
        // The registry lock excludes concurrent acquisitions from this set. A
        // granted reservation already belongs to this run, so its provider
        // remains held if a later request fails. New leases alone roll back;
        // pre-held leases and every foreign owner's lease remain outside it.
        const acquired = snapshot.leases
          .filter(
            (lease) =>
              lease.slotId === first.slotId &&
              lease.owner.runId === first.ownerRunId &&
              lease.state === 'acquired' &&
              !held.has(lease.id),
          )
          .map((lease) => lease.id);
        await rollbackLeases(ctx, snapshot, catalog, acquired);
        const cleanupFailures = snapshot.leases
          .filter(
            (lease) =>
              lease.slotId === first.slotId &&
              lease.owner.runId === first.ownerRunId &&
              !held.has(lease.id) &&
              lease.cleanupFailure,
          )
          .map((lease) => ({
            capabilityId: lease.capabilityId,
            leaseId: lease.id,
            reason: lease.cleanupFailure!,
          }));
        await ctx.persist(snapshot);
        return {
          ok: false,
          completed,
          capabilityId: request.capabilityId,
          conflict: result.conflict,
          cleanupFailures,
        };
      }
      completed += 1;
    }
    await ctx.persist(snapshot);
    return { ok: true, completed };
  });
}
