// ADR-080 Part A: Read-only projection for `runtime.capability.claims` across slots and machines.
import {
  type NormalizedRuntimeCapabilityClaimsParams,
  type RuntimeCapabilityClaimEntry,
  type RuntimeCapabilityClaimOwnerView,
  runtimeCapabilityClaimScope,
  type RuntimeCapabilityClaimsResult,
  type RuntimeCapabilityClaimWaiterView,
  type RuntimeCapabilityLease,
  widerRuntimeCapabilityClaimScope,
} from '@farmslot/protocol';

import type { RuntimeCapabilityStoreSnapshot } from '../store.js';

import { claimQueueOrder, holdsClaim, scopedWaitOf } from './lease-predicates.js';

export interface CapabilityClaimsPrincipalContext {
  /** Principals whose owner details may be shown unredacted to the caller. */
  ownedPrincipalIds?: ReadonlySet<string>;
  /** Resolve the owning principal id for a run id (from the in-memory run store). */
  runPrincipalId?: (runId: string) => string | undefined;
  /** Resolve the display label for a run id (e.g. ticket/title). */
  runLabel?: (runId: string) => string | undefined;
  /** Resolve the machine id for a slot id (from fleet status cache). */
  slotMachine?: (slotId: string) => string | undefined;
}

interface ClaimGroup {
  claimId: string;
  label: string;
  scope: ReturnType<typeof runtimeCapabilityClaimScope>;
  machine?: string;
  capabilityId: string;
  holderLease?: RuntimeCapabilityLease;
  waiterLeases: RuntimeCapabilityLease[];
  manual: boolean;
}

function isForeignOwner(
  ownerPrincipalId: string | undefined,
  ownedPrincipalIds: ReadonlySet<string> | undefined,
): boolean {
  if (!ownedPrincipalIds || !ownerPrincipalId) return false;
  return !ownedPrincipalIds.has(ownerPrincipalId);
}

function buildOwnerView(
  lease: RuntimeCapabilityLease,
  ctx: CapabilityClaimsPrincipalContext,
): RuntimeCapabilityClaimOwnerView {
  const runId = lease.owner.runId;
  const principalId = ctx.runPrincipalId?.(runId);
  if (isForeignOwner(principalId, ctx.ownedPrincipalIds)) {
    return { redacted: true, kind: 'run', label: 'another principal' };
  }
  const label = ctx.runLabel?.(runId) ?? `run:${runId.slice(0, 8)}`;
  return {
    redacted: false,
    kind: 'run',
    rowKey: `run:${runId}`,
    label,
    slotId: lease.slotId,
    runId,
  };
}

function claimStateForHolder(
  lease: RuntimeCapabilityLease | undefined,
): RuntimeCapabilityClaimEntry['state'] {
  if (!lease) return 'acquiring';
  if (lease.state === 'error') return 'error';
  if (lease.state === 'releasing') return 'releasing';
  if (lease.state === 'acquiring') return 'acquiring';
  if (lease.state === 'released' && (lease.keepWarmUntil || lease.providerCleanupDeferred)) {
    return 'warm';
  }
  return 'acquired';
}

function claimGroupKey(claimId: string, scope: string, slotId: string, machine?: string): string {
  if (scope === 'fleet') return `fleet:${claimId}`;
  if (scope === 'machine') return `machine:${machine ?? 'unknown'}:${claimId}`;
  return `slot:${slotId}:${claimId}`;
}

function decodeClaimsCursor(cursor: string | undefined): number {
  if (!cursor) return 0;
  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8');
    const parsed = JSON.parse(raw) as { o?: unknown };
    if (typeof parsed.o === 'number' && Number.isInteger(parsed.o) && parsed.o >= 0) {
      return parsed.o;
    }
    return -1;
  } catch {
    return -1;
  }
}

function encodeClaimsCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ o: offset }), 'utf8').toString('base64url');
}

function collectClaimGroups(
  snapshot: RuntimeCapabilityStoreSnapshot,
  ctx: CapabilityClaimsPrincipalContext,
): Map<string, ClaimGroup> {
  const groups = new Map<string, ClaimGroup>();

  for (const lease of snapshot.leases) {
    if (!holdsClaim(lease)) continue;
    const machine = lease.machine ?? ctx.slotMachine?.(lease.slotId);
    const claims =
      lease.claims && lease.claims.length > 0
        ? lease.claims
        : [{ id: `${lease.slotId}:${lease.capabilityId}`, scope: 'slot' as const }];
    for (const claim of claims) {
      const scope = runtimeCapabilityClaimScope(claim);
      const key = claimGroupKey(claim.id, scope, lease.slotId, machine);
      const existing = groups.get(key);
      if (!existing) {
        groups.set(key, {
          claimId: claim.id,
          label: claim.id,
          scope,
          ...(machine ? { machine } : {}),
          capabilityId: lease.capabilityId,
          holderLease: lease,
          waiterLeases: [],
          manual: false,
        });
      } else {
        existing.scope = widerRuntimeCapabilityClaimScope(existing.scope, scope);
        if (!existing.holderLease) existing.holderLease = lease;
      }
    }
  }

  const waitedClaimIds = new Set<string>();
  for (const lease of snapshot.leases) {
    const wait = scopedWaitOf(lease);
    if (wait) waitedClaimIds.add(wait.claimId);
  }
  for (const claimId of [...waitedClaimIds].sort()) {
    const ordered = claimQueueOrder(snapshot.leases, claimId);
    for (const waiter of ordered) {
      const wait = scopedWaitOf(waiter);
      if (!wait) continue;
      const machine = waiter.machine ?? ctx.slotMachine?.(waiter.slotId);
      const key = claimGroupKey(claimId, wait.scope, waiter.slotId, machine);
      let group =
        groups.get(key) ?? [...groups.values()].find((candidate) => candidate.claimId === claimId);
      if (!group) {
        group = {
          claimId,
          label: claimId,
          scope: wait.scope,
          ...(machine ? { machine } : {}),
          capabilityId: waiter.capabilityId,
          waiterLeases: [],
          manual: false,
        };
        groups.set(key, group);
      }
      group.waiterLeases.push(waiter);
    }
  }

  return groups;
}

export function buildRuntimeCapabilityClaims(
  snapshot: RuntimeCapabilityStoreSnapshot,
  params: NormalizedRuntimeCapabilityClaimsParams,
  ctx: CapabilityClaimsPrincipalContext = {},
): RuntimeCapabilityClaimsResult | { invalidCursor: true } {
  const offset = decodeClaimsCursor(params.cursor);
  if (offset < 0) return { invalidCursor: true };

  const groups = collectClaimGroups(snapshot, ctx);
  const allEntries: RuntimeCapabilityClaimEntry[] = [];

  for (const group of groups.values()) {
    if (params.machine && group.machine !== params.machine) continue;
    const holder = group.holderLease ? buildOwnerView(group.holderLease, ctx) : undefined;
    const totalWaiters = group.waiterLeases.length;
    const slicedWaiters = group.waiterLeases.slice(0, params.waitersPerClaim);
    const waiters: RuntimeCapabilityClaimWaiterView[] = slicedWaiters.map((lease, idx) => {
      const owner = buildOwnerView(lease, ctx);
      const wait = scopedWaitOf(lease);
      return {
        position: idx + 1,
        leaseId: lease.id,
        ...(owner.redacted ? {} : { slotId: lease.slotId }),
        capabilityId: lease.capabilityId,
        enqueuedAt: wait?.enqueuedAt ?? lease.updatedAt,
        owner,
      };
    });
    const since =
      group.holderLease?.acquiredAt ??
      group.holderLease?.updatedAt ??
      group.waiterLeases[0]?.updatedAt ??
      new Date(0).toISOString();

    allEntries.push({
      claimId: group.claimId,
      label: group.label,
      scope: group.scope,
      ...(group.machine ? { machine: group.machine } : {}),
      capabilityId: group.capabilityId,
      state: claimStateForHolder(group.holderLease),
      manual: group.manual,
      since,
      ...(holder ? { holder } : {}),
      waiters,
      totalWaiters,
      waitersTruncated: totalWaiters > slicedWaiters.length,
    });
  }

  allEntries.sort((left, right) => {
    const waiterDiff = right.totalWaiters - left.totalWaiters;
    if (waiterDiff !== 0) return waiterDiff;
    return left.claimId.localeCompare(right.claimId);
  });

  const page = allEntries.slice(offset, offset + params.limit);
  const nextOffset = offset + page.length;
  return {
    claims: page,
    ...(nextOffset < allEntries.length ? { nextCursor: encodeClaimsCursor(nextOffset) } : {}),
    total: allEntries.length,
    generatedAt: new Date().toISOString(),
  };
}
