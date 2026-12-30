// run-engine/remote-probes.ts — remote readiness probes used by run-engine prepare/recovery seams.

import type { WorkerTransport } from '@farmslot/protocol';

import { inspectNodeLinkPrograms } from '../fleet/node-link.js';
import { usesNodeLink } from '../fleet/node-link-policy.js';
import { getSlotLocality } from '../fleet/node-rpc.js';

const REMOTE_PATH_CRITICAL = ['tmux', 'lsof', 'node'] as const;

/**
 * Whether a remote slot's node has the programs its worker needs, asked over the node link only.
 * An offline node, or one whose link is turned off, throws the transport's own error.
 */
export async function probeRemotePath(
  slotId: string,
  transport: WorkerTransport = 'tmux',
): Promise<{ ok: true } | { ok: false; missing: string[]; machine: string }> {
  let locality: Awaited<ReturnType<typeof getSlotLocality>>;
  try {
    locality = await getSlotLocality(slotId);
  } catch (err) {
    console.warn(
      `[run-engine] skipping remote PATH probe for ${slotId}: ${(err as Error).message.slice(0, 200)}`,
    );
    return { ok: true };
  }
  const { machine } = locality;
  if (locality.isLocal && !usesNodeLink(machine)) return { ok: true };
  const critical = transport === 'native' ? ['node', 'ps'] : REMOTE_PATH_CRITICAL;
  const inventory = await inspectNodeLinkPrograms(machine, [...critical]);
  const missing = critical.filter((program) => !inventory.paths[program]);
  return missing.length ? { ok: false, missing, machine } : { ok: true };
}
