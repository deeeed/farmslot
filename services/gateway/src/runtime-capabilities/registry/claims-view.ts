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

import { holdsClaim, scopedWaitOf } from './lease-predicates.js';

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

export interface RuntimeCapabilityClaimGroup {
  claimKey: string;
  claimId: string;
  label: string;
  scope: ReturnType<typeof runtimeCapabilityClaimScope>;
  machine?: string;
  capabilityId: string;
  holderLeases: RuntimeCapabilityLease[];
  waiterLeases: RuntimeCapabilityLease[];
  manual: boolean;
}

export interface RuntimeCapabilityClaimIndex {
  groups: Map<string, RuntimeCapabilityClaimGroup>;
  waiterPositionByLeaseId: Map<string, number>;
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

function compareQueuedLeases(left: RuntimeCapabilityLease, right: RuntimeCapabilityLease): number {
  const leftAt = scopedWaitOf(left)?.enqueuedAt ?? '';
  const rightAt = scopedWaitOf(right)?.enqueuedAt ?? '';
  return leftAt.localeCompare(rightAt) || left.id.localeCompare(right.id);
}

/** Single-pass claim & FIFO queue index shared by `runtime.capability.claims` and `#sessions` rows. */
export function indexRuntimeCapabilityClaims(
  leases: readonly RuntimeCapabilityLease[],
  slotMachine?: (slotId: string) => string | undefined,
): RuntimeCapabilityClaimIndex {
  const groups = new Map<string, RuntimeCapabilityClaimGroup>();
  const groupByClaimId = new Map<string, RuntimeCapabilityClaimGroup>();
  const waitersByClaimId = new Map<string, RuntimeCapabilityLease[]>();

  for (const lease of leases) {
    const wait = scopedWaitOf(lease);
    if (wait) {
      const list = waitersByClaimId.get(wait.claimId) ?? [];
      list.push(lease);
      waitersByClaimId.set(wait.claimId, list);
    }
    if (!holdsClaim(lease)) continue;
    const machine = lease.machine ?? slotMachine?.(lease.slotId);
    const claims =
      lease.claims && lease.claims.length > 0
        ? lease.claims
        : [{ id: `${lease.slotId}:${lease.capabilityId}`, scope: 'slot' as const }];
    for (const claim of claims) {
      const scope = runtimeCapabilityClaimScope(claim);
      const key = claimGroupKey(claim.id, scope, lease.slotId, machine);
      const existing = groups.get(key);
      if (!existing) {
        const group: RuntimeCapabilityClaimGroup = {
          claimKey: key,
          claimId: claim.id,
          label: claim.id,
          scope,
          ...(machine ? { machine } : {}),
          capabilityId: lease.capabilityId,
          holderLeases: [lease],
          waiterLeases: [],
          manual: false,
        };
        groups.set(key, group);
        if (!groupByClaimId.has(claim.id)) groupByClaimId.set(claim.id, group);
      } else {
        existing.scope = widerRuntimeCapabilityClaimScope(existing.scope, scope);
        if (!existing.holderLeases.some((entry) => entry.id === lease.id)) {
          existing.holderLeases.push(lease);
        }
      }
    }
  }

  const waiterPositionByLeaseId = new Map<string, number>();
  for (const [claimId, queued] of waitersByClaimId.entries()) {
    queued.sort(compareQueuedLeases);
    for (let idx = 0; idx < queued.length; idx++) {
      const waiter = queued[idx];
      waiterPositionByLeaseId.set(waiter.id, idx + 1);
      const wait = scopedWaitOf(waiter);
      if (!wait) continue;
      const machine = waiter.machine ?? slotMachine?.(waiter.slotId);
      const key = claimGroupKey(claimId, wait.scope, waiter.slotId, machine);
      let group = groups.get(key) ?? groupByClaimId.get(claimId);
      if (!group) {
        group = {
          claimKey: key,
          claimId,
          label: claimId,
          scope: wait.scope,
          ...(machine ? { machine } : {}),
          capabilityId: waiter.capabilityId,
          holderLeases: [],
          waiterLeases: [],
          manual: false,
        };
        groups.set(key, group);
        groupByClaimId.set(claimId, group);
      }
      group.waiterLeases.push(waiter);
    }
  }

  return { groups, waiterPositionByLeaseId };
}

export function buildRuntimeCapabilityClaims(
  snapshot: RuntimeCapabilityStoreSnapshot,
  params: NormalizedRuntimeCapabilityClaimsParams,
  ctx: CapabilityClaimsPrincipalContext = {},
): RuntimeCapabilityClaimsResult | { invalidCursor: true } {
  const offset = decodeClaimsCursor(params.cursor);
  if (offset < 0) return { invalidCursor: true };

  const { groups, waiterPositionByLeaseId } = indexRuntimeCapabilityClaims(
    snapshot.leases,
    ctx.slotMachine,
  );
  const allEntries: RuntimeCapabilityClaimEntry[] = [];

  for (const group of groups.values()) {
    if (params.machine && group.machine !== params.machine) continue;
    const holders = group.holderLeases.map((lease) => buildOwnerView(lease, ctx));
    const primaryLease = group.holderLeases[0];
    const holder = holders[0];
    const totalWaiters = group.waiterLeases.length;
    const slicedWaiters = group.waiterLeases.slice(0, params.waitersPerClaim);
    const waiters: RuntimeCapabilityClaimWaiterView[] = slicedWaiters.map((lease, idx) => {
      const owner = buildOwnerView(lease, ctx);
      const wait = scopedWaitOf(lease);
      return {
        position: waiterPositionByLeaseId.get(lease.id) ?? idx + 1,
        leaseId: lease.id,
        ...(owner.redacted ? {} : { slotId: lease.slotId }),
        capabilityId: lease.capabilityId,
        enqueuedAt: wait?.enqueuedAt ?? lease.updatedAt,
        owner,
      };
    });
    const since =
      primaryLease?.acquiredAt ??
      primaryLease?.updatedAt ??
      group.waiterLeases[0]?.updatedAt ??
      new Date(0).toISOString();

    allEntries.push({
      claimKey: group.claimKey,
      claimId: group.claimId,
      label: group.label,
      scope: group.scope,
      ...(group.machine ? { machine: group.machine } : {}),
      capabilityId: group.capabilityId,
      state: claimStateForHolder(primaryLease),
      manual: group.manual,
      since,
      ...(holder ? { holder } : {}),
      holders,
      waiters,
      totalWaiters,
      waitersTruncated: totalWaiters > slicedWaiters.length,
    });
  }

  allEntries.sort((left, right) => {
    const waiterDiff = right.totalWaiters - left.totalWaiters;
    if (waiterDiff !== 0) return waiterDiff;
    return left.claimId.localeCompare(right.claimId) || left.claimKey.localeCompare(right.claimKey);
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
