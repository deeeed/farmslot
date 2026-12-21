import { WebSocket } from 'ws';

import type { NodeLinkSettleParams, NodeLinkUnsettledCommand } from '@farmslot/protocol';

import { registerNode, unregisterByWs } from './machine-registry.js';
import { handleNodeResponse } from './node-rpc.js';

export interface SettlingNode {
  /** Every settle request the gateway sent. */
  readonly asked: NodeLinkSettleParams[];
  disconnect(): void;
}

/**
 * Connects a node through the real registry whose socket answers `node.link.resource.settle` with
 * what `answer` says is still open, and refuses anything else.
 */
export function connectSettlingNode(
  machine: string,
  answer: (
    params: NodeLinkSettleParams,
  ) => NodeLinkUnsettledCommand[] | Promise<NodeLinkUnsettledCommand[]>,
): SettlingNode {
  const asked: NodeLinkSettleParams[] = [];
  // `ws` builds its server-side sockets this way: never connected, so no network.
  const socket: WebSocket = Reflect.construct(WebSocket, [null, undefined, { autoPong: true }]);
  Object.defineProperty(socket, 'readyState', { value: WebSocket.OPEN });
  socket.send = (raw: unknown) => {
    const frame = JSON.parse(String(raw)) as {
      id: string;
      method: string;
      params: NodeLinkSettleParams;
    };
    if (frame.method !== 'node.link.resource.settle') {
      const refusal = `fixture node does not serve ${frame.method}`;
      queueMicrotask(() =>
        handleNodeResponse(frame.id, false, undefined, refusal, undefined, socket),
      );
      return;
    }
    asked.push(frame.params);
    void Promise.resolve(answer(frame.params)).then((unsettled) =>
      handleNodeResponse(frame.id, true, { unsettled }, undefined, undefined, socket),
    );
  };
  registerNode(
    machine,
    process.pid,
    socket,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { node: {}, nodeLink: { commands: 1, resourceSettle: 1 } },
  );
  return { asked, disconnect: () => void unregisterByWs(socket) };
}
