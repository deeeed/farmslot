import {
  canonicalAccountIdentity,
  type ProviderRunnerAccountStatus,
  type ProviderRunnerUsageMirror,
} from '@farmslot/protocol';

import { AMBIENT_ACCOUNT_LABEL } from './provider-accounts.js';

const machineSeatIdentities = new Map<string, Map<string, Map<string, string[]>>>();

function keysForMirror(
  runner: string,
  mirror: Pick<ProviderRunnerUsageMirror, 'accountIdentity' | 'accountEmail'> | null | undefined,
): string[] {
  if (!mirror) return [];
  const keys = new Set<string>();
  const primary = mirror.accountIdentity?.trim().toLowerCase();
  if (primary) keys.add(primary);
  const byEmail = canonicalAccountIdentity(runner, { email: mirror.accountEmail });
  if (byEmail) keys.add(byEmail);
  return [...keys];
}

/**
 * Record the latest canonical account identities observed for each seat on `machine`
 * so automatic dispatch and failover selection enforce canonical identity exhaustion
 * fences across labels and hosts.
 */
export function recordMachineSeatIdentities(
  machine: string,
  rows: readonly ProviderRunnerAccountStatus[],
): void {
  let byRunner = machineSeatIdentities.get(machine);
  if (!byRunner) {
    byRunner = new Map();
    machineSeatIdentities.set(machine, byRunner);
  }
  for (const row of rows) {
    const byLabel = new Map<string, string[]>();
    const activeLabel = row.activeLabel ?? AMBIENT_ACCOUNT_LABEL;
    const hostKeys = keysForMirror(row.runner, row.usage);
    if (hostKeys.length) byLabel.set(activeLabel, hostKeys);
    for (const seat of row.seats ?? []) {
      const label = seat.seat?.profile;
      if (!label) continue;
      const keys = keysForMirror(row.runner, seat);
      if (keys.length) byLabel.set(label, keys);
    }
    byRunner.set(row.runner, byLabel);
  }
}

export function getSeatIdentitiesByLabel(
  machine: string,
  runner: string,
): ReadonlyMap<string, readonly string[]> {
  return machineSeatIdentities.get(machine)?.get(runner) ?? new Map();
}

export function clearSeatIdentityCache(): void {
  machineSeatIdentities.clear();
}
