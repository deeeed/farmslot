import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { configuredNodeLinkMode, configuredSshHost } from '@farmslot/protocol/node/slot-by-repo';

import { isLocal } from '../core/locality.js';

/** Whether the pool file itself turns the link off, read even from a file the loader rejects. */
export function nodeLinkTurnedOff(machine: string): boolean {
  return configuredNodeLinkMode(machine, currentFarmPaths('gateway').pool) === 'off';
}

/**
 * Whether the gateway reaches this machine's slots over its node link. The pool's own setting wins;
 * without one, every remote machine uses the link. The answer never depends on the connection, so
 * an offline node fails its requests instead of moving them to SSH.
 */
export function usesNodeLink(machine: string): boolean {
  const pools = currentFarmPaths('gateway').pool;
  const mode = configuredNodeLinkMode(machine, pools);
  if (mode === 'no-ssh') return !isLocal(undefined, machine);
  if (mode !== 'unset') return mode === 'on';
  // A machine without a pool file has no slots, and no SSH host to reach instead.
  const host = configuredSshHost(machine, pools);
  return host !== undefined && !isLocal(host, machine);
}
