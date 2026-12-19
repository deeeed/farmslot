// `xcrun simctl` reads shared by simulator input and tools. Every call names one UDID.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import {
  DeviceControlRefusal,
  type DeviceIdentity,
  type DeviceOrientation,
} from '@farmslot/protocol';

import { parseUiOrientation } from './ios-orientation.js';

const run = promisify(execFile);
const READ_TIMEOUT_MS = 10_000;

export interface SimulatorDevice {
  udid: string;
  name: string;
  state: string;
}

export async function simctl(args: readonly string[], timeout = READ_TIMEOUT_MS): Promise<string> {
  const { stdout } = await run('xcrun', ['simctl', ...args], {
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
}

/** A name may belong to several simulators: only a single match, or a single booted one, binds. */
export async function resolveSimulator(identity: DeviceIdentity): Promise<SimulatorDevice> {
  const listed = JSON.parse(await simctl(['list', 'devices', 'available', '-j'])) as {
    devices?: Record<string, SimulatorDevice[]>;
  };
  const matches = Object.values(listed.devices ?? {})
    .flat()
    .filter((device) =>
      identity.key === 'udid' ? device.udid === identity.value : device.name === identity.value,
    );
  const booted = matches.filter((device) => device.state === 'Booted');
  const device = matches.length === 1 ? matches[0] : booted.length === 1 ? booted[0] : undefined;
  if (device) return { udid: device.udid, name: device.name, state: device.state };
  if (matches.length === 0) throw new Error(`No simulator matches ${identity.value}`);
  throw new DeviceControlRefusal(
    'AMBIGUOUS_SIMULATOR_WINDOW',
    `${matches.length} simulators are named ${identity.value}; configure a UDID.`,
  );
}

/** What the built-in screen shows now; null when simctl gives no single answer. */
export async function readUiOrientation(udid: string): Promise<DeviceOrientation | null> {
  return parseUiOrientation(await simctl(['io', udid, 'enumerate']));
}
