// screen-simulator.ts — iOS Simulator and browser window helpers for capture targets:
// booted-simulator UDID lookup, simulator viewer (Device Hub or Simulator.app) resolution and
// background open, headless browser check.

import { statSync } from 'node:fs';
import path from 'node:path';

import { execFileAsync, screenHooks } from './screen-hooks.js';
import type { SimulatorViewer } from './screen-types.js';

const SIMCTL_LIST_TIMEOUT_MS = 6_000;
const SIMULATOR_OPEN_TIMEOUT_MS = 5_000;

const SIMULATOR_START_SESSION_JXA = [
  'ObjC.import("Foundation");',
  'function run(argv) {',
  '  var info = $.NSMutableDictionary.dictionary;',
  '  info.setObjectForKey($(argv[0]), $("deviceUDID"));',
  '  info.setObjectForKey($.NSUUID.UUID.UUIDString, $("sessionUUID"));',
  '  $.NSDistributedNotificationCenter.defaultCenter',
  '    .postNotificationNameObjectUserInfoDeliverImmediately(',
  '      $("com.apple.iphonesimulator.startSession"),',
  '      $(),',
  '      info,',
  '      true',
  '    );',
  '}',
].join('\n');

export function isSimulatorWindowMissingError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /no window matching .+ in (?:Simulator|Device ?Hub)\b/i.test(msg);
}

/** App names that mean "this node's simulator viewer", whichever app that is. Gateways before
 *  Device Hub support always send `Simulator`. */
export function isSimulatorViewerName(appName: string): boolean {
  return /^(?:Simulator|Device ?Hub)$/.test(appName);
}

function viewerAt(appPath: string): SimulatorViewer | null {
  if (!path.isAbsolute(appPath)) return null;
  if (!statSync(appPath, { throwIfNoEntry: false })?.isDirectory()) return null;
  const bundle = path.basename(appPath);
  if (bundle === 'DeviceHub.app') return { kind: 'device-hub', appName: 'Device Hub', appPath };
  if (bundle === 'Simulator.app') return { kind: 'simulator', appName: 'Simulator', appPath };
  return null;
}

/** Same choice as mm-harness `open-device.sh`, so both open one window in one app: a valid
 *  `MM_HARNESS_SIMULATOR_APP`, else the selected Xcode's DeviceHub.app (27+) or Simulator.app. */
export async function resolveSimulatorViewer(): Promise<SimulatorViewer | null> {
  const hook = screenHooks().resolveSimulatorViewer;
  if (hook) return hook();
  const preferred = viewerAt((process.env.MM_HARNESS_SIMULATOR_APP ?? '').replace(/\/+$/, ''));
  if (preferred) return preferred;
  let developerDir: string;
  try {
    developerDir = (await execFileAsync('xcode-select', ['-p'])).trim();
  } catch (err) {
    // No selected Xcode: an open window can still be captured by the requested app name, and
    // opening a missing one reports that there is no viewer.
    console.warn(
      `[screen] simulator-viewer-unresolved ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
  return (
    viewerAt(path.resolve(developerDir, '../Applications/DeviceHub.app')) ??
    viewerAt(path.join(developerDir, 'Applications/Simulator.app'))
  );
}

export type BootedSimulatorLookupResult =
  | { status: 'found'; udid: string; name: string }
  | { status: 'not_found' }
  | { status: 'error'; reason: string };

async function findBootedSimulator(wanted: string): Promise<{ udid: string; name: string } | null> {
  const hook = screenHooks().findBootedSimulatorUdid;
  if (hook) {
    const udid = await hook(wanted);
    return udid ? { udid, name: wanted } : null;
  }
  const stdout = await execFileAsync(
    'xcrun',
    ['simctl', 'list', 'devices', 'booted', '-j'],
    SIMCTL_LIST_TIMEOUT_MS,
  );
  const parsed = JSON.parse(stdout) as {
    devices?: Record<string, Array<{ name?: string; udid?: string; state?: string }>>;
  };
  if (!parsed.devices || typeof parsed.devices !== 'object') return null;
  for (const list of Object.values(parsed.devices)) {
    if (!Array.isArray(list)) continue;
    for (const device of list) {
      if (
        device?.state === 'Booted' &&
        typeof device.udid === 'string' &&
        (device.name === wanted || device.udid === wanted)
      ) {
        return { udid: device.udid, name: device.name ?? wanted };
      }
    }
  }
  return null;
}

/** Finds it by name or UDID. Its window carries the name, so callers select the window by that. */
export async function lookupBootedSimulator(
  name: string,
  slotId: string,
): Promise<BootedSimulatorLookupResult> {
  try {
    const simulator = await findBootedSimulator(name);
    return simulator ? { status: 'found', ...simulator } : { status: 'not_found' };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.warn(`[screen] simulator-lookup-failed slot=${slotId} name=${name} ${reason}`);
    return { status: 'error', reason };
  }
}

let simulatorOpenChain: Promise<void> = Promise.resolve();

async function isSimulatorAppRunning(): Promise<boolean> {
  try {
    await execFileAsync('pgrep', ['-x', 'Simulator'], 2_000);
    return true;
  } catch (err) {
    const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
    // `pgrep` exits with status 1 only when no matching process exists.
    // Any other failure (ENOENT, timeout, status >= 2) is a probe failure — conservatively
    // treat Simulator as potentially running so we still post the startSession notification.
    if (code === 1 || code === '1') return false;
    return true;
  }
}

async function openViewerSerialized(
  viewer: SimulatorViewer,
  udid: string,
  isCancelled?: () => boolean,
): Promise<void> {
  if (isCancelled?.()) return;
  if (viewer.kind === 'device-hub') {
    // Device Hub selects a device window by URL, whether or not it is already running.
    await execFileAsync(
      'open',
      ['-g', '-a', viewer.appPath, `devices://device/open?id=${udid}`],
      SIMULATOR_OPEN_TIMEOUT_MS,
    );
    return;
  }
  const alreadyRunning = await isSimulatorAppRunning();
  if (isCancelled?.()) return;
  // Always call `open` so a cold launch starts Simulator.app on the target UDID
  // (and a racing exit before startSession still brings Simulator.app up).
  await execFileAsync(
    'open',
    ['-g', '-a', viewer.appPath, '--args', '-CurrentDeviceUDID', udid],
    SIMULATOR_OPEN_TIMEOUT_MS,
  );
  if (alreadyRunning) {
    if (isCancelled?.()) return;
    // LaunchServices ignores `--args -CurrentDeviceUDID` when Simulator.app is already running.
    // Notify the running Simulator.app's SimulatorAppNotificationManager to open this UDID's window
    // without disrupting other open simulator windows or spawning a duplicate process.
    await execFileAsync(
      'osascript',
      ['-l', 'JavaScript', '-e', SIMULATOR_START_SESSION_JXA, udid],
      SIMULATOR_OPEN_TIMEOUT_MS,
    );
  }
}

function defaultOpenViewer(
  viewer: SimulatorViewer,
  udid: string,
  isCancelled?: () => boolean,
): Promise<void> {
  // Serialize concurrent opens (e.g. Stream All on 2 headless simulators while Simulator.app
  // is closed) so the second UDID observes the launched Simulator.app and posts startSession.
  const run = simulatorOpenChain.then(() => openViewerSerialized(viewer, udid, isCancelled));
  // The chain only orders opens; `run` reports each failure to its own caller.
  simulatorOpenChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export async function openSimulatorGui(
  viewer: SimulatorViewer,
  udid: string,
  isCancelled?: () => boolean,
): Promise<void> {
  const openHook = screenHooks().openSimulatorApp;
  if (openHook) {
    if (isCancelled?.()) return;
    await openHook(udid);
    return;
  }
  await defaultOpenViewer(viewer, udid, isCancelled);
}

async function defaultIsHeadlessBrowserProcess(pid: number): Promise<boolean> {
  try {
    const args = await execFileAsync('ps', ['-p', String(pid), '-o', 'args=']);
    return /(?:^|\s)--headless(?:=|\s|$)/.test(args);
  } catch {
    return false;
  }
}

export async function checkHeadlessBrowserProcess(pid: number): Promise<boolean> {
  try {
    return await (screenHooks().isHeadlessBrowserProcess ?? defaultIsHeadlessBrowserProcess)(pid);
  } catch {
    return false;
  }
}
