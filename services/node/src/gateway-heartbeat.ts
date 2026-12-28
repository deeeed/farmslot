import type { IncomingMessage } from 'node:http';

import type { WebSocket } from 'ws';

import {
  socketHeartbeatInterval,
  startSocketHeartbeat,
} from '@farmslot/protocol/node/socket-heartbeat';

const intervalMs = socketHeartbeatInterval();

/** Drops the gateway connection once the gateway stops answering; its close handler reconnects. */
export function watchGatewaySocket(socket: WebSocket): void {
  socket.once('upgrade', (response: IncomingMessage) => {
    socket.once('open', () => {
      startSocketHeartbeat(socket, response.socket, {
        intervalMs,
        onSilent: (silentMs) =>
          console.warn(`No answer from the gateway for ${silentMs}ms; reconnecting`),
      });
    });
  });
}
