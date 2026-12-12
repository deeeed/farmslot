import type { WebSocket } from 'ws';

import { isNodeTransportUnavailableError } from './node-rpc.js';

/**
 * Watches the request that ends a stream on its node. Every chat, command and watch on that
 * machine shares the socket, so it closes only when the node answers that it could not end the
 * stream. A late answer is not that: the request is already queued on an ordered connection, so
 * the node either reads it or loses the connection, which ends its streams too.
 */
export function releaseNodeStream(
  socket: Pick<WebSocket, 'close'>,
  request: Promise<unknown>,
  reason: string,
): void {
  void request.catch((error: unknown) => {
    if (!isNodeTransportUnavailableError(error)) socket.close(1011, reason);
  });
}
