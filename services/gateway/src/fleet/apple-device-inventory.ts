// Parsers for the two Xcode tools that list iPhones, iPads and simulators, as JSON.
import { type DeviceInventoryEntry, isRuntimeCapabilityTargetValue } from '@farmslot/protocol';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * `xcrun simctl list devices -j`.
 *
 * Each simulator yields TWO entries: one under `simulator` (its name, which is
 * what pool JSON and `{{simulator}}` carry) and one under `udid`. Both are legal
 * re-target identities for the same device, and an operator picking from the
 * list must be able to send either.
 *
 * Unavailable runtimes are dropped: `isAvailable: false` means the runtime is
 * not installed, so booting it would fail — offering it as a target would
 * reproduce exactly the failure this inventory exists to prevent.
 */
export function parseSimctlDevices(stdout: string): DeviceInventoryEntry[] {
  const parsed: unknown = JSON.parse(stdout);
  const byRuntime = isRecord(parsed) ? parsed.devices : undefined;
  if (!isRecord(byRuntime)) return [];
  const entries: DeviceInventoryEntry[] = [];
  for (const devices of Object.values(byRuntime)) {
    if (!Array.isArray(devices)) continue;
    for (const record of devices) {
      if (!isRecord(record)) continue;
      if (record.isAvailable === false) continue;
      const udid = typeof record.udid === 'string' ? record.udid : '';
      const name = typeof record.name === 'string' ? record.name : '';
      const state = typeof record.state === 'string' ? record.state : 'unknown';
      if (!udid || !name) continue;
      if (isRuntimeCapabilityTargetValue(name)) {
        entries.push({ platform: 'ios', key: 'simulator', identity: name, name, state });
      }
      if (isRuntimeCapabilityTargetValue(udid)) {
        entries.push({ platform: 'ios', key: 'udid', identity: udid, name, state });
      }
    }
  }
  return entries;
}

/**
 * `xcrun devicectl list devices`: the iPhones and iPads this Mac was paired with.
 *
 * It also repeats every simulator, which `simctl` already answers for. The state is its tunnel
 * state unchanged: `connected`, `disconnected` or `unavailable`.
 */
export function parseDevicectlDevices(stdout: string): DeviceInventoryEntry[] {
  const parsed: unknown = JSON.parse(stdout);
  const result = isRecord(parsed) ? parsed.result : undefined;
  if (!isRecord(result) || !Array.isArray(result.devices)) return [];
  return result.devices.flatMap((device): DeviceInventoryEntry[] => {
    if (!isRecord(device)) return [];
    // `properties` replaces the three dictionaries older Xcode versions report.
    const properties = isRecord(device.properties) ? device.properties : {};
    const pick = (name: string, legacy: string) =>
      [properties[name], device[legacy]].filter(isRecord);
    const read = (from: Record<string, unknown>[], key: string) =>
      from.map((group) => group[key]).find((value) => typeof value === 'string' && value !== '');
    const hardware = pick('hardware', 'hardwareProperties');
    const connection = pick('connection', 'connectionProperties');
    const udid = read(hardware, 'udid');
    if (read(hardware, 'reality') !== 'physical' || !isRuntimeCapabilityTargetValue(udid))
      return [];
    if (!['iOS', 'iPadOS'].includes(String(read(hardware, 'platform')))) return [];
    const name =
      read(pick('state', 'deviceProperties'), 'name') ?? read(hardware, 'marketingName') ?? udid;
    const state = read(connection, 'state') ?? read(connection, 'tunnelState') ?? 'unknown';
    return [
      { platform: 'ios', key: 'udid', identity: udid, name: String(name), state: String(state) },
    ];
  });
}
