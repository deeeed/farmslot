// Fleet Health at a glance: slot counts, host skew and the pill's label. Pure.
import {
  type FleetHealthSnapshot,
  type FleetNodeHealth,
  SLOT_LIFECYCLE,
  type SlotStatus,
} from '@farmslot/protocol';

type PoolSlot = Pick<SlotStatus, 'machine' | 'lifecycle' | 'enabled' | 'missingFromPool'>;

export interface SlotCounts {
  active: number;
  ready: number;
  total: number;
}

export function countSlots(slots: readonly PoolSlot[], machine?: string): SlotCounts {
  const counts: SlotCounts = { active: 0, ready: 0, total: 0 };
  for (const slot of slots) {
    if (slot.missingFromPool || !slot.enabled || slot.lifecycle === SLOT_LIFECYCLE.disabled)
      continue;
    if (machine !== undefined && slot.machine !== machine) continue;
    counts.total += 1;
    if (slot.lifecycle === SLOT_LIFECYCLE.ready) counts.ready += 1;
    if (slot.lifecycle === SLOT_LIFECYCLE.busy) counts.active += 1;
  }
  return counts;
}

/** How a node differs from the rest of the fleet: an old build, or tools of another version. */
export function nodeSkew(node: Pick<FleetNodeHealth, 'build' | 'parity' | 'connected'>): string[] {
  if (!node.connected) return [];
  return [
    ...(node.build.behind ? [node.build.freshnessReason ?? 'Older build than the gateway'] : []),
    ...node.parity.map((check) => (check.detail ? `${check.label}: ${check.detail}` : check.label)),
  ];
}

export function skewedNodes(snapshot: Pick<FleetHealthSnapshot, 'nodes'>): FleetNodeHealth[] {
  return snapshot.nodes.filter((node) => nodeSkew(node).length > 0);
}

/** `Fleet · 3 nodes · 1 skew`, or `Fleet · 4/12 ready` while every node matches. */
export function fleetPillLabel(
  snapshot: Pick<FleetHealthSnapshot, 'nodes'> | undefined,
  slots: readonly PoolSlot[],
): string {
  const skew = snapshot ? skewedNodes(snapshot).length : 0;
  if (snapshot && skew) {
    const nodes = snapshot.nodes.length;
    return `Fleet · ${nodes} node${nodes === 1 ? '' : 's'} · ${skew} skew`;
  }
  const { ready, total } = countSlots(slots);
  return `Fleet · ${ready}/${total} ready`;
}
