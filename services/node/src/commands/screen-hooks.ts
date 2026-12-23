// screen-hooks.ts — injectable process/exec seams and timing knobs for screen capture.
// Production uses the real implementations; tests swap them via setScreenCaptureHooksForTests.

import { execFile, spawn, type SpawnOptions } from 'node:child_process';

import { captureHelperPath } from './capture-helper-path.js';
import type { startAndroidSource } from './screen-android.js';
import type { ensureLiveBrowserPid } from './screen-browser-pid.js';
import { HELPER_HELLO_TIMEOUT_MS } from './screen-helper-v2.js';
import type {
  CaptureChildProcess,
  CaptureProcessSpawner,
  IdrClock,
  SimulatorViewer,
} from './screen-types.js';

export interface ScreenCaptureTestHooks {
  spawn?: CaptureProcessSpawner;
  ensureLiveBrowserPid?: typeof ensureLiveBrowserPid;
  captureHelperPath?: () => string;
  execCommand?: (file: string, args: readonly string[], timeoutMs: number) => Promise<string>;
  findBootedSimulatorUdid?: (name: string) => Promise<string | null>;
  resolveSimulatorViewer?: () => Promise<SimulatorViewer | null>;
  openSimulatorApp?: (udid: string) => Promise<void>;
  isHeadlessBrowserProcess?: (pid: number) => Promise<boolean>;
  startAndroidSource?: typeof startAndroidSource;
  simulatorGuiWaitMs?: number;
  killGraceMs?: number;
  postKillGraceMs?: number;
  waitTimeoutMs?: number;
  helloTimeoutMs?: number;
  busyRetryDelaysMs?: readonly number[];
  idrClock?: IdrClock;
}

const MACOS_CAPTURE_WAIT_TIMEOUT_MS = 60_000;
const CAPTURE_HELPER_KILL_GRACE_MS = 2_000;
const POST_SIGKILL_EXIT_GRACE_MS = 250;
const SIMULATOR_GUI_WAIT_MS = 2_500;
/** A finishing screenshot or doctor frees the host's capture slot in seconds; a recording does not. */
const CAPTURE_BUSY_RETRY_DELAYS_MS: readonly number[] = [250, 500, 1_000, 2_000];

let testHooks: ScreenCaptureTestHooks = {};
let cachedCaptureHelperPath: string | null = null;

export function setScreenCaptureHooksForTests(hooks?: ScreenCaptureTestHooks): void {
  testHooks = hooks ?? {};
  cachedCaptureHelperPath = null;
}

export function screenHooks(): Readonly<ScreenCaptureTestHooks> {
  return testHooks;
}

export function resolvedCaptureHelperPath(): string {
  if (testHooks.captureHelperPath) return testHooks.captureHelperPath();
  cachedCaptureHelperPath ??= captureHelperPath();
  return cachedCaptureHelperPath;
}

export function spawnProcess(
  command: string,
  args: readonly string[],
  options: SpawnOptions,
): CaptureChildProcess {
  return (testHooks.spawn ?? spawn)(command, args, options);
}

export const screenTiming = {
  killGraceMs: () => testHooks.killGraceMs ?? CAPTURE_HELPER_KILL_GRACE_MS,
  postKillGraceMs: () => testHooks.postKillGraceMs ?? POST_SIGKILL_EXIT_GRACE_MS,
  waitTimeoutMs: () => testHooks.waitTimeoutMs ?? MACOS_CAPTURE_WAIT_TIMEOUT_MS,
  simulatorGuiWaitMs: () => testHooks.simulatorGuiWaitMs ?? SIMULATOR_GUI_WAIT_MS,
  helloTimeoutMs: () => testHooks.helloTimeoutMs ?? HELPER_HELLO_TIMEOUT_MS,
  busyRetryDelaysMs: () => testHooks.busyRetryDelaysMs ?? CAPTURE_BUSY_RETRY_DELAYS_MS,
};

export function execFileAsync(
  file: string,
  args: readonly string[],
  timeoutMs = 2_000,
): Promise<string> {
  if (testHooks.execCommand) {
    return testHooks.execCommand(file, args, timeoutMs);
  }
  return new Promise((resolveOutput, reject) => {
    execFile(file, [...args], { timeout: timeoutMs, encoding: 'utf8' }, (err, stdout) => {
      if (err) {
        reject(err);
        return;
      }
      resolveOutput(stdout);
    });
  });
}
