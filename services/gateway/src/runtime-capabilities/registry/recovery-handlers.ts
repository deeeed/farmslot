import type { RuntimeCapabilityCatalogEntry, RuntimeCapabilityLease } from '@farmslot/protocol';

import type { RuntimeCapabilityStoreSnapshot } from '../store.js';

import { releaseWaitingLease } from './claim-drain.js';
import type { RegistryContext } from './core.js';
import { recordCleanupFailure } from './lease-predicates.js';

export function rejectSlotLeasesForMissingCatalog(
  ctx: RegistryContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  slotId: string,
  leases: readonly RuntimeCapabilityLease[],
  error: unknown,
): void {
  const detail = `Project capability catalog unavailable after restart; cleanup refused: ${
    error instanceof Error ? error.message : String(error)
  }`;
  for (const lease of leases) {
    lease.state = 'error';
    lease.updatedAt = ctx.timestamp();
    lease.cleanupFailure = detail;
    ctx.recordEvent(snapshot, {
      kind: 'recovery-rejected',
      slotId,
      capabilityId: lease.capabilityId,
      leaseId: lease.id,
      owner: lease.owner,
      detail,
    });
  }
}

/**
 * A RESERVATION, not a lease mid-boot. It is `acquiring` with its wait
 * record still attached, which is exactly what the drain writes and
 * nothing else does. The claim stays held for its owner and the grant
 * is re-announced, so a restart between the reservation and the boot
 * resumes instead of stranding the whole queue behind a lease that
 * holds a claim no provider is behind. No health probe: there is
 * nothing running to probe, and adopting it as `acquired` would report
 * a device that was never booted.
 */
export function recoverReservationLease(
  ctx: RegistryContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  slotId: string,
  lease: RuntimeCapabilityLease,
  reclaimed: RuntimeCapabilityLease[],
): void {
  if (ctx.isFencedOwner(lease.owner.runId, lease.owner.familyId)) {
    // 'defer': recovery drains once after the whole pass. Draining here would
    // promote a waiter the loop has not reached yet and then announce the same
    // grant a second time when it does.
    releaseWaitingLease(
      ctx,
      snapshot,
      lease,
      `reservation dropped: owner run '${lease.owner.runId}' already had its terminal capability cleanup`,
      'recovery-rejected',
      'defer',
    );
    reclaimed.push(lease);
    return;
  }
  ctx.announceGrant(lease, lease.wait!.claimId);
  ctx.recordEvent(snapshot, {
    kind: 'acquiring',
    slotId,
    capabilityId: lease.capabilityId,
    leaseId: lease.id,
    owner: lease.owner,
    detail: `reserved claim '${lease.wait!.claimId}' restored after restart; the run engine completes it`,
  });
}

/**
 * The fence applies to a queue slot too. A queued lease holds no
 * provider, but `blocksAcquisition` counts it, so a fenced owner's
 * queued exclusive lease blocks every other run on that capability
 * for as long as the record survives — forever, since the owner is
 * gone and will never retry admission. Released without any
 * provider action, because there is nothing running to stop.
 */
export function recoverQueuedLease(
  ctx: RegistryContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  slotId: string,
  lease: RuntimeCapabilityLease,
): void {
  if (ctx.isFencedOwner(lease.owner.runId, lease.owner.familyId)) {
    // `wait` is cleared here exactly as the drain clears it: a released lease
    // that still reads as a waiter is a contradiction, whichever path released
    // it. 'defer': a queue place frees nothing, and recovery drains once after.
    releaseWaitingLease(
      ctx,
      snapshot,
      lease,
      `queue slot dropped: owner run '${lease.owner.runId}' already had its terminal capability cleanup`,
      'recovery-rejected',
      'defer',
    );
    return;
  }
  ctx.recordEvent(snapshot, {
    kind: 'queued',
    slotId,
    capabilityId: lease.capabilityId,
    leaseId: lease.id,
    owner: lease.owner,
    detail: 'queued acquisition restored; owner may retry admission',
  });
}

export async function recoverReleasingLease(
  ctx: RegistryContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  slotId: string,
  lease: RuntimeCapabilityLease,
  entry: RuntimeCapabilityCatalogEntry,
  sameCapabilityHolders: readonly RuntimeCapabilityLease[],
  reclaimed: RuntimeCapabilityLease[],
): Promise<void> {
  const otherHolders = sameCapabilityHolders.filter((candidate) => candidate.id !== lease.id);
  const cleanup =
    otherHolders.length === 0 ? await ctx.releaseProvider(lease, entry) : { ok: true };
  lease.updatedAt = ctx.timestamp();
  lease.health = { state: 'unknown', checkedAt: lease.updatedAt };
  if (cleanup.ok) {
    lease.state = 'released';
    lease.releasedAt = lease.updatedAt;
    lease.referenceCount = 0;
    lease.cleanupFailure = undefined;
    lease.cleanupUnreachable = undefined;
    reclaimed.push(lease);
    ctx.recordEvent(snapshot, {
      kind: 'released',
      slotId,
      capabilityId: lease.capabilityId,
      leaseId: lease.id,
      owner: lease.owner,
      detail: 'interrupted release resumed after restart',
    });
    return;
  }
  lease.state = 'error';
  recordCleanupFailure(lease, cleanup, 'restart release cleanup failed');
  ctx.recordEvent(snapshot, {
    kind: 'cleanup-failed',
    slotId,
    capabilityId: lease.capabilityId,
    leaseId: lease.id,
    owner: lease.owner,
    detail: lease.cleanupFailure,
  });
}

/**
 * The terminal fence, applied BEFORE the health probe can promote this
 * lease back to `acquired`. A healthy provider owned by a run that
 * already had its terminal cleanup is exactly the leak the fence
 * exists to stop: adopting it hands a live provider to a run that is
 * gone, and nothing would ever release it again. Recovery used to
 * consult only lease provenance, so a restart re-adopted it.
 */
export async function recoverFencedLease(
  ctx: RegistryContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  slotId: string,
  lease: RuntimeCapabilityLease,
  entry: RuntimeCapabilityCatalogEntry,
  sameCapabilityHolders: readonly RuntimeCapabilityLease[],
  reclaimed: RuntimeCapabilityLease[],
): Promise<void> {
  const liveHolders = sameCapabilityHolders.filter(
    (candidate) =>
      candidate.id !== lease.id &&
      !ctx.isFencedOwner(candidate.owner.runId, candidate.owner.familyId),
  );
  // A sibling that is NOT fenced still owns the running provider, so
  // stopping it here would tear it out from under a live run.
  const stopped = liveHolders.length === 0;
  const cleanup = stopped ? await ctx.releaseProvider(lease, entry) : { ok: true };
  lease.updatedAt = ctx.timestamp();
  lease.health = { state: 'unknown', checkedAt: lease.updatedAt };
  // The detail states what actually happened to the PROVIDER, which
  // is not the same in all three cases: it was stopped, it was left
  // running for a live sibling, or the stop failed and the lease is
  // an error. Reporting "released" for all three told an operator the
  // provider was down when it may still be up.
  let outcome: string;
  if (!cleanup.ok) {
    lease.state = 'error';
    recordCleanupFailure(
      lease,
      cleanup,
      'restart cleanup failed after terminal capability cleanup',
    );
    outcome = `provider stop FAILED (${lease.cleanupFailure})`;
  } else {
    lease.state = 'released';
    lease.releasedAt = lease.updatedAt;
    lease.referenceCount = 0;
    lease.cleanupFailure = undefined;
    lease.cleanupUnreachable = undefined;
    lease.providerCleanupDeferred = undefined;
    lease.keepWarmUntil = undefined;
    reclaimed.push(lease);
    outcome = stopped ? 'provider stopped' : 'provider left running for a live sibling holder';
  }
  ctx.recordEvent(snapshot, {
    kind: 'recovery-rejected',
    slotId,
    capabilityId: lease.capabilityId,
    leaseId: lease.id,
    owner: lease.owner,
    detail: `owner run '${lease.owner.runId}' already had its terminal capability cleanup; lease not adopted, ${outcome}`,
  });
}

export async function recoverLiveLease(
  ctx: RegistryContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  slotId: string,
  lease: RuntimeCapabilityLease,
  entry: RuntimeCapabilityCatalogEntry,
  reclaimed: RuntimeCapabilityLease[],
  /** Set when health must not decide: a shared-device lease without a ready window. */
  notAdoptable?: string,
): Promise<void> {
  const health = notAdoptable
    ? { ok: false, detail: notAdoptable }
    : await ctx.runAction(slotId, entry.actions.health, lease.parameters, entry);
  if (health.unavailable) {
    lease.updatedAt = ctx.timestamp();
    lease.health = { state: 'unknown', checkedAt: lease.updatedAt, detail: health.detail };
    ctx.recordEvent(snapshot, {
      kind: 'health-changed',
      slotId,
      capabilityId: lease.capabilityId,
      leaseId: lease.id,
      owner: lease.owner,
      detail: `Provider observation unavailable; retaining ownership: ${health.detail ?? 'unknown health'}`,
    });
    return;
  }
  if (health.ok) {
    lease.state = 'acquired';
    lease.updatedAt = ctx.timestamp();
    lease.health = {
      state: 'healthy',
      checkedAt: lease.updatedAt,
      ...(health.detail ? { detail: health.detail } : {}),
    };
    ctx.recordEvent(snapshot, {
      kind: 'recovery-adopted',
      slotId,
      capabilityId: lease.capabilityId,
      leaseId: lease.id,
      owner: lease.owner,
      detail: 'matching healthy provider adopted',
    });
    return;
  }
  const cleanup = await ctx.releaseProvider(lease, entry);
  lease.updatedAt = ctx.timestamp();
  lease.health = { state: 'unhealthy', checkedAt: lease.updatedAt, detail: health.detail };
  if (cleanup.ok) {
    lease.state = 'released';
    lease.releasedAt = lease.updatedAt;
    reclaimed.push(lease);
    ctx.recordEvent(snapshot, {
      kind: 'released',
      slotId,
      capabilityId: lease.capabilityId,
      leaseId: lease.id,
      owner: lease.owner,
      detail: 'unhealthy restart lease cleaned up',
    });
  } else {
    lease.state = 'error';
    recordCleanupFailure(lease, cleanup, 'restart cleanup failed');
    ctx.recordEvent(snapshot, {
      kind: 'cleanup-failed',
      slotId,
      capabilityId: lease.capabilityId,
      leaseId: lease.id,
      owner: lease.owner,
      detail: lease.cleanupFailure,
    });
  }
}
