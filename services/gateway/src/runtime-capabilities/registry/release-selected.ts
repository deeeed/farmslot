import type { RuntimeCapabilityLease, RuntimeCapabilityReleaseResult } from '@farmslot/protocol';

import {
  closeReleasedSharedWindows,
  sharedDeviceOfLease,
} from '../shared-devices/registry-hooks.js';
import type { RuntimeCapabilityStoreSnapshot } from '../store.js';

import { drainClaimIds, drainFreedClaims, queuedClaimIds } from './claim-drain.js';
import type { RegistryContext } from './core.js';
import type { DeviceLock } from './device-locks.js';
import {
  blocksAcquisition,
  holdsClaim,
  holdsProvider,
  isClaimReservation,
  recordCleanupFailure,
  releaseOrder,
  updateReferenceCounts,
} from './lease-predicates.js';
import type { RuntimeCapabilityActionResult, RuntimeCapabilityCatalogContext } from './types.js';

export interface ReleaseSelectionOptions {
  force: boolean;
  keepWarmFor: (lease: RuntimeCapabilityLease) => boolean;
  /**
   * Whether releasing a lease also releases the dependencies it pulled in.
   * True for ownership-shaped releases ("this run is done with X"), false
   * when the caller has already resolved a disposition per lease: a
   * dependency the policy says stays acquired must survive its parent
   * being released (ADR-054).
   */
  expandDependencies?: boolean;
  /**
   * Leases this release must never touch, applied AFTER dependency
   * expansion. `select` alone cannot express it: expansion reaches leases
   * the selection never named.
   */
  skip?: (lease: RuntimeCapabilityLease) => boolean;
}

interface ReleasePassAccumulator {
  released: RuntimeCapabilityLease[];
  /** The subset of `released` that was actually holding its claims. */
  freedClaims: RuntimeCapabilityLease[];
  retained: RuntimeCapabilityLease[];
  effects: Set<string>;
  failures: RuntimeCapabilityReleaseResult['failures'];
  // Leases that did not actually go away: they failed to release, or they
  // were retained because something that failed still needs them. Either way
  // they still hold their own dependencies, so the chain must propagate.
  stillHolding: Set<string>;
}

function failLeaseRelease(
  ctx: RegistryContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  lease: RuntimeCapabilityLease,
  reason: string,
  eventKind: 'cleanup-failed' | 'recovery-rejected',
  acc: ReleasePassAccumulator,
): void {
  lease.state = 'error';
  lease.cleanupFailure = reason;
  lease.updatedAt = ctx.timestamp();
  acc.failures.push({ leaseId: lease.id, capabilityId: lease.capabilityId, reason });
  acc.stillHolding.add(lease.id);
  ctx.recordEvent(snapshot, {
    kind: eventKind,
    slotId: lease.slotId,
    capabilityId: lease.capabilityId,
    leaseId: lease.id,
    owner: lease.owner,
    detail: reason,
  });
}

function finalizeReleasedLease(
  ctx: RegistryContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  lease: RuntimeCapabilityLease,
  previousState: RuntimeCapabilityLease['state'],
  releaseActionRan: boolean,
  releaseEffects: readonly string[],
  acc: ReleasePassAccumulator,
): void {
  lease.state = 'released';
  lease.cleanupFailure = undefined;
  lease.cleanupUnreachable = undefined;
  if (releaseActionRan) lease.providerCleanupDeferred = undefined;
  lease.releasedAt = ctx.timestamp();
  lease.updatedAt = lease.releasedAt;
  lease.referenceCount = 0;
  // A released lease is not waiting for anything. Leaving the record on
  // it made a torn-down slot's queue place still read as a live waiter.
  lease.wait = undefined;
  lease.health = { state: 'unknown', checkedAt: lease.releasedAt };
  const record = structuredClone(lease);
  acc.released.push(record);
  // A queue place held no claim, so releasing it frees none. Everything
  // else did: a reservation, an acquired lease, a lease with a failed
  // cleanup that has now been cleaned up.
  if (previousState !== 'queued') acc.freedClaims.push(record);
  if (releaseActionRan) {
    for (const effect of releaseEffects) acc.effects.add(effect);
  }
  updateReferenceCounts(snapshot, lease.slotId, lease.capabilityId);
  ctx.recordEvent(snapshot, {
    kind: 'released',
    slotId: lease.slotId,
    capabilityId: lease.capabilityId,
    leaseId: lease.id,
    owner: lease.owner,
    detail: lease.keepWarmUntil
      ? `lease released; provider kept warm until ${lease.keepWarmUntil}`
      : 'provider released',
  });
}

async function releaseSingleLease(
  ctx: RegistryContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  catalog: RuntimeCapabilityCatalogContext,
  lease: RuntimeCapabilityLease,
  selectedIds: ReadonlySet<string>,
  options: ReleaseSelectionOptions,
  acc: ReleasePassAccumulator,
): Promise<void> {
  const entry = catalog.capabilities.find((capability) => capability.id === lease.capabilityId);
  if (!entry) {
    failLeaseRelease(
      ctx,
      snapshot,
      lease,
      'Provider is no longer in the project capability catalog',
      'cleanup-failed',
      acc,
    );
    return;
  }
  if (entry.provenance.digest !== lease.provenance.digest && !options.force) {
    failLeaseRelease(
      ctx,
      snapshot,
      lease,
      'Provider provenance changed; cleanup refused',
      'recovery-rejected',
      acc,
    );
    return;
  }
  const stillRequired = snapshot.leases.some(
    (candidate) =>
      candidate.id !== lease.id &&
      // A selected lease that failed to release did not go away: it still
      // holds whatever it depends on. Treating it as gone would stop a
      // dependency out from under a provider that is demonstrably still up.
      (!selectedIds.has(candidate.id) || acc.stillHolding.has(candidate.id)) &&
      holdsClaim(candidate) &&
      candidate.dependencyLeaseIds.includes(lease.id),
  );
  if (stillRequired) {
    acc.retained.push(structuredClone(lease));
    // Retained means still up. Anything it depends on is still in use, so
    // the whole chain below it has to be protected too (A -> B -> C: a
    // failed A retains B, and B must then retain C).
    acc.stillHolding.add(lease.id);
    return;
  }
  const otherHolders = snapshot.leases.filter(
    (candidate) =>
      candidate.id !== lease.id &&
      candidate.slotId === lease.slotId &&
      candidate.capabilityId === lease.capabilityId &&
      (holdsProvider(candidate) || candidate.providerCleanupDeferred !== undefined),
  );
  const previousState = lease.state;
  // A RESERVATION has no provider behind it: the drain handed it the claim
  // and nothing ever ran the acquire action. It must be released like a
  // queue place, not like a lease mid-boot. Stopping a provider that never
  // started can fail, and a failed cleanup is durable — it would leave the
  // claim held by an `error` lease forever. Keeping it warm is the same
  // lie in the other direction: a warm window over nothing.
  const wasReservation = isClaimReservation(lease);
  lease.state = 'releasing';
  lease.updatedAt = ctx.timestamp();
  ctx.recordEvent(snapshot, {
    kind: 'releasing',
    slotId: lease.slotId,
    capabilityId: lease.capabilityId,
    leaseId: lease.id,
    owner: lease.owner,
  });
  await ctx.persist(snapshot);

  let actionResult: RuntimeCapabilityActionResult = { ok: true };
  let releaseActionRan = false;
  const providerless = previousState === 'queued' || wasReservation;
  if (
    otherHolders.length === 0 &&
    previousState !== 'error' &&
    !providerless &&
    entry.keepWarmMs &&
    // A shared device is never kept warm: the next borrower may be foreign,
    // and only a finished outgoing handoff can hand it on.
    !sharedDeviceOfLease(catalog.sharedDevice, lease) &&
    options.keepWarmFor(lease)
  ) {
    lease.keepWarmUntil = new Date(ctx.now().getTime() + entry.keepWarmMs).toISOString();
  } else if (otherHolders.length === 0 && !providerless) {
    releaseActionRan = true;
    // The provider is going away, so any earlier warm deadline is void.
    lease.keepWarmUntil = undefined;
    actionResult = await ctx.releaseProvider(lease, entry);
  }
  if (!actionResult.ok) {
    const failure = recordCleanupFailure(lease, actionResult, 'provider release action failed');
    failLeaseRelease(ctx, snapshot, lease, failure, 'cleanup-failed', acc);
    return;
  }
  finalizeReleasedLease(
    ctx,
    snapshot,
    lease,
    previousState,
    releaseActionRan,
    entry.releaseEffects,
    acc,
  );
}

export async function releaseSelected(
  ctx: RegistryContext,
  slotId: string,
  select: (lease: RuntimeCapabilityLease) => boolean,
  options: ReleaseSelectionOptions,
): Promise<RuntimeCapabilityReleaseResult> {
  for (;;) {
    const pass = await releasePass(ctx, slotId, select, options);
    if ('result' in pass) return pass.result;
    await pass.lock.freed;
  }
}

/**
 * One locked pass, or the install to wait for first: stopping the provider may power the device
 * off, which must not happen under a build going onto it.
 */
async function releasePass(
  ctx: RegistryContext,
  slotId: string,
  select: (lease: RuntimeCapabilityLease) => boolean,
  options: ReleaseSelectionOptions,
): Promise<{ result: RuntimeCapabilityReleaseResult } | { lock: DeviceLock }> {
  const expandDependencies = options.expandDependencies !== false;
  return ctx.mutate(async () => {
    const snapshot = ctx.options.store.copyForWrite();
    const catalog = await ctx.options.catalogForSlot(slotId);
    const roots = snapshot.leases.filter(
      (lease) => lease.slotId === slotId && blocksAcquisition(lease) && select(lease),
    );
    const rootIds = new Set(roots.map((lease) => lease.id));
    const ordered = releaseOrder(snapshot, roots);
    const expanded = expandDependencies
      ? ordered
      : ordered.filter((lease) => rootIds.has(lease.id));
    const order = options.skip ? expanded.filter((lease) => !options.skip!(lease)) : expanded;
    const selectedIds = new Set(order.map((lease) => lease.id));
    const lock = ctx.deviceLocks.underLeases(snapshot, (id) => selectedIds.has(id));
    if (lock) return { lock };
    const acc: ReleasePassAccumulator = {
      released: [],
      freedClaims: [],
      retained: [],
      effects: new Set(),
      failures: [],
      stillHolding: new Set(),
    };
    const leftQueues = queuedClaimIds(snapshot, order);
    for (const lease of order) {
      await releaseSingleLease(ctx, snapshot, catalog, lease, selectedIds, options, acc);
    }
    // AFTER the whole release pass, inside the same mutation and before the
    // write. After, so a slot teardown finishes taking itself apart before
    // anything is handed on; inside, so the reservation lands in the identical
    // snapshot as the release that freed the claim and no acquire can slip
    // between the two.
    // ADR-080: outgoing isolation BEFORE the drain, so a waiter is only ever
    // granted a device with a durable clean receipt.
    await closeReleasedSharedWindows(ctx, snapshot, catalog.sharedDevice);
    drainFreedClaims(ctx, snapshot, acc.freedClaims, catalog);
    // A run that ends while it waits frees nothing, but may have been the head holding the line.
    drainClaimIds(ctx, snapshot, leftQueues);
    await ctx.persist(snapshot);
    return {
      result: {
        ok: acc.failures.length === 0,
        released: acc.released,
        retained: acc.retained,
        effects: [...acc.effects],
        failures: acc.failures,
      },
    };
  });
}
