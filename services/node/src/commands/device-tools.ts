// The device tool executor (ADR-081 §4.2-4.3). iOS goes through `simctl` argv and idb, Android
// through direct adb subcommands, or `adb shell` with validated and quoted values. A tool that
// ran and failed answers `ok: false`; a request that must not run is a DeviceControlRefusal.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import {
  DeviceControlRefusal,
  type DeviceOrientation,
  type NodeDeviceToolParams,
  type NodeDeviceToolResult,
  redactDeepLink,
} from '@farmslot/protocol';

import { digestBuild, resolveBuild, withSealedBuild } from './device-build.js';
import {
  ANDROID_PERMISSIONS,
  ANDROID_USER_ROTATION,
  requireAppId,
  requireCoordinates,
  requireDeepLink,
  shellQuote,
  SIMCTL_PRIVACY,
} from './device-tool-values.js';
import { acquireIdbCompanion, releaseIdbCompanion } from './idb-companion.js';
import { hidOrientation, hidShake } from './idb-hid-codec.js';
import { readUiOrientation, resolveSimulator, simctl } from './ios-simctl.js';
import type { AdbRunner } from './scrcpy-forwards.js';
import { resolveAdbRunner } from './screen-android.js';
import { screenshotForSlot } from './screen-screenshot.js';
import { notifySourceGeneration } from './screen-source-events.js';

const run = promisify(execFile);
const TOOL_TIMEOUT_MS = 15_000;
const BOOT_TIMEOUT_MS = 120_000;
const INSTALL_TIMEOUT_MS = 180_000;
const ROTATION_SETTLE_MS = 600;
const DETAIL_MAX_CHARS = 500;

type ToolAction = NodeDeviceToolParams['action'];
const done = (detail?: string): NodeDeviceToolResult => ({
  ok: true,
  ...(detail ? { detail } : {}),
});
const unsupported = (message: string) => new DeviceControlRefusal('TOOL_UNSUPPORTED', message);

/** What the tool itself said; `execFile` messages repeat the command line, which is not needed. */
function failureDetail(error: unknown): string {
  const { stderr, message } = error as { stderr?: unknown; message?: unknown };
  const said = typeof stderr === 'string' ? stderr.trim() : '';
  return (said || String(message ?? error)).slice(0, DETAIL_MAX_CHARS);
}

// ─── iOS ───

/** Rotation and shake have no simctl verb; idb reaches the simulator without its window. */
async function sendIdbEvent(udid: string, event: Buffer): Promise<void> {
  let companion;
  try {
    companion = await acquireIdbCompanion(udid);
  } catch (error) {
    if (!(error instanceof DeviceControlRefusal)) throw error;
    throw unsupported(`this needs a verified idb_companion. ${error.message}`);
  }
  try {
    await companion.sendHid([event]);
  } finally {
    await releaseIdbCompanion(companion);
  }
}

async function rotateSimulator(
  udid: string,
  orientation: DeviceOrientation,
): Promise<NodeDeviceToolResult> {
  await sendIdbEvent(udid, hidOrientation(orientation));
  await new Promise((resolve) => setTimeout(resolve, ROTATION_SETTLE_MS));
  // A 180° turn keeps the video size, so the capture itself would not report a change.
  notifySourceGeneration(`ios:${udid}`);
  const shown = await readUiOrientation(udid);
  return done(
    shown === orientation ? undefined : `The app on screen stays ${shown ?? 'as it was'}.`,
  );
}

async function iosTool(udid: string, state: string, action: ToolAction) {
  switch (action.tool) {
    case 'boot':
      // Also waits for a boot already under way; returns at once when booted.
      await simctl(['bootstatus', udid, '-b'], BOOT_TIMEOUT_MS);
      return done();
    case 'shutdown':
      if (state !== 'Shutdown') await simctl(['shutdown', udid], BOOT_TIMEOUT_MS);
      return done();
    case 'dark-mode':
      await simctl(['ui', udid, 'appearance', action.enabled ? 'dark' : 'light']);
      return done();
    case 'rotate':
      return rotateSimulator(udid, action.orientation);
    case 'shake':
      await sendIdbEvent(udid, hidShake());
      return done();
    case 'deep-link':
      await simctl(['openurl', udid, requireDeepLink('ios', action.url)], TOOL_TIMEOUT_MS);
      return done(`Opened ${redactDeepLink(action.url)}`);
    case 'mock-location': {
      const { lat, lon } = requireCoordinates(action.lat, action.lon);
      await simctl(['location', udid, 'set', `${lat},${lon}`]);
      return done();
    }
    case 'permissions': {
      const service = SIMCTL_PRIVACY[action.service];
      if (!service) throw unsupported(`simctl cannot change ${action.service} access.`);
      const op = action.op === 'grant' ? 'grant' : 'revoke';
      await simctl(['privacy', udid, op, service, requireAppId('ios', action.appId)]);
      return done();
    }
    case 'screenshot':
      return screenshot({ platform: 'ios', simulatorUdid: udid });
    case 'install-build':
      return withSealedBuild('ios', action.artifact, async (sealed) => {
        await simctl(['install', udid, sealed], INSTALL_TIMEOUT_MS);
        return done();
      });
    case 'digest-build':
      return digest('ios', action.path);
  }
}

// ─── Android ───

const isEmulator = (serial: string) => /^emulator-\d+$/.test(serial);

async function androidTool(adb: AdbRunner, serial: string, action: ToolAction) {
  const direct = (args: readonly string[], timeout = TOOL_TIMEOUT_MS) =>
    run(adb.adb, ['-s', serial, ...args], { env: adb.env, timeout });
  const shell = (...tokens: string[]) => direct(['shell', tokens.map(shellQuote).join(' ')]);
  switch (action.tool) {
    case 'boot':
      throw unsupported('an adb serial does not say which emulator to start.');
    case 'shutdown':
      if (!isEmulator(serial)) throw unsupported('a physical phone is not powered off remotely.');
      await direct(['emu', 'kill']);
      return done();
    case 'dark-mode':
      await shell('cmd', 'uimode', 'night', action.enabled ? 'yes' : 'no');
      return done();
    case 'rotate': {
      const rotation = ANDROID_USER_ROTATION[action.orientation];
      if (!rotation) throw new DeviceControlRefusal('INPUT_INVALID', 'unknown orientation.');
      await shell('settings', 'put', 'system', 'accelerometer_rotation', '0');
      await shell('settings', 'put', 'system', 'user_rotation', rotation);
      return done('Auto-rotate is now off.');
    }
    case 'shake':
      throw unsupported('Android has no shake command.');
    case 'deep-link': {
      const url = requireDeepLink('android', action.url);
      await shell('am', 'start', '-a', 'android.intent.action.VIEW', '-d', url);
      return done(`Opened ${redactDeepLink(url)}`);
    }
    case 'mock-location': {
      if (!isEmulator(serial)) throw unsupported('only an emulator takes a mock location.');
      const { lat, lon } = requireCoordinates(action.lat, action.lon);
      await direct(['emu', 'geo', 'fix', lon, lat]);
      return done();
    }
    case 'permissions': {
      const appId = requireAppId('android', action.appId);
      const op = action.op === 'grant' ? 'grant' : 'revoke';
      const permissions = ANDROID_PERMISSIONS[action.service];
      if (!permissions) throw new DeviceControlRefusal('INPUT_INVALID', 'unknown permission.');
      for (const name of permissions) await shell('pm', op, appId, `android.permission.${name}`);
      return done();
    }
    case 'screenshot':
      return screenshot({ platform: 'android', androidSerial: serial });
    case 'install-build':
      return withSealedBuild('android', action.artifact, async (sealed) => {
        await direct(['install', '-r', sealed], INSTALL_TIMEOUT_MS);
        return done();
      });
    case 'digest-build':
      return digest('android', action.path);
  }
}

// ─── shared ───

/** Full size and PNG: `maxWidth: 0` turns the thumbnail scaling off. */
async function screenshot(params: Record<string, unknown>): Promise<NodeDeviceToolResult> {
  const { data, width, height } = await screenshotForSlot({ ...params, maxWidth: 0 });
  return { ok: true, image: { data, width, height } };
}

async function digest(platform: 'ios' | 'android', named: string): Promise<NodeDeviceToolResult> {
  return { ok: true, sha256: await digestBuild(await resolveBuild(platform, named)) };
}

async function runTool(params: NodeDeviceToolParams): Promise<NodeDeviceToolResult> {
  const { platform, identity, action } = params;
  let result: NodeDeviceToolResult | undefined;
  if (platform === 'ios' && identity.key !== 'adb_serial') {
    const { udid, state } = await resolveSimulator(identity);
    result = await iosTool(udid, state, action);
  } else if (platform === 'android' && identity.key === 'adb_serial') {
    result = await androidTool(await resolveAdbRunner(), identity.value, action);
  }
  if (result) return result;
  throw unsupported(`${platform} has no ${action.tool} through ${identity.key}.`);
}

export async function runDeviceTool(params: NodeDeviceToolParams): Promise<NodeDeviceToolResult> {
  try {
    return await runTool(params);
  } catch (error) {
    if (error instanceof DeviceControlRefusal) throw error;
    // The tool's own words can repeat the link, so a failed deep link says only which one.
    const detail =
      params.action.tool === 'deep-link'
        ? `Could not open ${redactDeepLink(params.action.url)}`
        : failureDetail(error);
    return { ok: false, detail };
  }
}
