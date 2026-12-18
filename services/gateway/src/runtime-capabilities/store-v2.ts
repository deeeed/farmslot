import type {
  RuntimeCapabilityHandoff,
  RuntimeCapabilityLease,
  RuntimeCapabilityLeaseAuthority,
  RuntimeCapabilityWindow,
} from '@farmslot/protocol';

/**
 * ADR-080 B3.2: capability store version 2.
 *
 * The store moves to version 2 before it writes any state a version-1 gateway
 * would silently drop: shared-device windows, handoff records, monotonic
 * physical epochs and lease authority. A version-1 loader throws on anything
 * but version 1, so an older gateway refuses this store instead of forgetting
 * safety state. A store with none of these records stays version 1.
 */
export const RUNTIME_CAPABILITY_STORE_VERSION = 2;

/** The v2-only part of the snapshot. Every field is absent on a v1 store. */
export interface RuntimeCapabilityStoreV2Records {
  windows?: RuntimeCapabilityWindow[];
  handoffs?: RuntimeCapabilityHandoff[];
  /** Monotonic per physical device. Never reset by compaction or reload. */
  deviceEpochs?: Record<string, number>;
}

interface SnapshotLike extends RuntimeCapabilityStoreV2Records {
  leases: RuntimeCapabilityLease[];
}

export function hasV2Records(snapshot: SnapshotLike): boolean {
  return (
    Boolean(snapshot.windows?.length) ||
    Boolean(snapshot.handoffs?.length) ||
    Object.keys(snapshot.deviceEpochs ?? {}).length > 0 ||
    snapshot.leases.some((lease) => lease.authority !== undefined)
  );
}

function isAuthority(value: unknown): value is RuntimeCapabilityLeaseAuthority {
  if (!value || typeof value !== 'object') return false;
  const authority = value as Record<string, unknown>;
  if (authority.kind === 'legacy-unattributed') return typeof authority.adoptedAt === 'string';
  return (
    authority.kind === 'principal' &&
    typeof authority.principalId === 'string' &&
    Number.isSafeInteger(authority.principalGeneration) &&
    (authority.principalGeneration as number) >= 0
  );
}

function isWindow(value: unknown): value is RuntimeCapabilityWindow {
  if (!value || typeof value !== 'object') return false;
  const window = value as Partial<RuntimeCapabilityWindow>;
  return (
    typeof window.id === 'string' &&
    typeof window.physicalId === 'string' &&
    typeof window.slotId === 'string' &&
    Number.isSafeInteger(window.slotEpoch) &&
    Number.isSafeInteger(window.handoffEpoch) &&
    Array.isArray(window.leaseIds) &&
    typeof window.state === 'string' &&
    isAuthority(window.authority)
  );
}

function isHandoff(value: unknown): value is RuntimeCapabilityHandoff {
  if (!value || typeof value !== 'object') return false;
  const handoff = value as Partial<RuntimeCapabilityHandoff>;
  return (
    typeof handoff.id === 'string' &&
    typeof handoff.physicalId === 'string' &&
    Number.isSafeInteger(handoff.epoch) &&
    typeof handoff.state === 'string'
  );
}

/**
 * Validated decoder for the v2-only fields. A v1 store carrying any of them was
 * not written by this contract and is refused, as is a malformed record.
 */
export function decodeV2Records(version: number, candidate: SnapshotLike): string | null {
  // Typed `unknown`: these came off disk and are only trusted once they pass.
  const windows: unknown = candidate.windows;
  const handoffs: unknown = candidate.handoffs;
  const epochs: unknown = candidate.deviceEpochs;
  if (version === 1) {
    const extra = ['windows', 'handoffs', 'deviceEpochs'].filter((key) => key in candidate);
    return extra.length ? `version 1 store carries v2 field(s): ${extra.join(', ')}` : null;
  }
  if (windows !== undefined && !(Array.isArray(windows) && windows.every(isWindow))) {
    return 'windows do not match the version 2 contract';
  }
  if (handoffs !== undefined && !(Array.isArray(handoffs) && handoffs.every(isHandoff))) {
    return 'handoffs do not match the version 2 contract';
  }
  if (
    epochs !== undefined &&
    (!epochs ||
      typeof epochs !== 'object' ||
      Object.values(epochs).some((epoch) => !Number.isSafeInteger(epoch) || epoch < 0))
  ) {
    return 'deviceEpochs do not match the version 2 contract';
  }
  if (
    candidate.leases.some((lease) => lease.authority !== undefined && !isAuthority(lease.authority))
  ) {
    return 'a lease authority does not match the version 2 contract';
  }
  return null;
}

/**
 * Adopt every live lease of a version-1 store as `legacy-unattributed`.
 *
 * A distinct authority KIND, not a principal id, so no current or future
 * principal (including one literally named `legacy`) can ever match it. The
 * run engine keeps acting for the run owner; only an admin can act on it out of
 * band.
 */
export function adoptLegacyAuthority(
  leases: RuntimeCapabilityLease[],
  adoptedAt: string,
  isLive: (lease: RuntimeCapabilityLease) => boolean,
): RuntimeCapabilityLease[] {
  return leases.map((lease) =>
    lease.authority || !isLive(lease)
      ? lease
      : { ...lease, authority: { kind: 'legacy-unattributed', adoptedAt } },
  );
}

/** Keep only what safety still needs: open windows, the latest handoff per device, every epoch. */
export function compactV2Records(
  records: RuntimeCapabilityStoreV2Records,
): RuntimeCapabilityStoreV2Records {
  const windows = (records.windows ?? []).filter((window) => window.state !== 'closed');
  const latest = new Map<string, RuntimeCapabilityHandoff>();
  for (const handoff of records.handoffs ?? []) {
    const current = latest.get(handoff.physicalId);
    if (!current || handoff.epoch >= current.epoch) latest.set(handoff.physicalId, handoff);
  }
  const handoffs = [...latest.values()].sort((left, right) =>
    left.physicalId.localeCompare(right.physicalId),
  );
  const epochs = records.deviceEpochs ?? {};
  return {
    ...(windows.length ? { windows } : {}),
    ...(handoffs.length ? { handoffs } : {}),
    ...(Object.keys(epochs).length ? { deviceEpochs: { ...epochs } } : {}),
  };
}

export type DowngradeResult<T> = { ok: true; snapshot: T } | { ok: false; blocking: string[] };

/**
 * `doctor capability-store --downgrade`: rewrite version 1 only when nothing a
 * version-1 gateway would forget is still live. There is no force flag.
 */
export function downgradeBlockers(snapshot: SnapshotLike): string[] {
  const blocking: string[] = [];
  for (const window of snapshot.windows ?? []) {
    if (window.state !== 'closed') blocking.push(`window ${window.id} is ${window.state}`);
  }
  for (const handoff of snapshot.handoffs ?? []) {
    if (handoff.state !== 'clean') {
      blocking.push(`handoff ${handoff.id} on ${handoff.physicalId} is ${handoff.state}`);
    }
  }
  for (const lease of snapshot.leases) {
    if (lease.authority?.kind === 'principal' && lease.state !== 'released') {
      blocking.push(`lease ${lease.id} carries principal authority`);
    }
  }
  return blocking;
}
