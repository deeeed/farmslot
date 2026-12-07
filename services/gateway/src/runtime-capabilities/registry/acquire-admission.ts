import type {
  RuntimeCapabilityAcquireParams,
  RuntimeCapabilityAcquireResult,
  RuntimeCapabilityCatalogEntry,
  RuntimeCapabilityLease,
  RuntimeCapabilityPressureAdvisory,
} from '@farmslot/protocol';

import { claimsDevice } from '../device-target.js';
import { sameCapabilityParameters } from '../parameters.js';
import type { RuntimeCapabilityStoreSnapshot } from '../store.js';

import type { ValidatedAcquireRequest } from './acquire-validation.js';
import { enqueueClaimWaiter } from './claim-queue.js';
import { canQueueBehind, findClaimConflict } from './claims.js';
import type { RegistryContext } from './core.js';
import { createLease } from './lease-factory.js';
import {
  ACTIVE_STATES,
  blocksAcquisition,
  claimConflictReason,
  holdsClaim,
  runsProvider,
} from './lease-predicates.js';
import type { RuntimeCapabilityCatalogContext } from './types.js';

export async function checkTargetAvailabilityAndDeferred(
  ctx: RegistryContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  validated: ValidatedAcquireRequest,
  params: RuntimeCapabilityAcquireParams,
): Promise<
  | {
      ok: true;
      sameOwner: RuntimeCapabilityLease | undefined;
      deferredRefusal: RuntimeCapabilityAcquireResult | undefined;
    }
  | { ok: false; result: RuntimeCapabilityAcquireResult }
> {
  const { entry, acquiringFamilyId, parameters, initialClaimConflict } = validated;
  // Whether this acquire is heading for the claim queue below.
  //
  // The device guard refuses a second boot of one physical device outright,
  // which is the right answer when nobody is arbitrating. A scoped claim IS
  // that arbitration: the two acquires are contending for one declared
  // resource, and this caller has said it wants to wait its turn rather than
  // be told no. Running the guard first would refuse the exact contention the
  // queue exists to serialize, before the queue was ever consulted. With no
  // `queueOnConflict` the guard runs first and still refuses, unchanged — the
  // two rules never both answer for the same acquire.
  const queueableConflict = params.queueOnConflict === true ? initialClaimConflict : null;
  const willQueueOnClaim =
    queueableConflict !== null &&
    canQueueBehind(queueableConflict, params.ownerRunId, acquiringFamilyId) &&
    !snapshot.leases.some(
      (lease) =>
        lease.slotId === params.slotId &&
        lease.capabilityId === entry.id &&
        lease.owner.runId === params.ownerRunId &&
        lease.invocationId === params.invocationId &&
        holdsClaim(lease),
    );
  // Asked for EVERY device-claiming acquire, not only one that names a
  // device. An ordinary acquire with no parameters resolves to the slot's own
  // configured device, and another slot may have re-targeted onto exactly
  // that device — in which case this acquire is the second boot. Skipping the
  // check for `{}` left the common case unguarded.
  if (
    ctx.options.assertTargetAvailable &&
    !willQueueOnClaim &&
    (Object.keys(parameters).length > 0 || claimsDevice(entry))
  ) {
    const refusal = await ctx.options.assertTargetAvailable({
      slotId: params.slotId,
      capabilityId: entry.id,
      ownerRunId: params.ownerRunId,
      parameters,
      claimsDevice: claimsDevice(entry),
      // Warm leases included: their provider is still up, so a target naming
      // that device would be adopted and then stopped by the warm sweeper.
      activeLeases: snapshot.leases.filter(runsProvider),
      controls: [...ctx.deviceControls],
    });
    if (refusal) {
      return {
        ok: false,
        result: {
          ok: false,
          conflict: { kind: 'invalid-request', capabilityId: entry.id, reason: refusal },
        },
      };
    }
  }
  const deferredProvider = snapshot.leases.find(
    (lease) =>
      lease.slotId === params.slotId &&
      lease.capabilityId === entry.id &&
      lease.providerCleanupDeferred !== undefined,
  );
  const sameOwner = snapshot.leases.find(
    (lease) =>
      lease.slotId === params.slotId &&
      lease.capabilityId === entry.id &&
      lease.owner.runId === params.ownerRunId &&
      lease.invocationId === params.invocationId &&
      ACTIVE_STATES.has(lease.state),
  );
  const deferredRefusal: RuntimeCapabilityAcquireResult | undefined = deferredProvider
    ? {
        ok: false,
        conflict: {
          kind: 'lease-conflict',
          capabilityId: entry.id,
          owner: deferredProvider.owner,
          leaseId: deferredProvider.id,
          reason: `Provider cleanup is deferred: ${deferredProvider.providerCleanupDeferred}. Verify the workspace occupants and explicitly stop the retained provider before reacquiring it.`,
        },
      }
    : undefined;
  if (deferredRefusal && sameOwner?.state !== 'acquired') {
    return { ok: false, result: deferredRefusal };
  }
  return { ok: true, sameOwner, deferredRefusal };
}

export function recordRequestedProofPlan(
  ctx: RegistryContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  catalog: RuntimeCapabilityCatalogContext,
  entry: RuntimeCapabilityCatalogEntry,
  params: RuntimeCapabilityAcquireParams,
  acquiringFamilyId: string | undefined,
  parameters: Record<string, unknown>,
  recordPlan: boolean,
  preserveExisting = false,
): void {
  if (
    !recordPlan ||
    (catalog.recordingCapability === entry.id && params.invocationId !== undefined)
  )
    return;
  const existingPlan = snapshot.proofPlans[params.ownerRunId];
  const requirements = existingPlan?.requirements ?? [];
  if (
    preserveExisting &&
    requirements.some(
      (requirement) => requirement.capabilityId === params.proofRequirement.capabilityId,
    )
  )
    return;
  const withoutDuplicate = requirements.filter(
    (requirement) => requirement.capabilityId !== params.proofRequirement.capabilityId,
  );
  snapshot.proofPlans[params.ownerRunId] = {
    version: 1,
    slotId: params.slotId,
    ownerRunId: params.ownerRunId,
    createdAt: existingPlan?.createdAt ?? ctx.timestamp(),
    // The EFFECTIVE parameters, not just whatever the caller happened to put
    // on the requirement. `parameters` may arrive beside the requirement
    // rather than on it, and a plan that omits the device it was acquired
    // with is not replayable: the next validation-prepare reads this plan as
    // its default requirement set and would reacquire the slot's configured
    // device, or be refused for disagreeing with the lease it already holds.
    requirements: [
      ...withoutDuplicate,
      {
        ...structuredClone(params.proofRequirement),
        ...(Object.keys(parameters).length > 0 ? { parameters: structuredClone(parameters) } : {}),
      },
    ],
  };
  ctx.recordEvent(snapshot, {
    kind: 'planned',
    slotId: params.slotId,
    capabilityId: entry.id,
    owner: {
      runId: params.ownerRunId,
      ...(acquiringFamilyId ? { familyId: acquiringFamilyId } : {}),
    },
    detail: params.proofRequirement.reason,
  });
}

function checkActiveSlotConflicts(
  ctx: RegistryContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  catalog: RuntimeCapabilityCatalogContext,
  validated: ValidatedAcquireRequest,
  params: RuntimeCapabilityAcquireParams,
  sameOwner: RuntimeCapabilityLease | undefined,
  active: readonly RuntimeCapabilityLease[],
): RuntimeCapabilityAcquireResult | null {
  const { entry, ownedParams, acquiringFamilyId, parameters } = validated;
  const uncertain = active.find(
    (lease) => lease.state === 'error' && Boolean(lease.cleanupFailure),
  );
  if (uncertain) {
    return {
      ok: false,
      conflict: {
        kind: 'lease-conflict',
        capabilityId: entry.id,
        owner: uncertain.owner,
        leaseId: uncertain.id,
        reason: `Capability '${entry.id}' has unresolved cleanup owned by ${uncertain.owner.runId}: ${uncertain.cleanupFailure}`,
      },
    };
  }
  const foreign = active.find((lease) => lease.owner.runId !== params.ownerRunId);
  if (entry.sharePolicy === 'exclusive' && foreign) {
    return {
      ok: false,
      conflict: {
        kind: 'lease-conflict',
        capabilityId: entry.id,
        owner: foreign.owner,
        leaseId: foreign.id,
        reason: `Exclusive capability '${entry.id}' is owned by ${foreign.owner.runId}`,
      },
    };
  }
  if (
    entry.sharePolicy === 'shared' &&
    foreign &&
    !sameCapabilityParameters(foreign.parameters, parameters)
  ) {
    return {
      ok: false,
      conflict: {
        kind: 'invalid-request',
        capabilityId: entry.id,
        reason: `Shared capability '${entry.id}' already has different active parameters`,
      },
    };
  }
  const claimConflict = findClaimConflict(
    snapshot,
    catalog,
    entry,
    params.slotId,
    params.ownerRunId,
    parameters,
    params.invocationId,
  );
  if (!claimConflict) return null;
  // The proof plan is already recorded above, so a queued run's plan is
  // replayable by the pre-validation retry exactly like an acquired one's.
  // An owner that already HOLDS the provider never queues; one that is
  // already queued re-enters `enqueueClaimWaiter`, which keeps its place.
  if (
    params.queueOnConflict === true &&
    canQueueBehind(claimConflict, params.ownerRunId, acquiringFamilyId) &&
    (sameOwner === undefined || sameOwner.state === 'queued')
  ) {
    return enqueueClaimWaiter(
      ctx,
      snapshot,
      catalog,
      entry,
      ownedParams,
      parameters,
      claimConflict,
    );
  }
  return {
    ok: false,
    conflict: {
      kind: 'lease-conflict',
      capabilityId: entry.id,
      owner: claimConflict.holder.owner,
      leaseId: claimConflict.holder.id,
      reason: claimConflictReason(claimConflict),
    },
  };
}

export async function checkPressureAndConflicts(
  ctx: RegistryContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  catalog: RuntimeCapabilityCatalogContext,
  validated: ValidatedAcquireRequest,
  params: RuntimeCapabilityAcquireParams,
  sameOwner: RuntimeCapabilityLease | undefined,
): Promise<
  | {
      ok: true;
      active: RuntimeCapabilityLease[];
      pressureAdvisory: RuntimeCapabilityPressureAdvisory | undefined;
    }
  | { ok: false; result: RuntimeCapabilityAcquireResult }
> {
  const { entry, ownedParams, parameters } = validated;
  const pressure = await ctx.options.pressureFor?.(
    params.slotId,
    entry,
    params.queueOnPressure === true,
  );
  // An advisory refuses nothing: the project (or the gateway env override)
  // keeps `host_pressure_admission` off, which is the default. The acquire
  // proceeds and the reading rides along on the granted lease so
  // `runtime.capability.status` can still show the machine was loaded. It is
  // its own type, so the refusal branch below cannot be reached with one.
  const pressureAdvisory = pressure?.kind === 'host-pressure-advisory' ? pressure : undefined;
  // Narrowed by the type, not by a flag: `pressureRefusal` cannot hold an
  // advisory, so no later edit can return one as a refusal.
  const pressureRefusal =
    pressure && pressure.kind !== 'host-pressure-advisory' ? pressure : undefined;
  if (pressureRefusal) {
    if (pressureRefusal.kind === 'host-pressure' && pressureRefusal.queued && !sameOwner) {
      const now = ctx.timestamp();
      const queuedLease = createLease(
        ctx.leaseId(),
        catalog,
        entry,
        ownedParams,
        parameters,
        [],
        now,
        'queued',
      );
      queuedLease.pressure = structuredClone(pressureRefusal);
      snapshot.leases.push(queuedLease);
      ctx.recordEvent(snapshot, {
        kind: 'queued',
        slotId: params.slotId,
        capabilityId: entry.id,
        leaseId: queuedLease.id,
        owner: queuedLease.owner,
        detail: pressureRefusal.reason,
      });
    }
    return { ok: false, result: { ok: false, conflict: pressureRefusal } };
  }

  const active = snapshot.leases.filter(
    (lease) =>
      lease.slotId === params.slotId && lease.capabilityId === entry.id && blocksAcquisition(lease),
  );
  const conflict = checkActiveSlotConflicts(
    ctx,
    snapshot,
    catalog,
    validated,
    params,
    sameOwner,
    active,
  );
  if (conflict) return { ok: false, result: conflict };
  return { ok: true, active, pressureAdvisory };
}
