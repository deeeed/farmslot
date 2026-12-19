import type { RuntimeCapabilityLease } from '@farmslot/protocol';

import { stableJson } from '../parameters.js';
import { closeFreedSharedWindows } from '../shared-devices/registry-hooks.js';
import type { RuntimeCapabilityStoreSnapshot } from '../store.js';

import { drainFreedClaims } from './claim-drain.js';
import type { RegistryContext } from './core.js';
import type { DeviceLock } from './device-locks.js';
import { holdsClaim, releaseOrder } from './lease-predicates.js';
import type { RuntimeCapabilityCatalogContext, WarmSweepSummary } from './types.js';

/**
 * Shared leases describe one physical provider. Its dependency graph is the
 * union of all lease references, so a dependency never stops between two
 * records of the same still-running parent.
 */
function providerKey(lease: RuntimeCapabilityLease): string {
  return stableJson([lease.slotId, lease.capabilityId, lease.provenance.digest, lease.parameters]);
}

function buildSweepOrder(
  snapshot: RuntimeCapabilityStoreSnapshot,
  selected: readonly RuntimeCapabilityLease[],
  selectedIds: ReadonlySet<string>,
): {
  byId: Map<string, RuntimeCapabilityLease>;
  groups: Map<string, RuntimeCapabilityLease[]>;
  order: RuntimeCapabilityLease[];
} {
  const byId = new Map(snapshot.leases.map((lease) => [lease.id, lease]));
  const groups = new Map<string, RuntimeCapabilityLease[]>();
  for (const lease of snapshot.leases) {
    if (!holdsClaim(lease) && !selectedIds.has(lease.id)) continue;
    const key = providerKey(lease);
    groups.set(key, [...(groups.get(key) ?? []), lease]);
  }
  const nodes = [...groups].map(([id, records]) => ({
    ...records[0],
    id,
    dependencyLeaseIds: [
      ...new Set(
        records.flatMap((lease) =>
          lease.dependencyLeaseIds.flatMap((dependencyId) => {
            const dependency = byId.get(dependencyId);
            return dependency ? [providerKey(dependency)] : [];
          }),
        ),
      ),
    ].filter((dependencyId) => dependencyId !== id),
  }));
  const wanted = new Set(selected.map(providerKey));
  const order = releaseOrder(
    { ...snapshot, leases: nodes },
    nodes.filter((node) => wanted.has(node.id)),
  ).filter((node) => wanted.has(node.id));
  return { byId, groups, order };
}

function failWarmGroup(
  ctx: RegistryContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  retiring: readonly RuntimeCapabilityLease[],
  summary: WarmSweepSummary,
  reason: string,
  kind: 'recovery-rejected' | 'cleanup-failed',
  unreachable = false,
): void {
  for (const lease of retiring) {
    lease.keepWarmUntil = undefined;
    lease.state = 'error';
    lease.cleanupFailure = reason;
    lease.cleanupUnreachable = unreachable ? reason : undefined;
    lease.updatedAt = ctx.timestamp();
    summary.failures.push({ leaseId: lease.id, capabilityId: lease.capabilityId, reason });
    ctx.recordEvent(snapshot, {
      kind,
      slotId: lease.slotId,
      capabilityId: lease.capabilityId,
      leaseId: lease.id,
      owner: lease.owner,
      detail: reason,
    });
  }
}

async function sweepProviderGroup(
  ctx: RegistryContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  node: RuntimeCapabilityLease,
  records: readonly RuntimeCapabilityLease[],
  byId: ReadonlyMap<string, RuntimeCapabilityLease>,
  selectedIds: ReadonlySet<string>,
  summary: WarmSweepSummary,
  freed: RuntimeCapabilityLease[],
): Promise<void> {
  const retiring = records.filter((lease) => selectedIds.has(lease.id));
  if (records.some((lease) => !selectedIds.has(lease.id) && holdsClaim(lease))) {
    summary.stillHeld.push(...retiring.map((lease) => structuredClone(lease)));
    return;
  }
  const required = snapshot.leases.some(
    (parent) =>
      providerKey(parent) !== node.id &&
      holdsClaim(parent) &&
      parent.dependencyLeaseIds.some((id) => {
        const dependency = byId.get(id);
        return dependency && providerKey(dependency) === node.id;
      }),
  );
  if (required) {
    summary.deferred.push(...retiring.map((lease) => structuredClone(lease)));
    return;
  }
  let catalog: RuntimeCapabilityCatalogContext;
  try {
    catalog = await ctx.options.catalogForSlot(node.slotId);
  } catch (error) {
    failWarmGroup(
      ctx,
      snapshot,
      retiring,
      summary,
      `Project capability catalog unavailable during keep-warm cleanup; cleanup refused: ${error instanceof Error ? error.message : String(error)}`,
      'recovery-rejected',
    );
    return;
  }
  const entry = catalog.capabilities.find((capability) => capability.id === node.capabilityId);
  if (!entry || entry.provenance.digest !== node.provenance.digest) {
    failWarmGroup(
      ctx,
      snapshot,
      retiring,
      summary,
      'Expired keep-warm provider no longer matches the project catalog; cleanup refused',
      'recovery-rejected',
    );
    return;
  }
  const cleanup = await ctx.releaseProvider(node, entry);
  if (!cleanup.ok) {
    failWarmGroup(
      ctx,
      snapshot,
      retiring,
      summary,
      cleanup.detail ?? 'expired keep-warm cleanup failed',
      'cleanup-failed',
      cleanup.unavailable === true,
    );
    return;
  }
  for (const lease of retiring) {
    lease.state = 'released';
    lease.cleanupFailure = undefined;
    lease.cleanupUnreachable = undefined;
    lease.releasedAt = ctx.timestamp();
    lease.referenceCount = 0;
    lease.wait = undefined;
    lease.keepWarmUntil = undefined;
    lease.providerCleanupDeferred = undefined;
    lease.updatedAt = ctx.timestamp();
    summary.released.push(structuredClone(lease));
    freed.push(lease);
    ctx.recordEvent(snapshot, {
      kind: 'released',
      slotId: lease.slotId,
      capabilityId: lease.capabilityId,
      leaseId: lease.id,
      owner: lease.owner,
      detail: 'retained provider released',
    });
  }
  for (const effect of entry.releaseEffects) {
    if (!summary.effects.includes(effect)) summary.effects.push(effect);
  }
}

/**
 * One locked pass over the selected leases, leaving out those on a device an install holds: they
 * come back as `waiting`, so no other device waits with them.
 */
export async function sweepUnlockedProviders(
  ctx: RegistryContext,
  select: (lease: RuntimeCapabilityLease) => boolean,
): Promise<{ summary: WarmSweepSummary; waiting?: { lock: DeviceLock; leaseIds: Set<string> } }> {
  return ctx.mutate(async () => {
    const summary: WarmSweepSummary = {
      selected: [],
      deferred: [],
      released: [],
      stillHeld: [],
      failures: [],
      effects: [],
    };
    const snapshot = ctx.options.store.copyForWrite();
    const wanted = snapshot.leases.filter(
      (lease) =>
        (lease.state === 'released' ||
          (lease.state === 'error' && Boolean(lease.cleanupFailure))) &&
        select(lease),
    );
    const wantedIds = new Set(wanted.map((lease) => lease.id));
    const lock = ctx.deviceLocks.underLeases(snapshot, (id) => wantedIds.has(id));
    const onLocked = new Set(
      wanted
        .filter((lease) => ctx.deviceLocks.underLeases(snapshot, (id) => id === lease.id))
        .map((lease) => lease.id),
    );
    const waiting = lock && { lock, leaseIds: onLocked };
    const selected = wanted.filter((lease) => !onLocked.has(lease.id));
    summary.selected = selected.map((lease) => structuredClone(lease));
    const selectedIds = new Set(selected.map((lease) => lease.id));
    const { byId, groups, order } = buildSweepOrder(snapshot, selected, selectedIds);
    const freed: RuntimeCapabilityLease[] = [];
    for (const node of order) {
      await sweepProviderGroup(
        ctx,
        snapshot,
        node,
        groups.get(node.id)!,
        byId,
        selectedIds,
        summary,
        freed,
      );
    }
    await closeFreedSharedWindows(
      ctx,
      snapshot,
      freed,
      async (slotId) => (await ctx.options.catalogForSlot(slotId)).sharedDevice,
    );
    drainFreedClaims(ctx, snapshot, freed);
    await ctx.persist(snapshot);
    return { summary, ...(waiting ? { waiting } : {}) };
  });
}

export async function sweepWarmProviders(
  ctx: RegistryContext,
  select: (lease: RuntimeCapabilityLease) => boolean,
): Promise<WarmSweepSummary> {
  const { summary, waiting } = await sweepUnlockedProviders(ctx, select);
  if (!waiting) return summary;
  await waiting.lock.freed;
  const rest = await sweepWarmProviders(
    ctx,
    (lease) => waiting.leaseIds.has(lease.id) && select(lease),
  );
  return {
    selected: [...summary.selected, ...rest.selected],
    deferred: [...summary.deferred, ...rest.deferred],
    released: [...summary.released, ...rest.released],
    stillHeld: [...summary.stillHeld, ...rest.stillHeld],
    failures: [...summary.failures, ...rest.failures],
    effects: [...new Set([...summary.effects, ...rest.effects])],
  };
}

/**
 * Stop providers that a released lease is still keeping warm, whatever their
 * deadline. A `terminal` posture must bypass keep-warm (ADR-054), and by then
 * the lease is already released, so the normal release path cannot see it.
 */
export async function stopWarmProviders(
  ctx: RegistryContext,
  slotId: string,
  capabilityIds?: string[],
  ownerRunId?: string,
): Promise<WarmSweepSummary> {
  const wanted = capabilityIds ? new Set(capabilityIds) : null;
  return sweepWarmProviders(
    ctx,
    (lease) =>
      lease.slotId === slotId &&
      (ownerRunId === undefined || lease.owner.runId === ownerRunId) &&
      (lease.keepWarmUntil !== undefined ||
        lease.providerCleanupDeferred !== undefined ||
        (lease.state === 'error' && Boolean(lease.cleanupFailure))) &&
      (!wanted || wanted.has(lease.capabilityId)),
  );
}

/**
 * Retry, on these slots, the cleanups whose release action could not reach
 * the slot's node.
 *
 * A failed cleanup is durable and blocks every acquire, the owner's included,
 * but nothing else retries it once the owner is no longer fenced. Called when
 * a slot's node reconnects: a gateway restart reconciles leases before remote
 * nodes are back, so their release action throws "Resource node … is
 * disconnected" (TAT-4145 run bda11b1a on macpro-mmt-1). Only such failures
 * are retried. A lease that recovery refused to clean up (catalog unreadable,
 * provenance changed, ambiguous ownership) may belong to a live run, and
 * stays for an operator. The warm sweep keeps its guards: a provider another
 * holder or a dependent still needs is left alone.
 */
export async function retryFailedCleanup(
  ctx: RegistryContext,
  slotIds: string[],
): Promise<WarmSweepSummary> {
  const wanted = new Set(slotIds);
  return sweepWarmProviders(
    ctx,
    (lease) =>
      wanted.has(lease.slotId) &&
      lease.state === 'error' &&
      lease.cleanupFailure !== undefined &&
      lease.cleanupFailure === lease.cleanupUnreachable,
  );
}

export async function cleanupExpiredWarmProviders(
  ctx: RegistryContext,
  slotIds?: string[],
): Promise<WarmSweepSummary> {
  const nowMs = ctx.now().getTime();
  return sweepWarmProviders(
    ctx,
    (lease) =>
      lease.keepWarmUntil !== undefined &&
      Date.parse(lease.keepWarmUntil) <= nowMs &&
      (!slotIds || slotIds.includes(lease.slotId)),
  );
}
