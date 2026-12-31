import type { Run } from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { usesNodeLink } from '../fleet/node-link-policy.js';
import { nodeLinkDisabledMessage } from '../fleet/node-transport-errors.js';
import { getLinkedPtyTarget, type PtyAttachOptions } from '../runtime/pty-stream.js';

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

/** A review workspace's PTY on its node, for as long as the same workspace and session own it. */
export function linkedWorkspacePty(
  run: Run,
  session: string,
  resolve: () => Promise<{ run: Run; session: string }>,
): PtyAttachOptions {
  const { machine, workspaceId } = run.reviewWorkspace!;
  return {
    nodeId: machine,
    assertCurrent: async () => {
      assertTerminalLinked(machine);
      const current = await resolve();
      if (current.run.reviewWorkspace?.workspaceId !== workspaceId || current.session !== session)
        throw new GatewayMethodError('STALE_AUTHORITY', 'Review workspace terminal changed');
    },
  };
}

/** The key, unless it names an open node-link PTY whose link was since turned off. */
export function usableTerminalKey<T extends string | null>(key: T): T {
  const attached = key === null ? undefined : getLinkedPtyTarget(key);
  if (attached) assertTerminalLinked(attached.nodeId);
  return key;
}
