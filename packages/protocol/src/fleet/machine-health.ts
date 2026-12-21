import type { MachineHealth, ProviderCliHealth } from '../contracts/slots.js';

import { machineDiskStatus } from './disk-space.js';

/** Provider CLIs that failed their check or are not verified. */
export function failingProviderCliHealth(
  entries: readonly ProviderCliHealth[] | undefined,
): ProviderCliHealth[] {
  if (!entries?.length) return [];
  return entries.filter(
    (entry) => !entry.ok || (entry.status !== undefined && entry.status !== 'verified'),
  );
}

/**
 * Whether a Fleet host needs attention: offline, short on headroom, a failing provider or worker
 * CLI, TCP pressure, or a disk alert. Clients show this on the host header, not on its slots.
 */
export function isFleetMachineUnhealthy(machine: MachineHealth | undefined): boolean {
  if (!machine) return false;
  if (!machine.online) return true;
  if (machine.headroom !== 'green') return true;
  if (failingProviderCliHealth(machine.providerCliHealth).length > 0) return true;
  if (machine.workerCliHealth && !machine.workerCliHealth.ok) return true;
  const tcpSeverity = machine.system?.tcp?.severity;
  if (tcpSeverity === 'warning' || tcpSeverity === 'critical') return true;
  return (machineDiskStatus(machine)?.level ?? 'ok') !== 'ok';
}
