// Record the selected simulator's visible window, and only while it shows that simulator's screen;
// retain native capture when unavailable.
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

import { captureHelperPath } from '@farmslot/protocol/node/capture-helper-path';
import {
  type ActiveVideoRecording,
  captureHelperSnapshot,
  createCaptureHelperVideoRecorder,
  errorMessage,
  manifestTarget,
  type RecordingTarget,
  type VideoRecorder,
  type VideoRecorderDoctorOptions,
} from '@farmslot/recipe-runner';

import { type DeviceDiscoveryError, listIosSimulators } from './devices.js';
import { type MirrorState, readMirror, SimulatorScreenError } from './simulator-mirror.js';

const exec = promisify(execFile);
const DEVICE_HUB = 'com.apple.dt.Devices';
const MIRROR_CHECKS = 3;
const MIRROR_RECHECK_MS = 1000;
type WindowTarget = Extract<RecordingTarget, { kind: 'window-id' }>;
/** Reads the window from the active recording's own stream when that can take a snapshot. */
type Mirror = (active?: ActiveVideoRecording) => Promise<MirrorState>;
type Selection =
  | { kind: 'window'; target: WindowTarget; recorder: VideoRecorder; mirror: Mirror }
  | { kind: 'native'; reason: string };
interface HostCapture {
  path: string;
  recorder: VideoRecorder;
}
interface NamedSimulator {
  id: string;
  name: string;
}
interface ViewerWindow {
  id: string;
  app: string;
}

export function createVisibleSimulatorRecorder(
  simulator: string,
  fallback: VideoRecorder,
): VideoRecorder {
  let helper: HostCapture | undefined;
  let selection: Selection | undefined;
  let recording: { outputPath: string; selection: Selection } | undefined;

  // Only a recording may reopen the simulator's window or wait for it; doctor just looks.
  const select = async (
    options: VideoRecorderDoctorOptions | undefined,
    forRecording: boolean,
  ): Promise<Selection> => {
    const errors: DeviceDiscoveryError[] = [];
    const devices = listIosSimulators('available', errors);
    const discoveryError = errors[0];
    if (discoveryError)
      return (selection = {
        kind: 'native',
        reason: `${discoveryError.message} Check: ${discoveryError.userAction}`,
      });
    const booted = devices.filter((device) => device.state === 'Booted');
    const matches = devices.filter(
      (device) =>
        device.id === simulator ||
        device.name === simulator ||
        (simulator === 'booted' && device.state === 'Booted' && booted.length === 1),
    );
    const device = matches.length === 1 ? matches[0] : undefined;
    if (
      !device?.name ||
      device.state !== 'Booted' ||
      devices.filter((entry) => entry.name === device.name).length !== 1
    ) {
      return (selection = {
        kind: 'native',
        reason: 'No unique booted simulator name maps the selected device to a host window.',
      });
    }
    if (!helper) {
      const helperPath = captureHelperPath();
      helper = {
        path: helperPath,
        recorder: createCaptureHelperVideoRecorder({
          captureHelperPath: helperPath,
          captureSlotWaitMs: 0,
        }),
      };
    }
    const host = helper;
    const ready = await host.recorder.doctor?.(options);
    if (!ready?.ok)
      return (selection = {
        kind: 'native',
        reason: ready?.message ?? 'Capture-helper is unavailable.',
      });
    try {
      return (selection = await selectWindow(
        host,
        { id: device.id, name: device.name },
        forRecording,
        options?.signal,
      ));
    } catch (error) {
      if (options?.signal?.aborted) throw error;
      // Native capture preserves headless/permission-limited operation; retain why it was selected.
      return (selection = {
        kind: 'native',
        reason: `Simulator window capture unavailable: ${errorMessage(error)}`,
      });
    }
  };

  return {
    get name() {
      return selection?.kind === 'window' ? 'capture-helper' : fallback.name;
    },
    platform: 'ios',
    async doctor(options) {
      const selected = await select(options, false);
      if (selected.kind === 'window')
        return {
          ok: true,
          code: 'ok',
          message:
            'Capture-helper can record the selected simulator window, which shows its screen.',
        };
      const result = (await fallback.doctor?.(options)) ?? {
        ok: true,
        code: 'ok',
        message: 'Native simulator recorder selected.',
      };
      return { ...result, message: `${result.message} ${selected.reason}` };
    },
    async start(request) {
      if (request.target.kind !== 'simulator' || request.target.device !== simulator)
        throw new Error('Recording target differs from the selected simulator.');
      // Segment rotation changes only the suffix. Keep capabilities and window identity
      // stable until the next independent recording; a closed window must fail at the helper.
      const segmentPrefix = recording?.outputPath.replace(/\.mp4$/u, '-segment-');
      const segment =
        segmentPrefix &&
        request.outputPath.startsWith(segmentPrefix) &&
        /^\d+\.mp4$/u.test(request.outputPath.slice(segmentPrefix.length));
      const selected =
        segment && recording ? recording.selection : await select({ signal: request.signal }, true);
      if (!segment) {
        recording = { outputPath: request.outputPath, selection: selected };
        if (selected.kind === 'native') {
          console.warn(`Falling back to simctl for iOS recording. ${selected.reason}`);
        }
      }
      request.signal?.throwIfAborted();
      const active = await (selected.kind === 'window'
        ? selected.recorder.start({ ...request, target: selected.target })
        : fallback.start(request));
      const snapshot = active.snapshot?.bind(active);
      const ready = active.ready?.bind(active);
      return {
        ...(snapshot ? { snapshot } : {}),
        ...(ready ? { ready } : {}),
        async stop() {
          // Capture-helper keeps recording a window whose viewer lost the simulator.
          const lost =
            selected.kind === 'window' && !request.signal?.aborted
              ? await mirrorLoss(selected.mirror, active)
              : undefined;
          const result = await active.stop();
          return {
            ...result,
            ...(lost && !result.interruption
              ? { interruption: { frames: 0, mediaTimeMs: 0, cause: lost } }
              : {}),
            segments: result.segments.map((segment) => ({
              ...segment,
              recorder: {
                ...segment.recorder,
                platform: 'ios',
                target: manifestTarget(request.target),
                ...(selected.kind === 'window'
                  ? { mirrorWindowId: selected.target.windowId }
                  : { fallbackReason: selected.reason }),
              },
            })),
          };
        },
      };
    },
  };
}

/** Pick the viewer window that shows the simulator's screen, whatever other windows share its name. */
async function selectWindow(
  host: HostCapture,
  device: NamedSimulator,
  forRecording: boolean,
  signal?: AbortSignal,
): Promise<Selection> {
  for (let check = 1; ; check += 1) {
    const windows = await findWindows(host.path, device.name, signal);
    const states: MirrorState[] = [];
    let failure: unknown;
    for (const window of windows) {
      const target: WindowTarget = { kind: 'window-id', windowId: window.id };
      const mirror = windowMirror(host.path, target, device.id, signal);
      try {
        const state = await mirror();
        if (state === 'live') return { kind: 'window', target, recorder: host.recorder, mirror };
        states.push(state);
      } catch (error) {
        if (signal?.aborted || error instanceof SimulatorScreenError) throw error;
        // This window may have closed since it was listed; another one can still be live.
        failure ??= error;
      }
    }
    const [window] = windows;
    if (!window)
      return {
        kind: 'native',
        reason: 'The selected simulator has no visible capture window.',
      };
    if (!states.length) throw failure;
    const dead = !states.includes('unclear');
    if (!forRecording || check === MIRROR_CHECKS)
      return {
        kind: 'native',
        reason: dead
          ? `The ${window.app} window "${device.name}" does not show the simulator's screen, for example because it says "Connecting display...".`
          : `The ${window.app} window "${device.name}" could not be matched to the simulator's screen, which has little detail, is changing or is rotated.`,
      };
    // Device Hub reconnects a window whose device it is asked to open again.
    if (check === 1 && dead && windows.some(({ app }) => app === 'Device Hub'))
      await exec('open', ['-g', '-b', DEVICE_HUB, `devices://device/open?id=${device.id}`], {
        timeout: 5000,
        signal,
      });
    await delay(MIRROR_RECHECK_MS, undefined, { signal });
  }
}

function windowMirror(
  helperPath: string,
  target: WindowTarget,
  udid: string,
  signal?: AbortSignal,
): Mirror {
  return (active) =>
    readMirror(
      async (stagingDir) => {
        if (!active?.snapshot)
          return (await captureHelperSnapshot(target, { captureHelperPath: helperPath })).data;
        const file = path.join(stagingDir, 'window.png');
        await active.snapshot(file);
        return readFile(file);
      },
      udid,
      signal,
    );
}

/** Why the recorded window cannot be trusted when recording ends, or undefined. */
async function mirrorLoss(
  mirror: Mirror,
  active: ActiveVideoRecording,
): Promise<string | undefined> {
  let last: MirrorState | Error = 'unclear';
  let dead = false;
  for (let check = 1; check <= MIRROR_CHECKS; check += 1) {
    if (check > 1) await delay(MIRROR_RECHECK_MS / 2);
    try {
      last = await mirror(active);
    } catch (error) {
      // Judged after the last check: the recording must still be stopped and kept.
      last = error instanceof Error ? error : new Error(String(error));
    }
    if (last === 'live') return undefined;
    // Only a live window afterwards disproves a loss that was seen.
    dead ||= last === 'dead';
    // Each unanswered screenshot already waited for its full timeout.
    if (last instanceof SimulatorScreenError && check > 1) break;
  }
  if (dead)
    return "the simulator's window no longer showed the simulator's screen when the recording ended";
  if (last instanceof SimulatorScreenError)
    return `the recorded window could not be checked when the recording ended: ${last.message}`;
  console.warn(
    `Check the end of the iOS video: its window could not be compared with the simulator's screen (${
      last === 'unclear' ? 'little detail, changing or rotated' : errorMessage(last)
    }).`,
  );
  return undefined;
}

/** The on-screen viewer windows titled with the simulator's name. */
async function findWindows(
  helperPath: string,
  name: string,
  signal?: AbortSignal,
): Promise<ViewerWindow[]> {
  const list = await exec(helperPath, ['list', '--json', '--on-screen', '--capturable'], {
    timeout: 5000,
    maxBuffer: 4 * 1024 * 1024,
    signal,
  });
  const document: unknown = JSON.parse(list.stdout);
  if (!isRecord(document) || !Array.isArray(document.windows))
    throw new Error('Capture-helper returned an invalid window list.');
  return document.windows
    .filter(
      (window: unknown): window is Record<string, unknown> =>
        isRecord(window) &&
        ['Simulator', 'Device Hub'].includes(String(window.app)) &&
        window.title === name &&
        window.onScreen === true &&
        typeof window.id === 'number' &&
        Number.isInteger(window.id) &&
        window.id > 0,
    )
    .map((window) => ({ id: String(window.id), app: String(window.app) }));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
