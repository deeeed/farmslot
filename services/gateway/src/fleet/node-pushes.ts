import type { WebSocket } from 'ws';

import type { NodeMetricsSample } from '@farmslot/protocol';

import { nodeOnSocket } from './machine-registry.js';
import { updateMachineMetrics } from './node-health.js';
import { handleNodeResourceChanged } from './resource-manager.js';
import { slotMachine } from './slot-storage.js';

/**
 * State a node pushes about its own machine (ADR-084 slice 1). The name comes from the registered
 * socket: a frame that names another machine, or comes from a replaced socket, is dropped.
 */
function pushingMachine(ws: WebSocket, claimed: unknown): string | undefined {
  const machine = nodeOnSocket(ws)?.machine;
  return machine === claimed ? machine : undefined;
}

/** Record a node's metrics sample; the machine it was accepted for. */
export function acceptNodeMetrics(
  ws: WebSocket,
  payload: { machine: string; metrics: NodeMetricsSample },
): string | undefined {
  const machine = pushingMachine(ws, payload.machine);
  if (machine !== undefined) updateMachineMetrics(machine, payload.metrics);
  return machine;
}

/** A resource status, for a slot the pools place on the node's machine. */
export function acceptNodeResourceChange(ws: WebSocket, payload: unknown): void {
  const change = payload as Parameters<typeof handleNodeResourceChanged>[0];
  const machine = pushingMachine(ws, change.machine);
  if (machine !== undefined && slotMachine(change.slotId) === machine)
    handleNodeResourceChanged(change);
}
