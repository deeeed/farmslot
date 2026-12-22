// Refuses to start a native eval trial where the detached native host predates its deploy.
import { loadSlotVars } from '../core/config.js';
import { isLocal } from '../core/locality.js';
import { GatewayMethodError } from '../core/method-error.js';
import { getNode } from '../fleet/machine-registry.js';
import { nativeSessionManager } from '../runners/native/manager.js';

import { dispatchableProjectSlots } from './native-coverage.js';

/** The older runtime a slot's native host still runs, or undefined when it is current. */
function staleRuntime({ host, machine }: { host: string; machine: string }): string | undefined {
  // As in native dispatch: the gateway owns the host of a local slot, a node the others.
  if (isLocal(host, machine)) {
    const local = nativeSessionManager.metadata();
    return local.hostUpdatePending ? (local.hostRuntimeVersion ?? 'of an older build') : undefined;
  }
  const node = getNode(machine);
  return node?.nativeHostSkew ? (node.nativeHostRuntimeVersion ?? 'of an older build') : undefined;
}

/**
 * No validation prefix: a queued trial is retried, since the host refreshes once it is idle.
 * `slots` are the ones the trial would, or could, start on.
 */
export function assertNativeHostsCurrent(
  slots: readonly { host: string; machine: string }[],
): void {
  const stale = new Map<string, string>();
  for (const slot of slots) {
    const version = staleRuntime(slot);
    if (version) stale.set(slot.machine, version);
  }
  if (!stale.size) return;
  const hosts = [...stale].map(
    ([machine, version]) => `${machine} still runs native/host.js runtime ${version}`,
  );
  throw new GatewayMethodError(
    'EVAL_NATIVE_HOST_STALE',
    `Native eval trial refused: ${hosts.join('; ')}, from before its last deploy.`,
    {
      userAction: `Let the native sessions on ${[...stale.keys()].join(', ')} go idle so the host refreshes, or limit slotId or allowedSlots to other machines.`,
    },
  );
}

/** Admission: refuses while any machine the trial could land on has a stale native host. */
export async function assertTrialNativeHosts(trial: {
  project: string;
  /** The one slot the trial is bound to; absent when it can move within `allowedSlots`. */
  slotId?: string;
  allowedSlots?: string[];
}): Promise<void> {
  const allowed = trial.slotId ? [trial.slotId] : trial.allowedSlots;
  const slots = (await dispatchableProjectSlots(trial.project)).filter(
    ({ slot }) => !allowed?.length || allowed.includes(slot),
  );
  assertNativeHostsCurrent(await Promise.all(slots.map(({ slot }) => loadSlotVars(slot))));
}
