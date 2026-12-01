import os from 'node:os';

function normalizeLocalName(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/\.local$/, '');
}

const localHostname = os.hostname().trim().toLowerCase();

/** Pure locality check against an explicit OS hostname (exported for tests). */
export function isLocalForHostname(
  host: string,
  machine: string,
  currentHostname: string,
): boolean {
  const normalizedHost = host.trim().toLowerCase();
  const normalizedMachine = machine.trim().toLowerCase();
  const currentShort = normalizeLocalName(currentHostname);
  return (
    normalizedHost === 'localhost' ||
    normalizedHost === '127.0.0.1' ||
    (currentShort.length > 0 &&
      (normalizedHost === `${currentShort}.local` ||
        normalizedMachine === currentShort ||
        normalizedMachine === `${currentShort}.local`))
  );
}

/** Mirrors bash is_local() for an execution host or machine. */
export function isLocal(host: string, machine: string): boolean {
  return isLocalForHostname(host, machine, localHostname);
}

/**
 * Pure execution-node compatibility check against an explicit OS hostname.
 * Pre-fix macOS gateways whose os.hostname() ended in `.local` recorded `vars.machine`
 * instead of `'local'` for local slots; accept both so existing saved bindings keep
 * their recorded route across upgrades without rejecting recovery, parking, or handoff.
 */
export function executionNodeMatchesSlotForHostname(
  vars: { host: string; machine: string },
  executionNodeId: string,
  currentHostname: string,
): boolean {
  if (isLocalForHostname(vars.host, vars.machine, currentHostname)) {
    return executionNodeId === 'local' || executionNodeId === vars.machine;
  }
  return executionNodeId === vars.machine;
}

/** True when a recorded native executionNodeId still belongs to this slot. */
export function executionNodeMatchesSlot(
  vars: { host: string; machine: string },
  executionNodeId: string,
): boolean {
  return executionNodeMatchesSlotForHostname(vars, executionNodeId, localHostname);
}
