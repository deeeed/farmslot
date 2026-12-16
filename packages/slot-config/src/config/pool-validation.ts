import {
  isReservedSlotVarName,
  type MachineDispatchPolicy,
  type PoolConfig,
  type PoolSlotMode,
  type SlotFixtureOverrides,
  slotFixtureOverridesProblems,
  type SlotTemplateVars,
  slotTemplateVarsProblems,
} from '@farmslot/protocol';

import { SlotConfigError } from '../error.js';

import type { RawPoolSlot } from './pool-types.js';
import { ENV_NAME_RE } from './validation-helpers.js';

// Browser/CDP resources are consumed by Node's standards-compliant fetch in the
// recipe harness and downstream project recipe runners. The Fetch standard blocks these
// ports before any network request is attempted; using one makes a live browser
// look like "zero CDP targets" to downstream readiness checks.
const FETCH_FORBIDDEN_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
  103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465,
  512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993,
  995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668,
  6669, 6697, 10080,
]);

export function isHttpFetchForbiddenPort(port: number): boolean {
  return FETCH_FORBIDDEN_PORTS.has(port);
}

export function assertFetchCompatibleCdpPort(slotId: string, rawPort: string): void {
  const cdpPort = Number(rawPort);
  if (!Number.isInteger(cdpPort) || cdpPort <= 0 || cdpPort > 65_535) {
    throw new Error(`Invalid cdp_port '${rawPort}' in slot ${slotId}`);
  }
  if (isHttpFetchForbiddenPort(cdpPort)) {
    throw new Error(
      `Invalid cdp_port ${cdpPort} in slot ${slotId}: this port is blocked by standards-compliant ` +
        'fetch clients used by CDP readiness checks. Use a non-forbidden port such as 7666.',
    );
  }
}

/** Reject a malformed dispatch policy instead of silently ranking or capping by it. */
export function normalizeRawMachineDispatch(
  raw: { readonly dispatch_priority?: unknown; readonly max_concurrent_runs?: unknown },
  poolConfig: string,
): MachineDispatchPolicy | undefined {
  const { dispatch_priority: priority, max_concurrent_runs: cap } = raw;
  if (priority !== undefined && (typeof priority !== 'number' || !Number.isSafeInteger(priority))) {
    throw new Error(`${poolConfig}: dispatch_priority must be an integer`);
  }
  if (cap !== undefined && (typeof cap !== 'number' || !Number.isSafeInteger(cap) || cap <= 0)) {
    throw new Error(`${poolConfig}: max_concurrent_runs must be a positive integer`);
  }
  if (priority === undefined && cap === undefined) return undefined;
  return {
    ...(priority !== undefined ? { dispatchPriority: priority } : {}),
    ...(cap !== undefined ? { maxConcurrentRuns: cap } : {}),
  };
}

/** Reject malformed opt-in capacity before exposing it to admission. */
export function normalizeRawReviewWorkspaces(
  raw: unknown,
  poolConfig: string,
): PoolConfig['reviewWorkspaces'] {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${poolConfig}: review_workspaces must be an object`);
  }
  const config = raw as Record<string, unknown>;
  if (Object.keys(config).some((key) => key !== 'max_concurrent')) {
    throw new Error(`${poolConfig}: review_workspaces only accepts max_concurrent`);
  }
  if (
    typeof config.max_concurrent !== 'number' ||
    !Number.isSafeInteger(config.max_concurrent) ||
    config.max_concurrent < 0
  ) {
    // 0 deliberately disables the host-memory default capacity.
    throw new Error(
      `${poolConfig}: review_workspaces.max_concurrent must be a non-negative integer`,
    );
  }
  return { maxConcurrent: config.max_concurrent };
}

/** A slot's effective mode: `enabled: false` disables it whatever `mode` says, then mode, then dispatch. */
export function effectiveSlotMode(slot: Pick<RawPoolSlot, 'mode' | 'enabled'>): PoolSlotMode {
  if (slot.enabled === false) return 'disabled';
  return slot.mode || 'dispatch';
}

/** Every problem with a pool slot's `fixture_overrides` and `vars`; shared by the loader and pool writers. */
export function slotOverridesProblems(
  slot: Pick<RawPoolSlot, 'fixture_overrides' | 'vars' | 'resources'>,
): string[] {
  const problems = [
    ...slotFixtureOverridesProblems(slot.fixture_overrides),
    ...slotTemplateVarsProblems(slot.vars),
  ];
  // A resource field already renders as {{field}}; a slot var with its name would be dead config.
  const resourceNames = new Set(
    Object.values(slot.resources ?? {}).flatMap((instance) =>
      Object.keys(instance).map((name) => name.toLowerCase()),
    ),
  );
  for (const name of Object.keys(slot.vars ?? {})) {
    if (!isReservedSlotVarName(name) && resourceNames.has(name.toLowerCase())) {
      problems.push(`vars.${name} collides with the slot resource field '${name.toLowerCase()}'`);
    }
  }
  return problems;
}

/** Refuse an invalid slot override up front: a fixture sync must never fall back to the shared default. */
export function validateSlotOverrides(
  slot: RawPoolSlot,
  machine: string,
): { fixtureOverrides?: SlotFixtureOverrides; templateVars?: SlotTemplateVars } {
  const problems = slotOverridesProblems(slot);
  if (problems.length > 0) {
    throw new SlotConfigError(
      'INVALID_SLOT_OVERRIDES',
      `pool ${machine}: slot ${slot.id} has invalid overrides: ${problems.join('; ')}`,
      { userAction: `Fix fixture_overrides / vars for slot ${slot.id} in pool/${machine}.json.` },
    );
  }
  const present = (map: Record<string, string> | undefined) =>
    map && Object.keys(map).length > 0 ? { ...map } : undefined;
  return { fixtureOverrides: present(slot.fixture_overrides), templateVars: present(slot.vars) };
}

// Values ship verbatim into shell exports on the machine, so reject anything
// that is not a plain string map and any name the shell would refuse.
export function validateMachineEnv(raw: unknown, machine: string): Record<string, string> {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`pool ${machine}: env must be an object of string values`);
  }
  for (const [name, value] of Object.entries(raw)) {
    if (!ENV_NAME_RE.test(name)) {
      throw new Error(`pool ${machine}: env name '${name}' is not a valid shell variable name`);
    }
    if (typeof value !== 'string') {
      throw new Error(`pool ${machine}: env.${name} must be a string`);
    }
    if (value.includes('\0')) {
      throw new Error(`pool ${machine}: env.${name} must not contain a NUL byte`);
    }
  }
  return Object.fromEntries(Object.entries(raw)) as Record<string, string>;
}

export function normalizeLocalName(value: string | undefined): string {
  return (value ?? '')
    .trim()
    .toLowerCase()
    .replace(/\.local$/, '');
}

/**
 * Whether a pool `host`/`machine` names this OS hostname: loopback, `<short>.local`, or the
 * machine name. A bare SSH alias host on another machine name is remote. Mirrors bash is_local().
 */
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

/**
 * `env` shared by the pools on the host named `hostname` (see isLocalForHostname). A key
 * those pools disagree on is left out rather than picked by file order.
 */
export function localPoolEnv(
  pools: readonly { machine?: string; host?: string; env?: unknown }[],
  hostname: string,
): Record<string, string> {
  const poolEnv: Record<string, string> = {};
  const conflicts = new Set<string>();
  for (const pool of pools) {
    if (!isLocalForHostname(pool.host, pool.machine, hostname)) continue;
    for (const [name, value] of Object.entries(validateMachineEnv(pool.env, pool.machine ?? ''))) {
      if (Object.hasOwn(poolEnv, name) && poolEnv[name] !== value) conflicts.add(name);
      else poolEnv[name] = value;
    }
  }
  for (const name of conflicts) delete poolEnv[name];
  return poolEnv;
}
