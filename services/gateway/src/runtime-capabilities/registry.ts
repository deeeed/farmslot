import type {
  DeviceControlOverride,
  NormalizedRuntimeCapabilityClaimsParams,
  RuntimeCapabilityAcquireParams,
  RuntimeCapabilityAcquireResult,
  RuntimeCapabilityClaimsResult,
  RuntimeCapabilityLease,
  RuntimeCapabilityListResult,
  RuntimeCapabilityReleaseParams,
  RuntimeCapabilityReleaseResult,
  RuntimeCapabilityScopedWaitConflict,
  RuntimeCapabilityStatusParams,
  RuntimeCapabilityStatusResult,
  RuntimeCapabilityWindow,
} from '@farmslot/protocol';

import { acquireCapability, acquireCapabilityBatch } from './registry/acquire.js';
import {
  abandonClaimWaits,
  enqueueScopedClaimWaiter,
  reclaimStaleReservations,
  settleReservation,
} from './registry/claim-queue.js';
import {
  buildRuntimeCapabilityClaims,
  type CapabilityClaimsPrincipalContext,
} from './registry/claims-view.js';
import { RegistryContext } from './registry/core.js';
import { recoverCapabilities } from './registry/recovery.js';
import {
  releaseCapability,
  releaseFamily,
  releaseForPosture,
  releaseOwnership,
  releaseRunAndFamily,
  releaseRunTerminal,
  releaseSlot,
} from './registry/release.js';
import {
  drainQueuedClaims,
  type RetryCleanParams,
  retryCleanSharedDevice,
} from './registry/shared-device-admin.js';
import {
  beginControlOverride,
  endControlOverride,
  holdControlOverride,
  installInControlledWindow,
  type InstallInWindowParams,
} from './registry/shared-device-control.js';
import {
  assertRunReleased,
  getCapabilityStatus,
  listCapabilities,
  settledCapabilityStatus,
  withSlotResourceShutdown,
} from './registry/status.js';
import {
  type RuntimeCapabilityBatchAcquireResult,
  type RuntimeCapabilityRegistryOptions,
  STALE_RESERVATION_MS,
  type WarmSweepSummary,
} from './registry/types.js';
import {
  cleanupExpiredWarmProviders,
  retryFailedCleanup,
  stopWarmProviders,
} from './registry/warm-sweep.js';

export { runtimeCapabilityProviderDigest } from './registry/lease-predicates.js';
export {
  type RuntimeCapabilityActionResult,
  type RuntimeCapabilityBatchAcquireResult,
  type RuntimeCapabilityCatalogContext,
  type RuntimeCapabilityClaimGrant,
  type RuntimeCapabilityRegistryOptions,
  STALE_RESERVATION_MS,
  type WarmSweepSummary,
} from './registry/types.js';

export class RuntimeCapabilityRegistry {
  private readonly ctx: RegistryContext;

  constructor(options: RuntimeCapabilityRegistryOptions) {
    this.ctx = new RegistryContext(options);
  }

  async initialize(): Promise<void> {
    return this.ctx.initialize();
  }

  /** Resolves once every change that was waiting when this was called is done. */
  async settled(): Promise<void> {
    return this.ctx.waitMutationTail();
  }

  async list(slotId: string): Promise<RuntimeCapabilityListResult> {
    return listCapabilities(this.ctx, slotId);
  }

  async status(params: RuntimeCapabilityStatusParams): Promise<RuntimeCapabilityStatusResult> {
    return getCapabilityStatus(this.ctx, params);
  }

  /** Read-only in-memory snapshot for bounded projections such as workbench and claims. */
  async snapshot(): Promise<import('./store.js').RuntimeCapabilityStoreSnapshot> {
    await this.ctx.initialize();
    return this.ctx.options.store.snapshot();
  }

  /** Paginated claims + holder + ordered waiters across slots and machines (ADR-080 Part A). */
  async claims(
    params: NormalizedRuntimeCapabilityClaimsParams,
    principalCtx: CapabilityClaimsPrincipalContext = {},
  ): Promise<RuntimeCapabilityClaimsResult | { invalidCursor: true }> {
    const snap = await this.snapshot();
    return buildRuntimeCapabilityClaims(snap, params, principalCtx);
  }

  /** Single-read check for any active lease without per-slot catalog lookups. */
  async hasHeldLeases(): Promise<boolean> {
    await this.ctx.initialize();
    const snapshot = await this.ctx.options.store.load();
    return snapshot.leases.some((lease) => lease.state !== 'released' && lease.state !== 'error');
  }

  /** Lifecycle ownership inspection needs a snapshot after in-flight provider starts settle. */
  async settledStatus(slotId: string): Promise<RuntimeCapabilityStatusResult> {
    return settledCapabilityStatus(this.ctx, slotId);
  }

  async withSlotResourceShutdown<T>(
    slotId: string,
    ownerRunId: string,
    resourceId: string,
    device: boolean,
    shutdown: (retainDevice: (stillRunning: Promise<unknown>) => void) => Promise<T>,
    onWait?: () => void,
  ): Promise<{ ok: true; value: T } | { ok: false; reason: string }> {
    return withSlotResourceShutdown(
      this.ctx,
      slotId,
      ownerRunId,
      resourceId,
      device,
      shutdown,
      onWait,
    );
  }

  /** Run eviction must retain every unresolved provider, even after slot detach. */
  async assertRunReleased(ownerRunId: string): Promise<void> {
    return assertRunReleased(this.ctx, ownerRunId);
  }

  async acquire(params: RuntimeCapabilityAcquireParams): Promise<RuntimeCapabilityAcquireResult> {
    return acquireCapability(this.ctx, params);
  }

  /** Acquire one posture plan under the existing lock, rolling back only this pass. */
  async acquireBatch(
    requests: readonly RuntimeCapabilityAcquireParams[],
  ): Promise<RuntimeCapabilityBatchAcquireResult> {
    return acquireCapabilityBatch(this.ctx, requests);
  }

  async enqueueScopedClaimWaiter(
    params: RuntimeCapabilityAcquireParams,
  ): Promise<RuntimeCapabilityScopedWaitConflict | null> {
    return enqueueScopedClaimWaiter(this.ctx, params);
  }

  async settleReservation(
    leaseId: string,
    outcome: { retain: boolean; detail: string },
  ): Promise<'retained' | 'released' | 'not-reserved'> {
    return settleReservation(this.ctx, leaseId, outcome);
  }

  async abandonClaimWaits(slotId: string, ownerRunId: string): Promise<RuntimeCapabilityLease[]> {
    return abandonClaimWaits(this.ctx, slotId, ownerRunId);
  }

  async reclaimStaleReservations(
    maxAgeMs: number = STALE_RESERVATION_MS,
  ): Promise<RuntimeCapabilityLease[]> {
    return reclaimStaleReservations(this.ctx, maxAgeMs);
  }

  async release(params: RuntimeCapabilityReleaseParams): Promise<RuntimeCapabilityReleaseResult> {
    return releaseCapability(this.ctx, params);
  }

  /** Retire a run's logical ownership when workspace occupants forbid provider cleanup. */
  async releaseOwnership(
    slotId: string,
    ownerRunId: string,
  ): Promise<RuntimeCapabilityReleaseResult> {
    return releaseOwnership(this.ctx, slotId, ownerRunId);
  }

  async releaseFamily(slotId: string, familyId: string): Promise<RuntimeCapabilityReleaseResult> {
    return releaseFamily(this.ctx, slotId, familyId);
  }

  async releaseRunAndFamily(
    slotId: string,
    ownerRunId: string,
    familyId: string,
  ): Promise<RuntimeCapabilityReleaseResult> {
    return releaseRunAndFamily(this.ctx, slotId, ownerRunId, familyId);
  }

  async releaseSlot(slotId: string): Promise<RuntimeCapabilityReleaseResult> {
    return releaseSlot(this.ctx, slotId);
  }

  async releaseRunTerminal(
    slotId: string,
    ownerRunId: string,
    familyId?: string,
  ): Promise<RuntimeCapabilityReleaseResult> {
    return releaseRunTerminal(this.ctx, slotId, ownerRunId, familyId);
  }

  async releaseForPosture(
    slotId: string,
    dispositions: Array<{ leaseId: string; keepWarm: boolean }>,
  ): Promise<RuntimeCapabilityReleaseResult> {
    return releaseForPosture(this.ctx, slotId, dispositions);
  }

  async stopWarmProviders(
    slotId: string,
    capabilityIds?: string[],
    ownerRunId?: string,
  ): Promise<WarmSweepSummary> {
    return stopWarmProviders(this.ctx, slotId, capabilityIds, ownerRunId);
  }

  async retryFailedCleanup(slotIds: string[]): Promise<WarmSweepSummary> {
    return retryFailedCleanup(this.ctx, slotIds);
  }

  async cleanupExpiredWarmProviders(slotIds?: string[]): Promise<WarmSweepSummary> {
    return cleanupExpiredWarmProviders(this.ctx, slotIds);
  }

  async recover(slotIds?: string[]): Promise<void> {
    return recoverCapabilities(this.ctx, slotIds);
  }

  /** ADR-080 B5.3 `retry-clean` on a quarantined shared device. */
  async retryCleanSharedDevice(params: RetryCleanParams): Promise<'clean' | 'quarantined'> {
    return retryCleanSharedDevice(this.ctx, params);
  }

  /** ADR-081 §4.4: record that a person is taking the window's device. */
  async beginControlOverride(
    windowId: string,
    override: DeviceControlOverride,
  ): Promise<RuntimeCapabilityWindow> {
    return beginControlOverride(this.ctx, windowId, override);
  }

  async holdControlOverride(windowId: string, controlId: string): Promise<void> {
    return holdControlOverride(this.ctx, windowId, controlId);
  }

  async endControlOverride(windowId: string, controlId: string): Promise<void> {
    return endControlOverride(this.ctx, windowId, controlId);
  }

  async installInControlledWindow(params: InstallInWindowParams): Promise<RuntimeCapabilityWindow> {
    return installInControlledWindow(this.ctx, params);
  }

  /** ADR-080 drain trigger for a config reload. */
  async drainQueuedClaims(): Promise<void> {
    return drainQueuedClaims(this.ctx);
  }
}
