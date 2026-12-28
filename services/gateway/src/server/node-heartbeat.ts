import type { Socket } from 'node:net';

import type { WebSocket } from 'ws';

import {
  socketHeartbeatInterval,
  startSocketHeartbeat,
} from '@farmslot/protocol/node/socket-heartbeat';

const intervalMs = socketHeartbeatInterval();

/** Drops a node's connection once the node stops answering, so the machine shows as offline. */
export function watchNodeSocket(ws: WebSocket, transport: Socket, isNode: () => boolean): void {
  startSocketHeartbeat(ws, transport, {
    intervalMs,
    active: isNode,
    onSilent: (silentMs) =>
      console.warn(`[node] no answer for ${silentMs}ms; closing the node connection`),
  });
}
