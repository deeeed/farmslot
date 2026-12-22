// Refuses to start a native eval trial on a node whose detached native host predates its deploy.
import type { NodeInfo } from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { getAllNodes } from '../fleet/machine-registry.js';

import { dispatchableProjectSlots } from './native-coverage.js';

/**
 * No validation prefix: a queued trial is retried, since the host refreshes once it is idle.
 * `machines` are the ones the trial would, or could, start on.
 */
export function assertNativeHostsCurrent(
  machines: readonly string[],
  nodes: readonly NodeInfo[] = getAllNodes(),
): void {
  const stale = nodes.filter((node) => node.nativeHostSkew && machines.includes(node.machine));
  if (!stale.length) return;
  const hosts = stale.map(
    ({ machine, nativeHostRuntimeVersion: version }) =>
      `${machine} still runs native/host.js runtime ${version ?? 'of an older build'}`,
  );
  throw new GatewayMethodError(
    'EVAL_NATIVE_HOST_STALE',
    `Native eval trial refused: ${hosts.join('; ')}, from before that node's last deploy.`,
    {
      userAction: `Let the native sessions on ${stale.map(({ machine }) => machine).join(', ')} go idle so the host refreshes, or limit slotId or allowedSlots to other machines.`,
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
  const nodes = getAllNodes();
  if (!nodes.some((node) => node.nativeHostSkew)) return;
  const allowed = trial.slotId ? [trial.slotId] : trial.allowedSlots;
  const slots = (await dispatchableProjectSlots(trial.project)).filter(
    ({ slot }) => !allowed?.length || allowed.includes(slot),
  );
  assertNativeHostsCurrent(
    slots.map(({ machine }) => machine),
    nodes,
  );
}
