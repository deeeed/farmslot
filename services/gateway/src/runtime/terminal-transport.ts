import { GatewayMethodError } from '../core/method-error.js';
import { usesNodeLink } from '../fleet/node-link-policy.js';
import { nodeLinkDisabledMessage } from '../fleet/node-transport-errors.js';

import { getLinkedPtyTarget } from './pty-stream.js';

/** Reaches clients with its code, which a `NodeLinkFailure` does not. */
export function terminalLinkDisabled(machine: string): GatewayMethodError {
  return new GatewayMethodError('NODE_LINK_DISABLED', nodeLinkDisabledMessage(machine));
}

/**
 * Whether a terminal uses its machine's node link; a remote one has no other transport. Read this
 * once per request and pass it on: the pool file may change while the request waits, and a remote
 * terminal must never open on this machine's tmux server.
 */
export function requireTerminalTransport(
  machine: string,
  local: boolean,
  linked = usesNodeLink(machine),
): boolean {
  if (!local && !linked) throw terminalLinkDisabled(machine);
  return linked;
}

/** Fails an attach whose link was turned off since it started, with the code clients know. */
export function assertTerminalLinked(machine: string): void {
  if (!usesNodeLink(machine)) throw terminalLinkDisabled(machine);
}

/** The key, unless it names an open node-link PTY whose link was since turned off. */
export function usableTerminalKey<T extends string | null>(key: T): T {
  const attached = key === null ? undefined : getLinkedPtyTarget(key);
  if (attached) assertTerminalLinked(attached.nodeId);
  return key;
}
