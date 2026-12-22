import type { WebSocket } from 'ws';

import { NodeLinkFailure } from '@farmslot/protocol';

import { getNode } from './machine-registry.js';
import { inspectNodeLinkPrograms } from './node-link.js';

/** The tmux path a node reported, kept for as long as that connection lives. */
const binaries = new WeakMap<WebSocket, string>();

export async function nodeLinkTmuxBinary(machine: string): Promise<string> {
  const socket = getNode(machine)?.ws;
  const known = socket && binaries.get(socket);
  if (known) return known;
  const { tmux } = (await inspectNodeLinkPrograms(machine, ['tmux'])).paths;
  if (!tmux)
    throw new NodeLinkFailure('UNSUPPORTED_OPERATION', 'Tmux is unavailable on this node.');
  if (socket) binaries.set(socket, tmux);
  return tmux;
}

/** After a failure that a moved or removed tmux explains: the next use looks it up again. */
export function forgetNodeLinkTmux(machine: string): void {
  const socket = getNode(machine)?.ws;
  if (socket) binaries.delete(socket);
}
