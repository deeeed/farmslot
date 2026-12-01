import { currentFarmPaths, legacyRemoteFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { reportedFarmPaths, type SlotVars } from '@farmslot/slot-config';

import { isLocal } from '../core/locality.js';
import { commandIncludesRemotePath } from '../core/remote-paths.js';

export function farmPathsForSlot(vars: Pick<SlotVars, 'machine' | 'machineEnv'>) {
  const report = reportedFarmPaths(vars.machine);
  return report?.layout === 2 ? report : legacyRemoteFarmPaths(vars.machineEnv);
}
export { currentFarmPaths };

function remoteFallbackEnv(
  machineEnv: SlotVars['machineEnv'],
  gatewayEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const merged: Record<string, string> = { ...machineEnv };
  if (!merged.FARMSLOT_NODE_DIR && gatewayEnv.FARMSLOT_NODE_DIR) {
    merged.FARMSLOT_NODE_DIR = gatewayEnv.FARMSLOT_NODE_DIR;
  }
  if (!merged.FARMSLOT_HOME && !merged.FARMSLOT_STATE_DIR) {
    if (gatewayEnv.FARMSLOT_HOME) merged.FARMSLOT_HOME = gatewayEnv.FARMSLOT_HOME;
    if (gatewayEnv.FARMSLOT_STATE_DIR) merged.FARMSLOT_STATE_DIR = gatewayEnv.FARMSLOT_STATE_DIR;
  }
  return merged;
}

function remoteNodeRootForSlot(vars: Pick<SlotVars, 'machine' | 'machineEnv'>): string {
  const report = reportedFarmPaths(vars.machine);
  if (report?.layout === 2) return report.code.node;
  if (report?.code.checkout) return report.code.checkout;
  return legacyRemoteFarmPaths(remoteFallbackEnv(vars.machineEnv)).code.node;
}

/** Hooks may use the configured workspace while framework helpers use the node install. */
export function farmCommandRootsForSlot(
  vars: Pick<SlotVars, 'machine' | 'machineEnv'>,
  extraRoots: readonly string[] = [],
): string[] {
  const { code } = farmPathsForSlot(vars);
  const report = reportedFarmPaths(vars.machine);
  const base =
    report?.layout === 2
      ? [code.node, code.templateNode]
      : [remoteNodeRootForSlot(vars), code.node, code.templateNode];
  return [...new Set([...base, ...extraRoots.filter(Boolean)])];
}

export function commandIncludesFarmPath(
  command: string,
  vars: Pick<SlotVars, 'machine' | 'machineEnv'>,
  extraRoots: readonly string[] = [],
): boolean {
  return farmCommandRootsForSlot(vars, extraRoots).some((root) =>
    commandIncludesRemotePath(command, root),
  );
}

/** Legacy local helpers live in the checkout, even after a node registers. */
export function farmslotDirForSlot(
  vars: Pick<SlotVars, 'host' | 'machine' | 'machineEnv'>,
): string {
  const report = reportedFarmPaths(vars.machine);
  if (report?.layout === 2) return report.code.node;
  if (isLocal(vars.host, vars.machine)) return currentFarmPaths('gateway').code.checkout;
  return remoteNodeRootForSlot(vars);
}
