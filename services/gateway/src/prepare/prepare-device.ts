import type { ExecResult, SlotStatus } from '@farmslot/protocol';

import { execArgvOnSlot, execOnSlot, isLocal, loadSlotVars, type SlotVars } from '../core/index.js';
import { getNode } from '../fleet/machine-registry.js';

/** The tool answered, and the simulator or AVD this slot declares is not usable on its host. */
export class SlotDeviceMissingError extends Error {
  constructor(
    message: string,
    readonly slotId: string,
  ) {
    super(message);
    this.name = 'SlotDeviceMissingError';
  }
}

const PREPARE_TIMEOUT_MS = 30_000;
const PREFLIGHT_TIMEOUT_MS = 10_000;

/** The simulator name or udid, or the AVD, that prepare will boot; undefined for other slots. */
function declaredDevice(vars: SlotVars): string | undefined {
  if (vars.platform === 'ios') return vars.resourceVars.simulator || undefined;
  if (vars.platform === 'android') return vars.resourceVars.avd || undefined;
  return undefined;
}

/** Device inventory does not depend on the slot checkout existing, so it runs from `/`. */
function readDevices(vars: SlotVars, timeout: number): Promise<ExecResult> {
  return vars.platform === 'ios'
    ? execArgvOnSlot(vars, ['xcrun', 'simctl', 'list', 'devices', '-j'], { cwd: '/', timeout })
    : execOnSlot(
        vars,
        '"${ANDROID_HOME:-$HOME/Android/Sdk}/cmdline-tools/latest/bin/avdmanager" list avd -c',
        { cwd: '/', timeout },
      );
}

export async function checkPrepareDevice(vars: SlotVars): Promise<string | null> {
  const device = declaredDevice(vars);
  return device ? findDevice(vars, device, await readDevices(vars, PREPARE_TIMEOUT_MS)) : null;
}

/**
 * Slots whose declared simulator or AVD does not exist on their host, with the reason, read before
 * any of them is claimed. One inventory read per host and platform; none for other slots. Only a
 * host that answered can refuse a slot: an unread inventory leaves the verdict to prepare.
 */
export async function missingSlotDevices(
  slots: readonly (Pick<SlotStatus, 'slot'> & Partial<Pick<SlotStatus, 'platform'>>)[],
): Promise<Map<string, SlotDeviceMissingError>> {
  const reads = new Map<string, Promise<ExecResult>>();
  const missing = new Map<string, SlotDeviceMissingError>();
  await Promise.all(
    slots.map(async ({ slot, platform }) => {
      if (platform && platform !== 'ios' && platform !== 'android') return;
      try {
        const vars = await loadSlotVars(slot);
        const device = declaredDevice(vars);
        if (!device || (!isLocal(vars.host, vars.machine) && !getNode(vars.machine))) return;
        const key = `${vars.machine}:${vars.platform}`;
        const read = reads.get(key) ?? readDevices(vars, PREFLIGHT_TIMEOUT_MS);
        reads.set(key, read);
        findDevice(vars, device, await read);
      } catch (error) {
        if (error instanceof SlotDeviceMissingError) missing.set(slot, error);
        else
          console.warn(
            `[device-preflight] ${slot} not checked, prepare will: ${error instanceof Error ? error.message : String(error)}`,
          );
      }
    }),
  );
  return missing;
}

function findDevice(vars: SlotVars, device: string, result: ExecResult): string {
  const missing = (reason: string) =>
    new SlotDeviceMissingError(
      `${reason}. Slot ${vars.slotId} declares it: create it on ${vars.machine} or correct the slot's pool config`,
      vars.slotId,
    );
  if (vars.platform === 'ios') {
    if (result.exitCode !== 0) {
      throw new Error(
        `Simulator inventory failed on ${vars.machine} (exit ${result.exitCode}): ${result.stderr || result.stdout}`,
      );
    }
    const inventory = JSON.parse(result.stdout) as {
      devices?: Record<
        string,
        Array<{ name?: string; udid?: string; isAvailable?: boolean; availabilityError?: string }>
      >;
    };
    if (
      !inventory.devices ||
      typeof inventory.devices !== 'object' ||
      Array.isArray(inventory.devices) ||
      !Object.values(inventory.devices).every(Array.isArray)
    ) {
      throw new Error(
        `Invalid simulator inventory on ${vars.machine}: expected devices grouped by runtime`,
      );
    }
    const matches = Object.values(inventory.devices)
      .flat()
      .filter((entry) => entry?.name === device || entry?.udid === device);
    if (!matches.length) throw missing(`Simulator '${device}' not found on ${vars.machine}`);
    if (!matches.some((entry) => entry.isAvailable === true)) {
      throw missing(
        `Simulator '${device}' unavailable on ${vars.machine}: ${matches.map((entry) => entry.availabilityError || 'runtime unavailable').join('; ')}`,
      );
    }
    return `Simulator ${device} found`;
  }
  if (result.exitCode !== 0) {
    throw new Error(
      `AVD inventory failed on ${vars.machine} (exit ${result.exitCode}): ${result.stderr || result.stdout}`,
    );
  }
  if (!result.stdout.split(/\r?\n/).includes(device))
    throw missing(`AVD '${device}' not found on ${vars.machine}`);
  return `AVD ${device} found`;
}
