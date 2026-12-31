import type {
  RuntimeCapabilityLease,
  RuntimeCapabilityReleaseParams,
  RuntimeCapabilityReleaseResult,
} from '@farmslot/protocol';

import { drainClaimIds, drainFreedClaims, queuedClaimIds } from './claim-drain.js';
import type { RegistryContext } from './core.js';
import { liveOwnerPredicate } from './fencing.js';
import {
  blocksAcquisition,
  holdsClaim,
  isClaimReservation,
  releaseOrder,
  runsProvider,
  updateReferenceCounts,
} from './lease-predicates.js';
import { releaseSelected } from './release-selected.js';

export async function releaseCapability(
  ctx: RegistryContext,
  params: RuntimeCapabilityReleaseParams,
): Promise<RuntimeCapabilityReleaseResult> {
  if (
    params.invocationId !== undefined &&
    (typeof params.invocationId !== 'string' ||
      !params.invocationId.trim() ||
      params.invocationId !== params.invocationId.trim() ||
      params.invocationId.length > 128)
  )
    throw new Error('Invalid recording invocation identity');
  const force = params.force === true;
  // `force` historically meant both "bypass provenance" and "bypass keep-warm".
  // ADR-054 splits the second half into `keepWarm`; unset keeps the old behaviour.
  const keepWarm = params.keepWarm ?? !force;
  return releaseSelected(
    ctx,
    params.slotId,
    (lease) =>
      lease.owner.runId === params.ownerRunId &&
      (!params.capabilityId || lease.capabilityId === params.capabilityId) &&
      (params.invocationId === undefined || lease.invocationId === params.invocationId) &&
      (!params.leaseId || lease.id === params.leaseId),
    { force, keepWarmFor: () => keepWarm },
  );
}

/** Retire a run's logical ownership when workspace occupants forbid provider cleanup. */
export async function releaseOwnership(
  ctx: RegistryContext,
  slotId: string,
  ownerRunId: string,
): Promise<RuntimeCapabilityReleaseResult> {
  return ctx.mutate(async () => {
    const snapshot = ctx.options.store.copyForWrite();
    const catalog = await ctx.options.catalogForSlot(slotId);
    const selected = snapshot.leases.filter(
      (lease) =>
        lease.slotId === slotId &&
        lease.owner.runId === ownerRunId &&
        (blocksAcquisition(lease) || runsProvider(lease)),
    );
    const ids = new Set(selected.map((lease) => lease.id));
    const released: RuntimeCapabilityLease[] = [];
    const retained: RuntimeCapabilityLease[] = [];
    const freed: RuntimeCapabilityLease[] = [];
    const leftQueues = queuedClaimIds(snapshot, selected);
    for (const lease of releaseOrder(snapshot, selected).filter((lease) => ids.has(lease.id))) {
      if (
        snapshot.leases.some(
          (other) =>
            other.id !== lease.id &&
            holdsClaim(other) &&
            !ids.has(other.id) &&
            other.dependencyLeaseIds.includes(lease.id),
        )
      ) {
        retained.push(structuredClone(lease));
        ids.delete(lease.id);
        continue;
      }
      const hadClaim = lease.state !== 'queued';
      const providerless = lease.state === 'queued' || isClaimReservation(lease);
      lease.state = 'released';
      lease.releasedAt = ctx.timestamp();
      lease.updatedAt = lease.releasedAt;
      lease.referenceCount = 0;
      lease.wait = undefined;
      lease.keepWarmUntil = undefined;
      lease.providerCleanupDeferred = providerless ? undefined : 'Workspace has unowned occupants';
      lease.cleanupFailure = undefined;
      lease.cleanupUnreachable = undefined;
      lease.health = {
        state: 'unknown',
        checkedAt: lease.releasedAt,
        detail: providerless
          ? 'Queued resource ownership withdrawn before startup'
          : 'Provider cleanup deferred because the workspace has unowned occupants',
      };
      updateReferenceCounts(snapshot, slotId, lease.capabilityId);
      released.push(structuredClone(lease));
      if (hadClaim && providerless) freed.push(lease);
      ctx.recordEvent(snapshot, {
        kind: 'released',
        slotId,
        capabilityId: lease.capabilityId,
        leaseId: lease.id,
        owner: lease.owner,
        detail: lease.health.detail,
      });
    }
    drainFreedClaims(ctx, snapshot, freed, catalog);
    drainClaimIds(ctx, snapshot, leftQueues);
    await ctx.persist(snapshot);
    return { ok: true, released, retained, effects: [], failures: [] };
  });
}

export async function releaseFamily(
  ctx: RegistryContext,
  slotId: string,
  familyId: string,
): Promise<RuntimeCapabilityReleaseResult> {
  return releaseSelected(ctx, slotId, (lease) => lease.owner.familyId === familyId, {
    force: false,
    keepWarmFor: () => true,
  });
}

export async function releaseRunAndFamily(
  ctx: RegistryContext,
  slotId: string,
  ownerRunId: string,
  familyId: string,
): Promise<RuntimeCapabilityReleaseResult> {
  return releaseSelected(
    ctx,
    slotId,
    (lease) => lease.owner.runId === ownerRunId || lease.owner.familyId === familyId,
    { force: false, keepWarmFor: () => true },
  );
}

/**
 * Release every lease on a slot, with no exception for a live owner.
 *
 * Sparing one looks attractive: slot release runs this sweep right after the
 * family-terminal reconcile, so it takes back whatever that reconcile spared.
 * But it strands what it spares. The same teardown detaches every other run
 * from the slot, and a detached run's own cleanup returns immediately with no
 * slot to clean (`run-lifecycle/slot-teardown.ts` `releaseRunOwnedCapabilities`),
 * leaving an acquired lease, its claim, and a provider the browser reaper
 * then protects precisely because the lease is acquired — later surfacing as
 * a refused archive through `assertRunReleased`. A sibling that genuinely
 * shares a slot loses its worker and its slot pin to this teardown anyway, so
 * keeping one lease alive would not save it; that is a slot-ownership
 * problem, not a lease one.
 */
export async function releaseSlot(
  ctx: RegistryContext,
  slotId: string,
): Promise<RuntimeCapabilityReleaseResult> {
  return releaseSelected(ctx, slotId, () => true, { force: false, keepWarmFor: () => true });
}

/**
 * Terminal cleanup for one run and its family.
 *
 * Selection is by owner and is evaluated INSIDE the mutation lock, not from a
 * lease list the caller read earlier. That matters: `status` does not take the
 * lock, so a caller that snapshots lease ids while an acquire is in flight
 * misses every lease that reaches `acquired` afterwards, and those leases then
 * outlive the run — a cancelled run was observed holding a simulator and Metro
 * this way. Queuing on the lock means any in-flight acquire finishes first and
 * this sees its result.
 *
 * The owner is also fenced, so a later acquire cannot hand a provider to a run
 * that is already terminal.
 *
 * What this does NOT clean is a family member the run store still vouches for
 * as live. One comparison run closing used to take the whole family's
 * providers and fence every owner holding one, which stopped an active
 * sibling's proof permit mid-recording and then refused to give it back. A
 * sibling that is still running is not part of anyone else's terminal
 * cleanup; its own will come when it ends.
 */
export async function releaseRunTerminal(
  ctx: RegistryContext,
  slotId: string,
  ownerRunId: string,
  familyId?: string,
): Promise<RuntimeCapabilityReleaseResult> {
  const liveSibling = liveOwnerPredicate((runId) => runId !== ownerRunId, ctx.options.isLiveOwner);
  // Fence before releasing, not after: an acquire queued behind this release
  // would otherwise slip in the moment it finishes. The family entry records
  // that a family-scope cleanup happened here; whether it refuses a given
  // acquire is decided at acquire time, against that run's liveness then.
  ctx.fenceOwner(ownerRunId);
  if (familyId !== undefined) ctx.fenceFamily(familyId);
  const result = await releaseSelected(
    ctx,
    slotId,
    (lease) =>
      lease.owner.runId === ownerRunId ||
      (familyId !== undefined &&
        lease.owner.familyId === familyId &&
        !liveSibling(lease.owner.runId)),
    // Terminal bypasses keep-warm by definition (ADR-054).
    {
      force: false,
      keepWarmFor: () => false,
      // Dependency expansion reaches past the selection, so the skip has to
      // as well: a live sibling's lease must survive being depended on by a
      // lease that is going away.
      skip: (lease) => liveSibling(lease.owner.runId),
    },
  );
  // Fence every owner this cleanup covered, read back from the store rather
  // than from the result: a lease whose cleanup FAILED appears in neither
  // `released` nor `retained`, and that owner is exactly the one that must not
  // be allowed to acquire again.
  for (const lease of ctx.options.store.snapshot().leases) {
    if (lease.slotId !== slotId) continue;
    if (liveSibling(lease.owner.runId)) continue;
    if (
      lease.owner.runId === ownerRunId ||
      (familyId !== undefined && lease.owner.familyId === familyId)
    ) {
      ctx.fenceOwner(lease.owner.runId, lease.owner.runId !== ownerRunId);
    }
  }
  return result;
}

/**
 * One dependency-ordered release pass with a per-lease keep-warm decision, so
 * a posture that warms one provider and stops another cannot reorder them
 * across two calls (ADR-054). Leases pulled in as dependencies but not named
 * by the caller keep the project's own keep-warm policy.
 */
export async function releaseForPosture(
  ctx: RegistryContext,
  slotId: string,
  dispositions: Array<{ leaseId: string; keepWarm: boolean }>,
): Promise<RuntimeCapabilityReleaseResult> {
  const wanted = new Map(dispositions.map((entry) => [entry.leaseId, entry.keepWarm]));
  return releaseSelected(ctx, slotId, (lease) => wanted.has(lease.id), {
    force: false,
    keepWarmFor: (lease) => wanted.get(lease.id) ?? true,
    // The posture already decided every lease individually. Pulling a
    // dependency in because its parent is going would override a policy that
    // says the dependency stays acquired.
    expandDependencies: false,
  });
}
