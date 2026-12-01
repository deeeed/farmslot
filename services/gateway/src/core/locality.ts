import os from 'node:os';

function normalizeLocalName(value: string | undefined): string {
  return (value ?? '')
    .trim()
    .toLowerCase()
    .replace(/\.local$/, '');
}

const localHostname = os.hostname().trim().toLowerCase();

/** Pure locality check against an explicit OS hostname (exported for tests). */
export function isLocalForHostname(
  host: string | undefined,
  machine: string | undefined,
  currentHostname: string | undefined,
): boolean {
  const normalizedHost = (host ?? '').trim().toLowerCase();
  const normalizedMachine = (machine ?? '').trim().toLowerCase();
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
export function isLocal(host: string | undefined, machine: string | undefined): boolean {
  return isLocalForHostname(host, machine, localHostname);
}

/**
 * Pure execution-node compatibility check against an explicit OS hostname.
 * Pre-fix macOS gateways whose os.hostname() ended in `.local` recorded `vars.machine`
 * instead of `'local'` for local non-loopback slots whose machine matched this host;
 * accept those bindings so existing saved routes keep working across upgrades without
 * admitting a cross-host move to `localhost`.
 */
export function executionNodeMatchesSlotForHostname(
  vars: { host: string; machine: string },
  executionNodeId: string,
  currentHostname: string,
): boolean {
  const local = isLocalForHostname(vars.host, vars.machine, currentHostname);
  if (!local) return executionNodeId === vars.machine;
  if (executionNodeId === 'local') return true;
  const currentFull = (currentHostname ?? '').trim().toLowerCase();
  const currentShort = normalizeLocalName(currentFull);
  const normalizedHost = (vars.host ?? '').trim().toLowerCase();
  const normalizedMachine = (vars.machine ?? '').trim().toLowerCase();
  const isLegacyDotLocalBinding =
    currentFull.endsWith('.local') &&
    currentShort.length > 0 &&
    normalizedHost !== 'localhost' &&
    normalizedHost !== '127.0.0.1' &&
    (normalizedHost === currentFull ||
      normalizedMachine === currentShort ||
      normalizedMachine === currentFull);
  return isLegacyDotLocalBinding && executionNodeId === vars.machine;
}

/** True when a recorded native executionNodeId still belongs to this slot. */
export function executionNodeMatchesSlot(
  vars: { host: string; machine: string },
  executionNodeId: string,
): boolean {
  return executionNodeMatchesSlotForHostname(vars, executionNodeId, localHostname);
}
