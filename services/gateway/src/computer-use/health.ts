// health.ts: keep the lease broker in step with what a node reports about its screen.
import type { WebSocket } from 'ws';

import {
  COMPUTER_USE_CLAIM_ID,
  type NodeComputerUseChangedPayload,
  type NodeComputerUseHealth,
  type RuntimeCapabilityLease,
  type RuntimeCapabilityProviderConfig,
} from '@farmslot/protocol';

import { getNode, nodeOnSocket } from '../fleet/machine-registry.js';
import { getMachineHealth, setComputerUseHealth } from '../fleet/node-health.js';
import { getRuntimeCapabilityRegistry } from '../runtime-capabilities/registry-handle.js';

import { askNode, computerUsePolicy, probeComputerUse } from './node.js';

const STATUS_TIMEOUT_MS = 10_000;

/**
 * Why the computer-use providers of a project cannot run on this Mac, if so. A project without
 * one never depends on the machine's pool settings, and settings nobody can read are a reason.
 */
export async function computerUseUnavailable(
  machine: string,
  providers: Record<string, Pick<RuntimeCapabilityProviderConfig, 'actions'>>,
): Promise<string | undefined> {
  const actions = Object.values(providers).flatMap((provider) => Object.values(provider.actions));
  if (!actions.some((ref) => ref.kind === 'node-tool')) return undefined;
  try {
    if ((await computerUsePolicy(machine)) === 'off') return `Computer use is off on ${machine}`;
  } catch (error) {
    return `Computer use is off on ${machine}: ${(error as Error).message}`;
  }
  return getMachineHealth(machine)?.computerUse
    ? undefined
    : `The node service of ${machine} has not reported computer use; connect or update it`;
}

export async function computerUseLeases(
  machine: string,
  matches: (lease: RuntimeCapabilityLease) => boolean,
): Promise<RuntimeCapabilityLease[]> {
  const { leases } = await getRuntimeCapabilityRegistry().snapshot();
  return leases.filter(
    (lease) =>
      lease.machine === machine &&
      lease.claims?.some((claim) => claim.id === COMPUTER_USE_CLAIM_ID) &&
      matches(lease),
  );
}

/** Release one lease record. The provider stop it runs is a no-op once the node has ended it. */
export async function releaseComputerUseLease(lease: RuntimeCapabilityLease) {
  return getRuntimeCapabilityRegistry().release({
    slotId: lease.slotId,
    ownerRunId: lease.owner.runId,
    leaseId: lease.id,
    force: true,
  });
}

/**
 * The node ended a lease by itself (expired, focus moved, screen locked, link lost), so the
 * next run in the queue must not wait for a driver that is gone.
 */
async function releaseEndedLeases(machine: string): Promise<void> {
  for (const lease of await computerUseLeases(machine, ({ state }) => state === 'acquired')) {
    // Read again for each: a node reports a new lease before the broker records it as acquired.
    if (getMachineHealth(machine)?.computerUse?.lease) return;
    const result = await releaseComputerUseLease(lease);
    for (const failure of result.failures)
      console.warn(`[computer-use] ${machine}: ${failure.capabilityId}: ${failure.reason}`);
  }
}

/** Record a pushed `node.computerUse.changed`; the machine it was accepted for. */
export function acceptComputerUseHealth(ws: WebSocket, payload: unknown): string | undefined {
  const machine = nodeOnSocket(ws)?.machine;
  if (machine === undefined) return undefined;
  const { health } = payload as NodeComputerUseChangedPayload;
  setComputerUseHealth(machine, health);
  if (!health.lease)
    releaseEndedLeases(machine).catch((error: Error) =>
      console.warn(`[computer-use] ${machine}: lease release failed: ${error.message}`),
    );
  return machine;
}

/** What the previous connection reported says nothing about this node, which may be an older one. */
export function forgetComputerUse(machine: string): void {
  if (getMachineHealth(machine)?.computerUse) setComputerUseHealth(machine);
}

/**
 * A node (re)connected. Its lease ended with the old connection, so drop the record at once:
 * reading full readiness takes seconds, and until then the record would look alive.
 */
export async function reconcileComputerUse(machine: string): Promise<void> {
  if ((await computerUsePolicy(machine)) === 'off') return;
  const connection = getNode(machine)?.ws;
  const health = (await askNode(machine, 'status', {}, STATUS_TIMEOUT_MS)) as NodeComputerUseHealth;
  // Another connection took over meanwhile; its own reconcile asks again.
  if (getNode(machine)?.ws !== connection) return;
  // Before any lease moves on: the next run is refused on a Mac that has reported nothing.
  setComputerUseHealth(machine, health);
  if (!health.lease) await releaseEndedLeases(machine);
  await probeComputerUse(machine);
}
