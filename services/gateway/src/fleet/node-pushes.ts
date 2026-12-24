// State a node pushes about its own machine (ADR-084 slice 1). The machine is the one registered
// on the socket, never the one the frame names.
import type { WebSocket } from 'ws';

import type { NodeMetricsSample } from '@farmslot/protocol';

import { nodeOnSocket } from './machine-registry.js';
import { updateMachineMetrics } from './node-health.js';
import { handleNodeResourceChanged } from './resource-manager.js';
import { slotMachine } from './slot-storage.js';

/** Whether an event names a machine other than the one registered on its socket; it is dropped. */
export function claimsOtherMachine(ws: WebSocket, payload: unknown): boolean {
  if (!payload || typeof payload !== 'object' || !('machine' in payload)) return false;
  return nodeOnSocket(ws)?.machine !== payload.machine;
}

/** Record a node's metrics sample; the machine it was accepted for. */
export function acceptNodeMetrics(
  ws: WebSocket,
  payload: { metrics: NodeMetricsSample },
): string | undefined {
  const machine = nodeOnSocket(ws)?.machine;
  if (machine !== undefined) updateMachineMetrics(machine, payload.metrics);
  return machine;
}

/** A resource status, for a slot the pools place on the node's machine. */
export function acceptNodeResourceChange(ws: WebSocket, payload: unknown): void {
  const change = payload as Parameters<typeof handleNodeResourceChanged>[0];
  const machine = nodeOnSocket(ws)?.machine;
  if (machine !== undefined && slotMachine(change.slotId) === machine)
    handleNodeResourceChanged(change);
}
