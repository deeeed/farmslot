// node.ts: what the gateway asks a node about computer use, always over the node link (ADR-086).
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import {
  type ComputerUseDriverPin,
  type ComputerUsePolicy,
  NODE_COMPUTER_USE_METHODS,
  parseComputerUseDriverPin,
} from '@farmslot/protocol';

import { getNode } from '../fleet/machine-registry.js';
import { sendNodeRequest } from '../fleet/node-rpc.js';
import { NodeTransportUnavailableError } from '../fleet/node-transport-errors.js';
import { loadPoolConfig } from '../fleet/state.js';
import { farmslotRoot } from '../projects/repo-root.js';

export const COMPUTER_USE_SUPPORT_PATH = 'scripts/computer-use';

export async function driverPin(): Promise<ComputerUseDriverPin> {
  const file = path.join(farmslotRoot(), COMPUTER_USE_SUPPORT_PATH, 'cua-driver.pin.json');
  return parseComputerUseDriverPin(JSON.parse(await readFile(file, 'utf8')));
}

export async function computerUsePolicy(machine: string): Promise<ComputerUsePolicy> {
  return (await loadPoolConfig(machine))?.computerUse?.policy ?? 'off';
}

const stops = new Map<string, { count: number; running: number }>();
/** Whether a person stopped this Mac since this was called, or is stopping it now. */
export function watchStops(machine: string): () => boolean {
  const before = stops.get(machine)?.count ?? 0;
  return () => {
    const now = stops.get(machine);
    return !!now && (now.running > 0 || now.count !== before);
  };
}
/** From now until the returned call, and for everything already under way, nothing may start. */
export function beginStop(machine: string): () => void {
  const entry = stops.get(machine) ?? { count: 0, running: 0 };
  stops.set(machine, entry);
  entry.count += 1;
  entry.running += 1;
  return () => {
    entry.running -= 1;
  };
}

export function askNode(
  machine: string,
  method: keyof typeof NODE_COMPUTER_USE_METHODS,
  params: object,
  timeout: number,
): Promise<unknown> {
  const node = getNode(machine);
  if (!node)
    throw new NodeTransportUnavailableError(
      machine,
      'disconnected',
      `Node ${machine} is not connected; computer use needs its node service.`,
    );
  return sendNodeRequest(node, NODE_COMPUTER_USE_METHODS[method], params, {
    timeout,
    // A reconnect ends the lease on the node, so a request never moves to the new connection.
    requireSameConnection: true,
  });
}

const PROBE_TIMEOUT_MS = 30_000;

/** Read a node's readiness. Its answer arrives as a push, like every change. */
export async function probeComputerUse(machine: string): Promise<void> {
  const policy = await computerUsePolicy(machine);
  await askNode(machine, 'probe', { pin: await driverPin(), policy }, PROBE_TIMEOUT_MS);
}
