import { WebSocket } from 'ws';

import type { SlotStatus } from '@farmslot/protocol';

interface LiveNodeEntry {
  connectedAt: string;
  ws: WebSocket;
}

const liveNodes = new Map<string, LiveNodeEntry>();
/** Machines whose active node socket disconnected on this gateway and has not reconnected yet. */
const disconnectedMachines = new Set<string>();
/** Per-machine `connectedAt` of the connection whose live host probe failed (wedged socket). */
const failedProbeConnections = new Map<string, string>();
const connectivityListeners = new Set<(machine: string) => void>();

function notifyListeners(machine: string): void {
  for (const listener of connectivityListeners) listener(machine);
}

/** Record an authenticated node socket coming online (called from `registerNode`). */
export function noteNodeConnectivityOnline(
  machine: string,
  connectedAt: string,
  ws: WebSocket,
): void {
  liveNodes.set(machine, { connectedAt, ws });
  disconnectedMachines.delete(machine);
  failedProbeConnections.delete(machine);
  notifyListeners(machine);
}

/** Record a node socket disconnecting (called from `unregisterByWs`). */
export function noteNodeConnectivityOffline(machine: string): void {
  if (!liveNodes.delete(machine)) return;
  disconnectedMachines.add(machine);
  failedProbeConnections.delete(machine);
  notifyListeners(machine);
}

/** Current live connection timestamp for `machine`, or undefined when offline/closed. */
export function connectedMachineAt(machine: string): string | undefined {
  const entry = liveNodes.get(machine);
  return entry && entry.ws.readyState === WebSocket.OPEN ? entry.connectedAt : undefined;
}

/**
 * Record the outcome of a live host probe so a wedged open socket that just failed a probe
 * is not masked back to `OK` by the live connectivity overlay. Late `ok` outcomes from an
 * obsolete connection cannot clear a newer connection's failure.
 */
export function noteHostProbeResult(
  machine: string,
  outcome: 'ok' | 'fail',
  connectedAt?: string,
): void {
  const current = liveNodes.get(machine)?.connectedAt;
  if (outcome === 'ok') {
    if (connectedAt && current && connectedAt !== current) return;
    if (failedProbeConnections.delete(machine)) notifyListeners(machine);
    return;
  }
  if (!connectedAt || current !== connectedAt) return;
  if (failedProbeConnections.get(machine) !== connectedAt) {
    failedProbeConnections.set(machine, connectedAt);
    notifyListeners(machine);
  }
}

/** Whether a slot row is active and belongs to `machine` (if given). */
function isActiveMachineSlot(slot: SlotStatus, machine?: string): boolean {
  return Boolean(
    slot.enabled &&
    slot.lifecycle !== 'disabled' &&
    !slot.missingFromPool &&
    slot.machine &&
    (machine === undefined || slot.machine === machine),
  );
}

/** Whether a cached slot row carries a stale offline connectivity flag for `machine`. */
function isStaleOfflineSlot(slot: SlotStatus, machine?: string): boolean {
  return slot.health.ssh === 'FAIL' && isActiveMachineSlot(slot, machine);
}

/**
 * Live node-link connectivity supersedes a stale cached `ssh: 'FAIL'` from an earlier refresh
 * that ran while the node was restarting or unreachable (unless the current connection itself
 * failed a live host probe), and reflects a live disconnect even for persisted `OK` rows.
 */
export function applyLiveConnectivityOverlay(slot: SlotStatus): void {
  if (!isActiveMachineSlot(slot)) return;
  if (slot.health.ssh === 'FAIL') {
    const connectedAt = connectedMachineAt(slot.machine);
    if (connectedAt && failedProbeConnections.get(slot.machine) !== connectedAt) {
      slot.health = { ...slot.health, ssh: 'OK' };
    }
    return;
  }
  if (slot.health.ssh === 'OK' && disconnectedMachines.has(slot.machine)) {
    slot.health = { ...slot.health, ssh: 'FAIL' };
  }
}

/** Base slot IDs on `machine` whose persisted status row still records `ssh: 'FAIL'`. */
export function staleOfflineSlotIds(machine: string, rows: readonly SlotStatus[]): string[] {
  return rows.filter((slot) => isStaleOfflineSlot(slot, machine)).map((slot) => slot.slot);
}

/** Advance fleet overlays immediately on node connect, disconnect, or probe state change. */
export function watchNodeConnectivityOverlay(
  getRows: () => readonly SlotStatus[],
  onChange: (slotIds: readonly string[]) => void,
): () => void {
  const listener = (machine: string) => {
    const ids = getRows()
      .filter(
        (slot) =>
          isActiveMachineSlot(slot, machine) &&
          (slot.health.ssh === 'FAIL' || slot.health.ssh === 'OK'),
      )
      .map((slot) => slot.slot);
    if (ids.length > 0) onChange(ids);
  };
  connectivityListeners.add(listener);
  return () => {
    connectivityListeners.delete(listener);
  };
}
