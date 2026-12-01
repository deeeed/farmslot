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
  const currentFull = currentHostname.trim().toLowerCase();
  const currentShort = normalizeLocalName(currentFull);
  return (
    normalizedHost === 'localhost' ||
    normalizedHost === '127.0.0.1' ||
    (currentFull.length > 0 && normalizedHost === currentFull) ||
    (currentShort.length > 0 &&
      (normalizedHost === currentShort ||
        normalizedHost === `${currentShort}.local` ||
        normalizedMachine === currentShort ||
        normalizedMachine === `${currentShort}.local`))
  );
}

/** Mirrors bash is_local() for an execution host or machine. */
export function isLocal(host: string, machine: string): boolean {
  return isLocalForHostname(host, machine, localHostname);
}
