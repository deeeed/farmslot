// terminal-transport.ts: SSH or node link for the terminals of a machine whose pool leaves it unset. A node behind NAT dials out to the gateway, which cannot dial back.
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { configuredNodeLinkMode } from '@farmslot/protocol/node/slot-by-repo';

import { sshConnects } from '../host-services/ssh-probe.js';

import { getNode } from './machine-registry.js';
import { getSlotLocality } from './node-rpc.js';
import { noteSshUnreachable, sshFoundUnreachable } from './ssh-reachability.js';

/** A reachable host is asked again after this long; an unreachable one stays on its node link. */
const REACHABLE_FOR_MS = 10 * 60_000;

const reachableUntil = new Map<string, number>();
const probes = new Map<string, Promise<void>>();

/** The node is connected with an issued identity and can own terminals. */
function linkReady(machine: string): boolean {
  const node = getNode(machine);
  return node?.nodeLink?.commands === 1 && node.nodePrincipal !== undefined;
}

/**
 * Called before a terminal opens on a remote machine. When its pool leaves the transport unset and
 * its node offers the link, one SSH connection decides whether the link becomes its default.
 */
async function settleTerminalTransport(machine: string, sshTarget: string): Promise<void> {
  const target = `${machine} ${sshTarget}`;
  if (sshFoundUnreachable(machine, sshTarget) || (reachableUntil.get(target) ?? 0) > Date.now())
    return;
  if (configuredNodeLinkMode(machine, currentFarmPaths('gateway').pool) !== 'unset') return;
  if (!linkReady(machine)) return;
  let probe = probes.get(target);
  if (!probe) {
    probe = sshConnects(sshTarget)
      .then((connects) => {
        if (connects) {
          reachableUntil.set(target, Date.now() + REACHABLE_FOR_MS);
          return;
        }
        noteSshUnreachable(machine, sshTarget);
        console.log(
          `[node-link] ${machine}: SSH to ${sshTarget} failed, so its slots use the node connection. Set FARMSLOT_NODE_LINK_ENABLED in its pool file to choose.`,
        );
      })
      .finally(() => probes.delete(target));
    probes.set(target, probe);
  }
  await probe;
}

/** A slot's locality, once it is known whether its terminals go over SSH or its node link. */
export async function slotTerminalLocality(
  slotId: string,
): Promise<Awaited<ReturnType<typeof getSlotLocality>>> {
  const locality = await getSlotLocality(slotId);
  if (!locality.isLocal && locality.sshTarget)
    await settleTerminalTransport(locality.machine, locality.sshTarget);
  return locality;
}
