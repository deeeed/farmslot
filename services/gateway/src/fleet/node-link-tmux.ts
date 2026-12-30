import type { WebSocket } from 'ws';

import { NodeLinkFailure } from '@farmslot/protocol';

import { getNode } from './machine-registry.js';
import { inspectNodeLinkPrograms } from './node-link.js';

/** The tmux path a node reported, kept for as long as that connection lives. */
const binaries = new WeakMap<WebSocket, Promise<string>>();
const found = new WeakMap<WebSocket, string>();

async function findTmux(machine: string): Promise<string> {
  const { tmux } = (await inspectNodeLinkPrograms(machine, ['tmux'])).paths;
  if (!tmux)
    throw new NodeLinkFailure('UNSUPPORTED_OPERATION', 'Tmux is unavailable on this node.');
  return tmux;
}

/** Terminals that open together share one lookup. */
export async function nodeLinkTmuxBinary(machine: string): Promise<string> {
  const socket = getNode(machine)?.ws;
  if (!socket) return findTmux(machine);
  const known = binaries.get(socket);
  if (known) return known;
  const lookup = findTmux(machine);
  binaries.set(socket, lookup);
  try {
    const binary = await lookup;
    if (binaries.get(socket) === lookup) found.set(socket, binary);
    return binary;
  } catch (error) {
    if (binaries.get(socket) === lookup) binaries.delete(socket);
    throw error;
  }
}

/**
 * The tmux path if this connection already reported it. Otherwise asks for it and returns
 * undefined, so a caller with a short time budget never waits for the lookup.
 */
export function knownNodeLinkTmux(machine: string): string | undefined {
  const socket = getNode(machine)?.ws;
  const binary = socket && found.get(socket);
  if (!binary)
    nodeLinkTmuxBinary(machine).catch((error: unknown) => {
      // The caller's own shell command still runs, and reports a missing tmux itself.
      const detail = error instanceof Error ? error.message : String(error);
      console.warn(`[node-link] tmux lookup on ${machine} failed: ${detail}`);
    });
  return binary;
}

/** After a failure that a moved or removed tmux explains: the next use looks it up again. */
export function forgetNodeLinkTmux(machine: string): void {
  const socket = getNode(machine)?.ws;
  if (!socket) return;
  binaries.delete(socket);
  found.delete(socket);
}
