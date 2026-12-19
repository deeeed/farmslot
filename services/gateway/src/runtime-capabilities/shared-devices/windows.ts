import {
  type IsolationBinding,
  type RuntimeCapabilityHandoff,
  type RuntimeCapabilityLeaseAuthority,
  type RuntimeCapabilityLeaseOwner,
  type RuntimeCapabilityWindow,
  SharedDeviceRefusal,
  type SharedDeviceWindowState,
  type SlotSharedDevice,
} from '@farmslot/protocol';

import type { RuntimeCapabilityStoreSnapshot } from '../store.js';

/**
 * ADR-080 B3.3 / B5.2: windows and handoff records, as pure edits of a store
 * draft. The caller persists, and holds either the registry mutex or, for an
 * install in a controlled window, that device's own lock. Under a device lock
 * only the device's own records are kept, so nothing here edits a lease.
 *
 * Lean V1 rules:
 * - a window names exactly ONE shared device;
 * - an owner with any open window may not open another (no hold-and-wait);
 * - a device is never admitted while its latest handoff is quarantined or a
 *   cleanup is still running;
 * - the physical epoch only grows, and every leg is bound to its own epoch.
 */

const OPEN_STATES = new Set<SharedDeviceWindowState>([
  'reserved',
  'installing',
  'ready',
  'closing',
]);

export function isOpenWindow(window: RuntimeCapabilityWindow): boolean {
  return OPEN_STATES.has(window.state);
}

export function openWindows(snapshot: RuntimeCapabilityStoreSnapshot): RuntimeCapabilityWindow[] {
  return (snapshot.windows ?? []).filter(isOpenWindow);
}

/**
 * ADR-080 B5: windows parking must see closed clean. An open window, and a
 * quarantined one whose device is still quarantined: its cleanup did not prove
 * the run's residue gone, so the slot cannot be recorded parked.
 */
export function heldSharedWindowIds(
  snapshot: RuntimeCapabilityStoreSnapshot,
  runId: string,
): string[] {
  return (snapshot.windows ?? [])
    .filter(
      (window) =>
        window.owner.runId === runId &&
        (isOpenWindow(window) ||
          (window.state === 'quarantined' && isDeviceQuarantined(snapshot, window.physicalId))),
    )
    .map((window) => window.id);
}

export function windowById(
  snapshot: RuntimeCapabilityStoreSnapshot,
  windowId: string,
): RuntimeCapabilityWindow | undefined {
  return snapshot.windows?.find((window) => window.id === windowId);
}

export function windowForLease(
  snapshot: RuntimeCapabilityStoreSnapshot,
  leaseId: string,
): RuntimeCapabilityWindow | undefined {
  return openWindows(snapshot).find((window) => window.leaseIds.includes(leaseId));
}

export function latestHandoff(
  snapshot: RuntimeCapabilityStoreSnapshot,
  physicalId: string,
): RuntimeCapabilityHandoff | undefined {
  let latest: RuntimeCapabilityHandoff | undefined;
  for (const handoff of snapshot.handoffs ?? []) {
    if (handoff.physicalId === physicalId && (!latest || handoff.epoch >= latest.epoch)) {
      latest = handoff;
    }
  }
  return latest;
}

export function isDeviceQuarantined(
  snapshot: RuntimeCapabilityStoreSnapshot,
  physicalId: string,
): boolean {
  return latestHandoff(snapshot, physicalId)?.state === 'quarantined';
}

/**
 * Whether a drain may grant this claim now. A shared device is granted only
 * when no window holds it and its latest handoff (if any) ended `clean`: never
 * into quarantine, a running cleanup or a half-finished admission.
 */
export function sharedDeviceGrantBlocked(
  snapshot: RuntimeCapabilityStoreSnapshot,
  claimId: string,
): boolean {
  if (openWindows(snapshot).some((window) => window.physicalId === claimId)) return true;
  const handoff = latestHandoff(snapshot, claimId);
  return handoff !== undefined && handoff.state !== 'clean';
}

function nextEpoch(snapshot: RuntimeCapabilityStoreSnapshot, physicalId: string): number {
  snapshot.deviceEpochs ??= {};
  const epoch = (snapshot.deviceEpochs[physicalId] ?? 0) + 1;
  snapshot.deviceEpochs[physicalId] = epoch;
  return epoch;
}

export interface OpenWindowInput {
  id: string;
  owner: RuntimeCapabilityLeaseOwner;
  slotId: string;
  slotEpoch: number;
  device: SlotSharedDevice;
  authority: RuntimeCapabilityLeaseAuthority;
  leaseId: string;
  metroPort?: number;
  policyId: string;
  policyDigest: string;
  /** The run is parking (B6.3): no device admission until restore. */
  parking: boolean;
  now: string;
}

/**
 * Open (or rejoin) the owner's window on one device.
 *
 * Returns the window plus the incoming handoff it must complete before
 * `ready`. Rejoining the owner's own open window on the same device and slot
 * only adds the lease: no second admission, no new epoch.
 */
export function openSharedDeviceWindow(
  snapshot: RuntimeCapabilityStoreSnapshot,
  input: OpenWindowInput,
): { window: RuntimeCapabilityWindow; handoff: RuntimeCapabilityHandoff; rejoined: boolean } {
  if (input.parking) {
    throw new SharedDeviceRefusal('run-parking', `run ${input.owner.runId} is parking`);
  }
  const physicalId = input.device.physicalId;
  const mine = openWindows(snapshot).filter((window) => window.owner.runId === input.owner.runId);
  const same = mine.find(
    (window) =>
      window.physicalId === physicalId &&
      window.slotId === input.slotId &&
      window.slotEpoch === input.slotEpoch,
  );
  if (same) {
    if (!same.leaseIds.includes(input.leaseId)) same.leaseIds.push(input.leaseId);
    return { window: same, handoff: latestHandoff(snapshot, physicalId)!, rejoined: true };
  }
  if (mine.length > 0) {
    throw new SharedDeviceRefusal(
      'hold-and-wait-refused',
      `run ${input.owner.runId} already holds window ${mine[0]!.id} on ${mine[0]!.physicalId}; close it before opening another`,
    );
  }
  const previous = latestHandoff(snapshot, physicalId);
  if (previous?.state === 'quarantined') {
    throw new SharedDeviceRefusal('resource-quarantined', `${physicalId} is quarantined`);
  }
  const holder = openWindows(snapshot).find((window) => window.physicalId === physicalId);
  if (holder || (previous && previous.state !== 'clean')) {
    throw new SharedDeviceRefusal(
      'shared-resource-held-elsewhere',
      `${physicalId} is held by another window`,
    );
  }
  const epoch = nextEpoch(snapshot, physicalId);
  const window: RuntimeCapabilityWindow = {
    id: input.id,
    owner: structuredClone(input.owner),
    slotId: input.slotId,
    slotEpoch: input.slotEpoch,
    physicalId,
    sharedId: input.device.sharedId,
    deviceClass: input.device.deviceClass,
    policyId: input.policyId,
    leaseIds: [input.leaseId],
    state: 'reserved',
    authority: structuredClone(input.authority),
    handoffEpoch: epoch,
    ...(input.metroPort ? { metroPort: input.metroPort } : {}),
    openedAt: input.now,
    updatedAt: input.now,
  };
  const binding: IsolationBinding = {
    physicalId,
    epoch,
    windowId: window.id,
    leg: 'incoming',
    policyId: input.policyId,
    policyDigest: input.policyDigest,
  };
  // The outgoing leg of the previous borrower is kept as evidence; the new
  // borrower gets a distinct incoming leg bound to the new epoch.
  const handoff: RuntimeCapabilityHandoff = {
    id: `handoff-${physicalId}-${epoch}`,
    physicalId,
    epoch,
    ...(previous?.fromWindowId ? { fromWindowId: previous.fromWindowId } : {}),
    toWindowId: window.id,
    ...(previous?.outgoing ? { outgoing: structuredClone(previous.outgoing) } : {}),
    incoming: { binding, completedSteps: [] },
    state: 'incoming',
    updatedAt: input.now,
  };
  snapshot.windows = [...(snapshot.windows ?? []), window];
  snapshot.handoffs = [...(snapshot.handoffs ?? []), handoff];
  return { window, handoff, rejoined: false };
}

/** Start the outgoing leg for a window whose provider is gone. */
export function beginOutgoing(
  snapshot: RuntimeCapabilityStoreSnapshot,
  window: RuntimeCapabilityWindow,
  policy: { id: string; digest: string },
  now: string,
): RuntimeCapabilityHandoff {
  const epoch = nextEpoch(snapshot, window.physicalId);
  window.state = 'closing';
  window.updatedAt = now;
  const handoff: RuntimeCapabilityHandoff = {
    id: `handoff-${window.physicalId}-${epoch}`,
    physicalId: window.physicalId,
    epoch,
    fromWindowId: window.id,
    outgoing: {
      binding: {
        physicalId: window.physicalId,
        epoch,
        windowId: window.id,
        leg: 'outgoing',
        policyId: policy.id,
        policyDigest: policy.digest,
      },
      completedSteps: [],
    },
    state: 'outgoing',
    updatedAt: now,
  };
  snapshot.handoffs = [...(snapshot.handoffs ?? []), handoff];
  return handoff;
}

/**
 * ADR-081 §4.4 step 5: a person let the device go. The window stays its run's, under a new epoch
 * that carries the incoming receipt it was admitted with, so input and tools bound to the old
 * epoch are stale while the borrower keeps its place in front of every waiter.
 */
export function advanceWindowEpoch(
  snapshot: RuntimeCapabilityStoreSnapshot,
  window: RuntimeCapabilityWindow,
  now: string,
): void {
  const handoff = latestHandoff(snapshot, window.physicalId);
  if (window.state !== 'ready' || handoff?.state !== 'ready' || handoff.toWindowId !== window.id) {
    return;
  }
  const epoch = nextEpoch(snapshot, window.physicalId);
  snapshot.handoffs = [
    ...(snapshot.handoffs ?? []),
    {
      ...structuredClone(handoff),
      id: `handoff-${window.physicalId}-${epoch}`,
      epoch,
      updatedAt: now,
    },
  ];
  window.handoffEpoch = epoch;
  window.updatedAt = now;
}

/** The same window is admitted again after its outgoing leg, under its own new epoch and receipt. */
export function beginReadmission(
  snapshot: RuntimeCapabilityStoreSnapshot,
  window: RuntimeCapabilityWindow,
  policy: { id: string; digest: string },
  now: string,
): RuntimeCapabilityHandoff {
  const outgoing = latestHandoff(snapshot, window.physicalId)?.outgoing;
  const epoch = nextEpoch(snapshot, window.physicalId);
  const handoff: RuntimeCapabilityHandoff = {
    id: `handoff-${window.physicalId}-${epoch}`,
    physicalId: window.physicalId,
    epoch,
    fromWindowId: window.id,
    toWindowId: window.id,
    ...(outgoing ? { outgoing: structuredClone(outgoing) } : {}),
    incoming: {
      binding: {
        physicalId: window.physicalId,
        epoch,
        windowId: window.id,
        leg: 'incoming',
        policyId: policy.id,
        policyDigest: policy.digest,
      },
      completedSteps: [],
    },
    state: 'incoming',
    updatedAt: now,
  };
  window.handoffEpoch = epoch;
  window.updatedAt = now;
  snapshot.handoffs = [...(snapshot.handoffs ?? []), handoff];
  return handoff;
}

export function quarantineHandoff(
  snapshot: RuntimeCapabilityStoreSnapshot,
  handoff: RuntimeCapabilityHandoff,
  reason: string,
  now: string,
): void {
  handoff.state = 'quarantined';
  handoff.quarantine = { reason, at: now };
  handoff.updatedAt = now;
  for (const windowId of [handoff.fromWindowId, handoff.toWindowId]) {
    const window = windowId ? windowById(snapshot, windowId) : undefined;
    if (window && window.state !== 'closed') {
      window.state = 'quarantined';
      window.closeReason = reason;
      window.closedAt = now;
      window.updatedAt = now;
    }
  }
}

export function closeWindow(window: RuntimeCapabilityWindow, reason: string, now: string): void {
  window.state = 'closed';
  window.closeReason = reason;
  window.closedAt = now;
  window.updatedAt = now;
}
