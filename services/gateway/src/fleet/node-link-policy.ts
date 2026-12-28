import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { configuredNodeLinkMode } from '@farmslot/protocol/node/slot-by-repo';

import { isLocal } from '../core/locality.js';

import { sshFoundUnreachable } from './ssh-reachability.js';

/**
 * Routing policy survives a disconnected socket; offline linked machines never silently select SSH.
 * The pool's own setting wins. Without one, the link is the default for a machine that has no SSH
 * host, or whose SSH host this gateway could not reach.
 */
export function usesNodeLink(machine: string): boolean {
  const mode = configuredNodeLinkMode(machine, currentFarmPaths('gateway').pool);
  if (mode === 'no-ssh') return !isLocal(undefined, machine);
  return mode === 'on' || (mode === 'unset' && sshFoundUnreachable(machine));
}
