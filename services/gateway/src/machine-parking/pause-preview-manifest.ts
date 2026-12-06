import type {
  MachineParkCapabilityLease,
  MachineParkResourceManifest,
  MachineParkSlotDisposition,
  MachinePauseEligibilityDetails,
  MachinePausePreviewRun,
  MachinePauseRecoveryHandle,
  Run,
  RuntimeCapabilityStatusResult,
  SlotResource,
} from '@farmslot/protocol';

import { shouldRetainWarmInfraForSameProject } from '../runtime-capabilities/posture.js';

import {
  capabilityClaimsForResource,
  capabilityLeaseBlocksStop,
  capabilityProvidersForResource,
  resourceReleaseEffect,
} from './capability-claims.js';
import type { ParkingContext } from './types.js';

export type PreviewRejectFn = (
  code: string,
  reason: string,
  resourceManifest?: MachineParkResourceManifest,
  runnerId?: string,
  details?: MachinePauseEligibilityDetails,
) => MachinePausePreviewRun;

/**
 * Observe running slot resources and capability leases, enforce all park
 * safety invariants (claim conflicts, required hooks, ownership, foreign
 * holders, proof requirements), apply ADR-075 warm-infra affinity, and build
 * the durable resource manifest.
 */
export async function inspectCapabilityAndBuildManifest(
  ctx: ParkingContext,
  params: {
    run: Run;
    machine: string;
    slotId: string;
    slotDisposition: MachineParkSlotDisposition;
    handle: MachinePauseRecoveryHandle;
    emptyManifest: () => MachineParkResourceManifest;
    reject: PreviewRejectFn;
  },
): Promise<
  | { ok: true; manifest: MachineParkResourceManifest }
  | { ok: false; preview: MachinePausePreviewRun }
> {
  const { run, machine, slotId, slotDisposition, handle, emptyManifest, reject } = params;
  let resources: SlotResource[];
  let capabilityStatus: RuntimeCapabilityStatusResult;
  try {
    [resources, capabilityStatus] = await Promise.all([
      ctx.deps.observeResources(slotId),
      ctx.deps.capabilityStatus(slotId),
    ]);
  } catch (error) {
    return {
      ok: false,
      preview: reject(
        'MANIFEST_CAPTURE_FAILED',
        error instanceof Error ? error.message : String(error),
        emptyManifest(),
        handle.runnerId,
      ),
    };
  }
  const runningResources = resources.filter((resource) => resource.status === 'running');
  // Ordered before the hooks guard. Which hooks a resource needs depends on
  // what its claimants say happens to it, so a catalog that contradicts
  // itself would otherwise surface as a hooks complaint and send the operator
  // after the wrong bug. Name the contradiction they can actually fix.
  const conflicted = runningResources
    .map((resource) => ({
      resource,
      claims: capabilityClaimsForResource(capabilityStatus, resource.id),
    }))
    .find(
      ({ claims }) => new Set([...claims.values()].map((claim) => claim.releaseEffect)).size > 1,
    );
  if (conflicted) {
    return {
      ok: false,
      preview: reject(
        'CAPABILITY_CLAIM_CONFLICT',
        `resource '${conflicted.resource.id}' has conflicting release effects from ${[
          ...conflicted.claims.entries(),
        ]
          .map(([providerId, claim]) => `${providerId}=${claim.releaseEffect}`)
          .sort()
          .join(', ')}`,
        emptyManifest(),
        handle.runnerId,
      ),
    };
  }
  // A resource every claimant declares `retain` is never stopped by the park
  // and never booted by the restore, so demanding boot and shutdown hooks for
  // it refuses slots for capabilities it does not use — a physically attached
  // device has no boot hook and never will. What restore does need is a way
  // to prove it stayed up. Resource polling reports a resource with no health
  // hook as `unknown` whatever its watch config says, so a health hook is the
  // only signal that can carry that proof. Derived claims are always `stop`,
  // so this only ever admits an explicit declaration.
  const parkRetains = (resource: SlotResource): boolean => {
    const claims = capabilityClaimsForResource(capabilityStatus, resource.id);
    return (
      claims.size > 0 && [...claims.values()].every((claim) => claim.releaseEffect === 'retain')
    );
  };
  const controllableForPark = (resource: SlotResource): boolean =>
    parkRetains(resource)
      ? Boolean(resource.definition.hooks?.health)
      : Boolean(resource.definition.hooks?.shutdown && resource.definition.hooks?.boot);
  const unsafe = runningResources.find(
    (resource) => resource.definition.controllable && !controllableForPark(resource),
  );
  if (unsafe) {
    return {
      ok: false,
      preview: reject(
        'RESOURCE_HOOKS_UNAVAILABLE',
        parkRetains(unsafe)
          ? `retained resource '${unsafe.id}' has no project-owned health hook to prove it stayed running`
          : `running resource '${unsafe.id}' lacks project-owned shutdown and boot hooks`,
        emptyManifest(),
        handle.runnerId,
      ),
    };
  }
  const affected = runningResources.filter(
    (resource) => resource.definition.controllable && controllableForPark(resource),
  );
  const proofPlan = capabilityStatus.proofPlans[run.id];
  const activeLeases = capabilityStatus.leases.filter(
    (lease) => lease.owner.runId === run.id && lease.state === 'acquired',
  );
  for (const lease of capabilityStatus.leases.filter(capabilityLeaseBlocksStop)) {
    const provider = capabilityStatus.catalog.find((entry) => entry.id === lease.capabilityId);
    const hasSlotAction = provider
      ? Object.values(provider.actions).some((action) => action.kind === 'slot-action')
      : false;
    const selectedLifecycleSlotAction =
      lease.owner.runId === run.id &&
      (provider?.actions.acquire.kind === 'slot-action' ||
        provider?.actions.release.kind === 'slot-action');
    // A provider that declares its affected resources has told us exactly
    // what a slot action touches, so there is nothing left to refuse for.
    // Absent metadata is still unproven and still refuses, so every catalog
    // that has not been annotated behaves exactly as it did before.
    const declaresAffectedResources = provider?.affectedResources !== undefined;
    const mapped = affected.some((resource) =>
      capabilityProvidersForResource(capabilityStatus, resource.id).has(lease.capabilityId),
    );
    if (selectedLifecycleSlotAction && !declaresAffectedResources) {
      return {
        ok: false,
        preview: reject(
          'CAPABILITY_SLOT_ACTION_UNMAPPED',
          `selected capability '${lease.capabilityId}' uses slot-action acquire/release without explicit affected-resource metadata`,
          emptyManifest(),
          handle.runnerId,
        ),
      };
    }
    if (hasSlotAction && !declaresAffectedResources && !mapped) {
      return {
        ok: false,
        preview: reject(
          'CAPABILITY_SLOT_ACTION_UNMAPPED',
          `active capability '${lease.capabilityId}' uses slot actions without a proven managed resource`,
          emptyManifest(),
          handle.runnerId,
        ),
      };
    }
  }
  for (const resource of affected) {
    const claims = capabilityClaimsForResource(capabilityStatus, resource.id);
    const providerIds = new Set(claims.keys());
    // Ownership is per claimant, never pooled. Each provider that claims to
    // own this resource must itself be leased by this run; a lease on some
    // OTHER claimant — a slot-lifecycle one especially — proves nothing about
    // the owner and must not stand in for it.
    const unowned = [...claims.entries()].filter(
      ([providerId, claim]) =>
        claim.ownership === 'capability' &&
        !activeLeases.some((lease) => lease.capabilityId === providerId),
    );
    if (unowned.length > 0) {
      return {
        ok: false,
        preview: reject(
          'CAPABILITY_RESOURCE_UNOWNED',
          `resource '${resource.id}' is capability-backed but not leased by run '${run.id}': ${unowned
            .map(([providerId]) => providerId)
            .sort()
            .join(', ')}`,
          emptyManifest(),
          handle.runnerId,
        ),
      };
    }
    const foreignHolders = capabilityStatus.leases.filter(
      (lease) =>
        providerIds.has(lease.capabilityId) &&
        lease.owner.runId !== run.id &&
        capabilityLeaseBlocksStop(lease),
    );
    if (foreignHolders.length > 0) {
      return {
        ok: false,
        preview: reject(
          'CAPABILITY_FOREIGN_HOLDER',
          `resource '${resource.id}' is held by ${foreignHolders
            .map((lease) => `${lease.owner.runId}/${lease.capabilityId}`)
            .join(', ')}`,
          emptyManifest(),
          handle.runnerId,
        ),
      };
    }
  }
  // ADR-075 Phase 2 warm-infra affinity: when freeing a slot and eligible
  // same-project work is already queued on this machine under normal host
  // pressure, retain reusable warm runtime infrastructure rather than cold-
  // tearing it down right before the next same-project run boots it again.
  let warmInfraAffinity = false;
  if (slotDisposition === 'freed' && ctx.deps.hasQueuedSameProjectWork) {
    const queuedSameProject = await ctx.deps.hasQueuedSameProjectWork(run.project, machine, run.id);
    if (queuedSameProject) {
      const [machinePressure, rejectedMachines] = await Promise.all([
        ctx.deps.pressure(machine),
        ctx.deps.pressureRejectedMachines([machine]),
      ]);
      warmInfraAffinity = shouldRetainWarmInfraForSameProject({
        queuedSameProject,
        pressure: machinePressure,
        pressureRejected: rejectedMachines.has(machine),
      });
    }
  }
  const catalogById = new Map(capabilityStatus.catalog.map((entry) => [entry.id, entry]));
  const capabilityLeases: MachineParkCapabilityLease[] = [];
  for (const lease of activeLeases) {
    const proofRequirement = proofPlan?.requirements.find(
      (requirement) => requirement.capabilityId === lease.capabilityId,
    );
    if (!proofRequirement) {
      return {
        ok: false,
        preview: reject(
          'CAPABILITY_PROOF_MISSING',
          `capability '${lease.capabilityId}' has no durable proof requirement`,
          emptyManifest(),
          handle.runnerId,
        ),
      };
    }
    const resourceId = affected
      .map((resource) => resource.id)
      .find((id) => capabilityProvidersForResource(capabilityStatus, id).has(lease.capabilityId));
    const catalogEntry = catalogById.get(lease.capabilityId);
    const keepWarmForSameProject = warmInfraAffinity && Boolean(catalogEntry?.keepWarmMs);
    capabilityLeases.push({
      leaseId: lease.id,
      capabilityId: lease.capabilityId,
      state: 'held',
      parameters: structuredClone(lease.parameters),
      proofRequirement: structuredClone(proofRequirement),
      ...(lease.owner.familyId ? { ownerFamilyId: lease.owner.familyId } : {}),
      ...(resourceId ? { resourceId } : {}),
      ...(keepWarmForSameProject ? { warmAffinityRetained: true } : {}),
    });
  }
  const manifest: MachineParkResourceManifest = {
    capturedAt: ctx.deps.now(),
    resources: affected.map((resource) => {
      const claims = capabilityClaimsForResource(capabilityStatus, resource.id);
      const catalogReleaseEffect = resourceReleaseEffect(claims);
      const matchingLeases = capabilityLeases.filter((lease) => lease.resourceId === resource.id);
      const providerSupportsWarm = [...claims.keys()].some((providerId) =>
        Boolean(catalogById.get(providerId)?.keepWarmMs),
      );
      const promoteWarmRetain =
        warmInfraAffinity &&
        catalogReleaseEffect === 'stop' &&
        Boolean(resource.definition.hooks?.health) &&
        (providerSupportsWarm ||
          matchingLeases.some((lease) => lease.warmAffinityRetained) ||
          (claims.size === 0 && matchingLeases.length === 0));
      return {
        resourceId: resource.id,
        label: resource.definition.label,
        type: resource.definition.type,
        observedStatus: 'running',
        phase: 'observed-running',
        releaseEffect: promoteWarmRetain ? 'retain' : catalogReleaseEffect,
        ...(promoteWarmRetain ? { warmAffinityRetained: true } : {}),
        capabilityLeaseIds: matchingLeases.map((lease) => lease.leaseId),
      };
    }),
    capabilityLeases,
  };
  return { ok: true, manifest };
}
