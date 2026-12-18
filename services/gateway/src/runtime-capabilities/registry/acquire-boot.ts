import type {
  RuntimeCapabilityAcquireParams,
  RuntimeCapabilityAcquireResult,
  RuntimeCapabilityCatalogEntry,
  RuntimeCapabilityLease,
  RuntimeCapabilityPressureAdvisory,
} from '@farmslot/protocol';

import {
  admitSharedDevice,
  closeReleasedSharedWindows,
  completeSharedDeviceAdmission,
  sharedDeviceOfLease,
} from '../shared-devices/registry-hooks.js';
import type { RuntimeCapabilityStoreSnapshot } from '../store.js';

import { drainClaimIds } from './claim-drain.js';
import type { RegistryContext } from './core.js';
import { createLease } from './lease-factory.js';
import { holdsProvider, updateReferenceCounts } from './lease-predicates.js';
import { rollbackLeases } from './rollback.js';
import type { RuntimeCapabilityCatalogContext } from './types.js';

async function failAndRollbackAcquire(
  ctx: RegistryContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  catalog: RuntimeCapabilityCatalogContext,
  entry: RuntimeCapabilityCatalogEntry,
  slotId: string,
  lease: RuntimeCapabilityLease,
  existingLeaseIds: ReadonlySet<string>,
  healthDetail: string | undefined,
  eventDetail: string,
  conflictReason: string,
): Promise<RuntimeCapabilityAcquireResult> {
  lease.updatedAt = ctx.timestamp();
  lease.health = { state: 'unhealthy', checkedAt: lease.updatedAt, detail: healthDetail };
  ctx.recordEvent(snapshot, {
    kind: 'health-changed',
    slotId,
    capabilityId: entry.id,
    leaseId: lease.id,
    owner: lease.owner,
    detail: eventDetail,
  });
  await rollbackLeases(ctx, snapshot, catalog, [
    ...snapshot.leases
      .filter((candidate) => !existingLeaseIds.has(candidate.id))
      .map((candidate) => candidate.id),
    lease.id,
  ]);
  // A borrower that got past preflight may have installed something: its
  // window cleans up before the device is offered to anyone else.
  if (sharedDeviceOfLease(catalog.sharedDevice, lease)) {
    await closeReleasedSharedWindows(ctx, snapshot, catalog.sharedDevice);
    drainClaimIds(ctx, snapshot, [catalog.sharedDevice!.device.physicalId]);
  }
  return {
    ok: false,
    conflict: { kind: 'unavailable', capabilityId: entry.id, reason: conflictReason },
  };
}

function prepareAcquiringLease(
  ctx: RegistryContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  catalog: RuntimeCapabilityCatalogContext,
  entry: RuntimeCapabilityCatalogEntry,
  ownedParams: RuntimeCapabilityAcquireParams,
  parameters: Record<string, unknown>,
  dependencyLeases: readonly RuntimeCapabilityLease[],
  reusableOwnerLease: RuntimeCapabilityLease | undefined,
  pressureAdvisory: RuntimeCapabilityPressureAdvisory | undefined,
): RuntimeCapabilityLease {
  const now = ctx.timestamp();
  const lease =
    reusableOwnerLease ??
    createLease(
      ctx.leaseId(),
      catalog,
      entry,
      ownedParams,
      parameters,
      dependencyLeases.map((dependency) => dependency.id),
      now,
      'acquiring',
    );
  if (!reusableOwnerLease) snapshot.leases.push(lease);
  if (reusableOwnerLease) {
    lease.parameters = structuredClone(parameters);
    lease.dependencyLeaseIds = [
      ...new Set([
        ...lease.dependencyLeaseIds,
        ...dependencyLeases.map((dependency) => dependency.id),
      ]),
    ];
  }
  lease.state = 'acquiring';
  lease.pressure = pressureAdvisory ? structuredClone(pressureAdvisory) : undefined;
  // A lease that is acquiring is no longer in line for anything.
  lease.wait = undefined;
  lease.updatedAt = now;
  ctx.recordEvent(snapshot, {
    kind: 'acquiring',
    slotId: ownedParams.slotId,
    capabilityId: entry.id,
    leaseId: lease.id,
    owner: lease.owner,
  });
  return lease;
}

function markLeaseAcquired(
  ctx: RegistryContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  entry: RuntimeCapabilityCatalogEntry,
  ownedParams: RuntimeCapabilityAcquireParams,
  lease: RuntimeCapabilityLease,
  healthDetail: string | undefined,
  shouldRunAcquire: boolean,
  warmProviderHealthy: boolean,
  dependencyLeases: RuntimeCapabilityLease[],
): RuntimeCapabilityAcquireResult {
  lease.state = 'acquired';
  lease.acquiredAt = lease.acquiredAt ?? ctx.timestamp();
  lease.updatedAt = ctx.timestamp();
  lease.health = {
    state: 'healthy',
    checkedAt: lease.updatedAt,
    ...(healthDetail ? { detail: healthDetail } : {}),
  };
  updateReferenceCounts(snapshot, ownedParams.slotId, entry.id);
  ctx.recordEvent(snapshot, {
    kind: 'acquired',
    slotId: ownedParams.slotId,
    capabilityId: entry.id,
    leaseId: lease.id,
    owner: lease.owner,
    detail: shouldRunAcquire
      ? 'provider acquired and healthy'
      : warmProviderHealthy
        ? 'adopted healthy keep-warm provider'
        : 'joined healthy shared provider',
  });
  return { ok: true, lease: structuredClone(lease), dependencyLeases, idempotent: false };
}

export async function bootAndVerifyProvider(
  ctx: RegistryContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  catalog: RuntimeCapabilityCatalogContext,
  entry: RuntimeCapabilityCatalogEntry,
  ownedParams: RuntimeCapabilityAcquireParams,
  parameters: Record<string, unknown>,
  active: readonly RuntimeCapabilityLease[],
  existingLeaseIds: ReadonlySet<string>,
  dependencyLeases: RuntimeCapabilityLease[],
  reusableOwnerLease: RuntimeCapabilityLease | undefined,
  warmLease: RuntimeCapabilityLease | undefined,
  warmProviderHealthy: boolean,
  pressureAdvisory: RuntimeCapabilityPressureAdvisory | undefined,
): Promise<RuntimeCapabilityAcquireResult> {
  const lease = prepareAcquiringLease(
    ctx,
    snapshot,
    catalog,
    entry,
    ownedParams,
    parameters,
    dependencyLeases,
    reusableOwnerLease,
    pressureAdvisory,
  );
  await ctx.persist(snapshot);

  const providerAlreadyActive = active.some(
    (candidate) =>
      candidate.id !== lease.id && candidate.state !== 'queued' && candidate.state !== 'releasing',
  );
  const shouldRunAcquire = !providerAlreadyActive && !warmProviderHealthy;
  // ADR-080 B5.1: the trusted preflight runs BEFORE the borrower's provider
  // boots or installs anything on a shared device.
  const shared = sharedDeviceOfLease(catalog.sharedDevice, lease);
  const admission = shared ? await admitSharedDevice(ctx, snapshot, shared, lease) : { ok: true };
  if (!admission.ok) {
    const reason = `Shared device refused: ${'reason' in admission ? admission.reason : ''}`;
    return failAndRollbackAcquire(
      ctx,
      snapshot,
      catalog,
      entry,
      ownedParams.slotId,
      lease,
      existingLeaseIds,
      reason,
      reason,
      reason,
    );
  }
  if (shouldRunAcquire) {
    const acquired = await ctx.runAction(
      ownedParams.slotId,
      entry.actions.acquire,
      parameters,
      entry,
      ownedParams.ownerRunId,
    );
    if (acquired.providerProcesses) lease.providerProcesses = acquired.providerProcesses;
    if (!acquired.ok) {
      return failAndRollbackAcquire(
        ctx,
        snapshot,
        catalog,
        entry,
        ownedParams.slotId,
        lease,
        existingLeaseIds,
        acquired.detail,
        `Acquire failed: ${acquired.detail ?? 'provider action failed'}`,
        acquired.detail ?? 'provider acquire action failed',
      );
    }
  }
  try {
    if (shouldRunAcquire) {
      // Capture is authoritative when supported. Otherwise retain the boot action's identities.
      if (ctx.options.captureProviderProcesses)
        lease.providerProcesses = await ctx.options.captureProviderProcesses(
          ownedParams.slotId,
          entry,
          ownedParams.ownerRunId,
        );
    } else {
      lease.providerProcesses = structuredClone(
        warmProviderHealthy
          ? warmLease?.providerProcesses
          : active.find((candidate) => candidate.id !== lease.id && holdsProvider(candidate))
              ?.providerProcesses,
      );
    }
  } catch (error) {
    const reason = `Provider identity capture failed: ${error instanceof Error ? error.message : String(error)}`;
    return failAndRollbackAcquire(
      ctx,
      snapshot,
      catalog,
      entry,
      ownedParams.slotId,
      lease,
      existingLeaseIds,
      reason,
      reason,
      reason,
    );
  }
  const health = await ctx.runAction(ownedParams.slotId, entry.actions.health, parameters, entry);
  if (!health.ok) {
    return failAndRollbackAcquire(
      ctx,
      snapshot,
      catalog,
      entry,
      ownedParams.slotId,
      lease,
      existingLeaseIds,
      health.detail,
      `Health failed: ${health.detail ?? 'provider health action failed'}`,
      health.detail ?? 'provider health action failed',
    );
  }
  const ready = shared ? await completeSharedDeviceAdmission(ctx, snapshot, shared, lease) : null;
  if (ready && !ready.ok) {
    const reason = `Shared device isolation failed: ${ready.reason}`;
    return failAndRollbackAcquire(
      ctx,
      snapshot,
      catalog,
      entry,
      ownedParams.slotId,
      lease,
      existingLeaseIds,
      reason,
      reason,
      reason,
    );
  }
  return markLeaseAcquired(
    ctx,
    snapshot,
    entry,
    ownedParams,
    lease,
    health.detail,
    shouldRunAcquire,
    warmProviderHealthy,
    dependencyLeases,
  );
}
