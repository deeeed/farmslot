import { WebSocket } from 'ws';

import type { SlotStatus } from '@farmslot/protocol';

interface LiveNodeEntry {
  connectedAt: string;
  ws: WebSocket;
}

const liveNodes = new Map<string, LiveNodeEntry>();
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
  failedProbeConnections.delete(machine);
  notifyListeners(machine);
}

/** Record a node socket disconnecting (called from `unregisterByWs`). */
export function noteNodeConnectivityOffline(machine: string): void {
  if (!liveNodes.delete(machine)) return;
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
 * is not masked back to `OK` by the live connectivity overlay.
 */
export function noteHostProbeResult(
  machine: string,
  outcome: 'ok' | 'fail',
  connectedAt?: string,
): void {
  if (outcome === 'ok') {
    if (failedProbeConnections.delete(machine)) notifyListeners(machine);
    return;
  }
  if (!connectedAt || liveNodes.get(machine)?.connectedAt !== connectedAt) return;
  if (failedProbeConnections.get(machine) !== connectedAt) {
    failedProbeConnections.set(machine, connectedAt);
    notifyListeners(machine);
  }
}

/** Whether a cached slot row carries a stale offline connectivity flag for `machine`. */
function isStaleOfflineSlot(slot: SlotStatus, machine?: string): boolean {
  return Boolean(
    slot.health.ssh === 'FAIL' &&
    slot.enabled &&
    slot.lifecycle !== 'disabled' &&
    !slot.missingFromPool &&
    slot.machine &&
    (machine === undefined || slot.machine === machine),
  );
}

/**
 * Live node-link connectivity supersedes a stale cached `ssh: 'FAIL'` from an earlier refresh
 * that ran while the node was restarting or unreachable, unless the current connection itself
 * failed a live host probe.
 */
export function applyLiveConnectivityOverlay(slot: SlotStatus): void {
  if (!isStaleOfflineSlot(slot)) return;
  const connectedAt = connectedMachineAt(slot.machine);
  if (connectedAt && failedProbeConnections.get(slot.machine) !== connectedAt) {
    slot.health = { ...slot.health, ssh: 'OK' };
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
    const ids = staleOfflineSlotIds(machine, getRows());
    if (ids.length > 0) onChange(ids);
  };
  connectivityListeners.add(listener);
  return () => {
    connectivityListeners.delete(listener);
  };
}
