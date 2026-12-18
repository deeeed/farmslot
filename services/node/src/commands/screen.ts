// screen.ts — Local screen capture for agent-mediated streaming
// Spawns capture-helper (iOS/browser) or adb screenrecord (Android) on the same machine.
// Frames are wrapped in a binary envelope (0xAF magic) and sent to the gateway.
//
// macOS: one capture-helper process per machine captures all windows (Simulator + browser).
// Windows are added/removed dynamically via stdin commands — zero disruption to existing streams.
// Android: per-slot adb screenrecord (unchanged).

import { execFile, spawn, type SpawnOptions } from 'node:child_process';
import { createWriteStream } from 'node:fs';

import { encodeNodeFrame } from '@farmslot/capabilities/screen-frame';
import { createH264FrameSplitter } from '@farmslot/capabilities/screen-h264';

import { resolveAdbBinary } from './adb-path.js';
import { captureHelperPath } from './capture-helper-path.js';
import { resolveLoginEnvironment } from './exec.js';
import { ensureLiveBrowserPid } from './screen-browser-pid.js';
import {
  buildStreamSink,
  cleanupSink,
  createSinkStats,
  logRecordingDegrade,
  trackSinkFrame,
  updateRecordingFrame,
} from './screen-sinks.js';
import type {
  AndroidCapture,
  CaptureChildProcess,
  CaptureProcessSpawner,
  CaptureSink,
  MachineCapture,
  MacWindowSession,
  PendingAdd,
  PendingAddWaiter,
  ProbeSink,
  RecordingSink,
  ScreenCaptureConfig,
  StartProbeParams,
  StartRecordingParams,
  TargetSelector,
} from './screen-types.js';
export { resolveAdbBinary } from './adb-path.js';
export { screenshotForSlot } from './screen-screenshot.js';
export type { ScreenCaptureConfig, StartProbeParams, StartRecordingParams };

interface PendingStartToken {
  cancelled: boolean;
  onCancel?: () => void;
}

const androidCaptures = new Map<string, AndroidCapture>();
let machineCapture: MachineCapture | null = null;
const retiringCaptures = new Set<MachineCapture>();
const pendingStarts = new Map<string, PendingStartToken>();
let captureGeneration = 0;
const MACOS_CAPTURE_WAIT_TIMEOUT_MS = 60_000;
const CAPTURE_HELPER_KILL_GRACE_MS = 2_000;
const POST_SIGKILL_EXIT_GRACE_MS = 250;
const SIMULATOR_GUI_WAIT_MS = 2_500;
const SIMCTL_LIST_TIMEOUT_MS = 6_000;
const SIMULATOR_OPEN_TIMEOUT_MS = 5_000;
const RECORDING_MAX_QUEUE_BYTES = 4 * 1024 * 1024;

export const HEADLESS_BROWSER_CAPTURE_ERROR =
  'Browser is running in headless mode (no desktop window to capture)';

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

interface ScreenCaptureTestHooks {
  spawn?: CaptureProcessSpawner;
  ensureLiveBrowserPid?: typeof ensureLiveBrowserPid;
  captureHelperPath?: () => string;
  resolveAdbBinary?: () => string;
  resolveLoginEnvironment?: () => Promise<NodeJS.ProcessEnv>;
  execCommand?: (file: string, args: readonly string[], timeoutMs: number) => Promise<string>;
  findBootedSimulatorUdid?: (name: string) => Promise<string | null>;
  openSimulatorApp?: (udid: string) => Promise<void>;
  isHeadlessBrowserProcess?: (pid: number) => Promise<boolean>;
  simulatorGuiWaitMs?: number;
  killGraceMs?: number;
  postKillGraceMs?: number;
  waitTimeoutMs?: number;
}

let testHooks: ScreenCaptureTestHooks = {};
let cachedCaptureHelperPath: string | null = null;

export function setScreenCaptureHooksForTests(hooks?: ScreenCaptureTestHooks): void {
  testHooks = hooks ?? {};
  cachedCaptureHelperPath = null;
}

function resolvedCaptureHelperPath(): string {
  if (testHooks.captureHelperPath) return testHooks.captureHelperPath();
  cachedCaptureHelperPath ??= captureHelperPath();
  return cachedCaptureHelperPath;
}

function spawnProcess(
  command: string,
  args: readonly string[],
  options: SpawnOptions,
): CaptureChildProcess {
  return (testHooks.spawn ?? spawn)(command, args, options);
}

function resolveLiveBrowserPid(config: ScreenCaptureConfig): Promise<number> {
  return (testHooks.ensureLiveBrowserPid ?? ensureLiveBrowserPid)(config);
}

function captureKillGraceMs(): number {
  return testHooks.killGraceMs ?? CAPTURE_HELPER_KILL_GRACE_MS;
}

function capturePostKillGraceMs(): number {
  return testHooks.postKillGraceMs ?? POST_SIGKILL_EXIT_GRACE_MS;
}

function captureWaitTimeoutMs(): number {
  return testHooks.waitTimeoutMs ?? MACOS_CAPTURE_WAIT_TIMEOUT_MS;
}

function simulatorGuiWaitMs(): number {
  return testHooks.simulatorGuiWaitMs ?? SIMULATOR_GUI_WAIT_MS;
}

function execFileAsync(file: string, args: readonly string[], timeoutMs = 2_000): Promise<string> {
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

function isSimulatorWindowMissingError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /no window matching .+ in Simulator\b/i.test(msg);
}

type BootedSimulatorLookupResult =
  | { status: 'found'; udid: string }
  | { status: 'not_found' }
  | { status: 'error'; reason: string };

async function defaultFindBootedSimulatorUdid(name: string): Promise<string | null> {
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
        (device.name === name || device.udid === name)
      ) {
        return device.udid;
      }
    }
  }
  return null;
}

async function lookupBootedSimulatorUdid(
  name: string,
  slotId: string,
): Promise<BootedSimulatorLookupResult> {
  try {
    const udid = await (testHooks.findBootedSimulatorUdid ?? defaultFindBootedSimulatorUdid)(name);
    return udid ? { status: 'found', udid } : { status: 'not_found' };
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

async function openSimulatorAppSerialized(
  udid: string,
  isCancelled?: () => boolean,
): Promise<void> {
  if (isCancelled?.()) return;
  const alreadyRunning = await isSimulatorAppRunning();
  if (isCancelled?.()) return;
  // Always call `open` so a cold launch starts Simulator.app on the target UDID
  // (and a racing exit before startSession still brings Simulator.app up).
  await execFileAsync(
    'open',
    ['-g', '-a', 'Simulator', '--args', '-CurrentDeviceUDID', udid],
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

function defaultOpenSimulatorApp(udid: string, isCancelled?: () => boolean): Promise<void> {
  // Serialize concurrent opens (e.g. Stream All on 2 headless simulators while Simulator.app
  // is closed) so the second UDID observes the launched Simulator.app and posts startSession.
  const run = simulatorOpenChain.then(() => openSimulatorAppSerialized(udid, isCancelled));
  simulatorOpenChain = run.catch(() => {});
  return run;
}

async function openSimulatorGui(udid: string, isCancelled?: () => boolean): Promise<void> {
  if (testHooks.openSimulatorApp) {
    if (isCancelled?.()) return;
    await testHooks.openSimulatorApp(udid);
    return;
  }
  await defaultOpenSimulatorApp(udid, isCancelled);
}

async function defaultIsHeadlessBrowserProcess(pid: number): Promise<boolean> {
  try {
    const args = await execFileAsync('ps', ['-p', String(pid), '-o', 'args=']);
    return /(?:^|\s)--headless(?:=|\s|$)/.test(args);
  } catch {
    return false;
  }
}

async function checkHeadlessBrowserProcess(pid: number): Promise<boolean> {
  try {
    return await (testHooks.isHeadlessBrowserProcess ?? defaultIsHeadlessBrowserProcess)(pid);
  } catch {
    return false;
  }
}

function waitForSimulatorGui(
  ms: number,
  generation: number,
  startToken: PendingStartToken,
  sinkKey: string,
): Promise<void> {
  assertStartActive(generation, startToken, sinkKey);
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const prevCancel = startToken.onCancel;
    const timer = setTimeout(() => {
      startToken.onCancel = prevCancel;
      try {
        assertStartActive(generation, startToken, sinkKey);
        resolve();
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    }, ms);
    startToken.onCancel = () => {
      clearTimeout(timer);
      startToken.onCancel = prevCancel;
      prevCancel?.();
      reject(new Error(`capture cancelled for ${sinkKey}`));
    };
  });
}

function log(action: string, slotId: string, detail?: string) {
  const parts = [`[screen] ${action} slot=${slotId}`];
  if (detail) parts.push(detail);
  console.log(parts.join(' '));
}

function captureKey(
  config: Pick<ScreenCaptureConfig, 'slotId' | 'resourceId' | 'platform'>,
): string {
  return `${config.slotId}:${config.resourceId ?? config.platform}`;
}

function frameRoutingKey(config: Pick<ScreenCaptureConfig, 'slotId' | 'frameKey'>): string {
  return config.frameKey || config.slotId;
}

// --- Framed stdout parser (capture-helper --framed) ---
// Format: [4B len BE][1B flags][1B windowIndex][payload]
const FRAMED_HEADER_SIZE = 6;

function parseFramedStdout(mc: MachineCapture, chunk: Buffer): void {
  mc.buffer = Buffer.concat([mc.buffer, chunk]);
  while (mc.buffer.length >= FRAMED_HEADER_SIZE) {
    const payloadLen = mc.buffer.readUInt32BE(0);
    const totalLen = FRAMED_HEADER_SIZE + payloadLen;
    if (mc.buffer.length < totalLen) break;

    const flags = mc.buffer[4];
    const keyFrame = (flags & 1) !== 0;
    const windowIndex = mc.buffer[5];
    const payload = new Uint8Array(payloadLen);
    payload.set(
      new Uint8Array(mc.buffer.buffer, mc.buffer.byteOffset + FRAMED_HEADER_SIZE, payloadLen),
    );

    const targetKey = mc.windowIndexToTarget.get(windowIndex);
    if (targetKey) {
      const session = mc.sessions.get(targetKey);
      if (session) {
        emitMacSessionFrame(session, payload, keyFrame);
      }
    }

    mc.buffer = mc.buffer.subarray(totalLen);
  }
}

// --- Stderr parser ---

function wireMacOsStderr(proc: CaptureChildProcess, mc: MachineCapture): void {
  let stderrBuf = '';
  proc.stderr!.on('data', (chunk: Buffer) => {
    if (mc.disposed) return;
    stderrBuf += chunk.toString();
    const lines = stderrBuf.split('\n');
    stderrBuf = lines.pop() ?? '';
    for (const line of lines) {
      if (mc.disposed) return;
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line);

        // Handle structured events from capture-helper
        if (msg.type === 'added') {
          const pending = mc.pendingAdd;
          if (pending) {
            mc.pendingAdd = null;
            const session: MacWindowSession = {
              targetKey: pending.targetKey,
              sessionId: `mac-capture-${++mc.nextSessionOrdinal}`,
              selector: pending.selector,
              maxFps: mc.maxFps,
              maxSize: mc.maxSize,
              windowIndex: msg.index,
              width: msg.width ?? 0,
              height: msg.height ?? 0,
              sinks: new Map(),
              lastPayload: null,
              lastKeyFrame: false,
            };
            mc.sessions.set(pending.targetKey, session);
            mc.windowIndexToTarget.set(msg.index, pending.targetKey);
            log(
              'added',
              pending.key,
              `index=${msg.index} ${msg.width}x${msg.height} session=${session.sessionId}`,
            );
            resolvePendingAdd(pending, session);
            if (session.sinks.size === 0) {
              removeMacOsSessionWindow(mc, session);
            }
            drainAddQueue(mc);
            stopMachineCaptureIfIdle(mc, 'pending sinks cancelled, no sessions left');
          }
          continue;
        }

        if (msg.type === 'add_failed') {
          const pending = mc.pendingAdd;
          if (pending) {
            mc.pendingAdd = null;
            log('add-failed', pending.slotId, msg.error);
            rejectPendingAdd(pending, new Error(msg.error ?? 'add failed'));
            drainAddQueue(mc);
            stopMachineCaptureIfIdle(mc, 'add failed, no sessions left');
          }
          continue;
        }

        if (msg.type === 'removed') {
          const targetKey = mc.windowIndexToTarget.get(msg.index);
          if (targetKey) {
            const session = mc.sessions.get(targetKey);
            if (session) {
              for (const sink of session.sinks.values()) {
                cleanupSink(sink);
                mc.sinkToTarget.delete(sink.key);
              }
              mc.sessions.delete(targetKey);
            }
            mc.windowIndexToTarget.delete(msg.index);
            log('removed-by-helper', targetKey, `index=${msg.index}`);
            stopMachineCaptureIfIdle(mc, 'window removed, no sessions left');
          }
          continue;
        }

        // Regular log messages
        console.log(`[screen] capture-helper: [${msg.type}] ${msg.msg}`);
      } catch {
        console.log(`[screen] capture-helper: ${line}`);
      }
    }
  });
}

function wireAndroidStderr(proc: CaptureChildProcess, cap: AndroidCapture): void {
  let stderrBuf = '';
  proc.stderr!.on('data', (chunk: Buffer) => {
    stderrBuf += chunk.toString();
    const lines = stderrBuf.split('\n');
    stderrBuf = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line);
        console.log(`[screen] capture slot=${cap.slotId}: [${msg.type}] ${msg.msg}`);
        const sizeMatch = msg.msg?.match(/output size: (\d+)x(\d+)/);
        if (sizeMatch) {
          cap.width = parseInt(sizeMatch[1], 10);
          cap.height = parseInt(sizeMatch[2], 10);
        }
      } catch {
        console.log(`[screen] capture slot=${cap.slotId}: ${line}`);
      }
    }
  });
}

// --- macOS capture-helper: single shared process ---

function windowCmd(config: ScreenCaptureConfig): string {
  if (config.targetPid) {
    return `+pid ${config.targetPid}`;
  }
  if ((config.platform === 'chrome-extension' || config.platform === 'web') && config.browserPid) {
    return `+pid ${config.browserPid}`;
  }
  if (config.windowAppName) {
    const title = config.iosWindowName ?? config.slotId;
    return `+match ${config.windowAppName}\t${title}`;
  }
  return `+name ${config.iosWindowName ?? config.slotId}`;
}

function selectorForConfig(config: ScreenCaptureConfig): TargetSelector {
  const selector: TargetSelector = { rawCommand: windowCmd(config) };
  if (config.targetPid) {
    selector.pid = config.targetPid;
    return selector;
  }
  if ((config.platform === 'chrome-extension' || config.platform === 'web') && config.browserPid) {
    selector.pid = config.browserPid;
    return selector;
  }
  selector.windowName = config.iosWindowName ?? config.slotId;
  if (config.windowAppName) {
    selector.appName = config.windowAppName;
  }
  return selector;
}

function findMacSession(
  mc: MachineCapture,
  selector: TargetSelector,
): MacWindowSession | undefined {
  const exact = mc.sessions.get(selector.rawCommand);
  if (exact) return exact;
  if (selector.pid != null) {
    return Array.from(mc.sessions.values()).find(
      (session) => session.selector.pid === selector.pid,
    );
  }
  if (selector.windowName && selector.appName) {
    return Array.from(mc.sessions.values()).find(
      (session) =>
        session.selector.windowName === selector.windowName &&
        session.selector.appName === selector.appName,
    );
  }
  if (selector.windowName) {
    const matches = Array.from(mc.sessions.values()).filter(
      (session) => session.selector.windowName === selector.windowName,
    );
    if (matches.length === 1) return matches[0];
  }
  return undefined;
}

function isCaptureCompatible(
  owner: Pick<MachineCapture, 'maxFps' | 'maxSize'> | Pick<MacWindowSession, 'maxFps' | 'maxSize'>,
  requestedFps: number,
  requestedSize: number,
): boolean {
  return owner.maxFps === requestedFps && owner.maxSize === requestedSize;
}

function emitMacSessionFrame(
  session: MacWindowSession,
  payload: Uint8Array,
  keyFrame: boolean,
): void {
  session.lastPayload = new Uint8Array(payload);
  session.lastKeyFrame = keyFrame;
  for (const sink of session.sinks.values()) {
    if (sink.sinkType === 'stream') {
      const frame = encodeNodeFrame(
        sink.frameKey,
        payload,
        keyFrame,
        session.width,
        session.height,
      );
      trackSinkFrame(sink, frame.length);
      sink.onFrame(frame);
      continue;
    }
    if (sink.sinkType === 'probe') {
      sink.lastFrameAtMs = Date.now();
      trackSinkFrame(sink, payload.length);
      continue;
    }
    updateRecordingFrame(sink, payload);
  }
}

function replayBootstrapFrame(session: MacWindowSession, sink: CaptureSink): void {
  if (!session.lastPayload) return;
  const payload = session.lastPayload;
  if (sink.sinkType === 'stream') {
    const frame = encodeNodeFrame(
      sink.frameKey,
      payload,
      session.lastKeyFrame,
      session.width,
      session.height,
    );
    trackSinkFrame(sink, frame.length);
    sink.onFrame(frame);
    return;
  }
  if (sink.sinkType === 'probe') {
    sink.lastFrameAtMs = Date.now();
    trackSinkFrame(sink, payload.length);
    return;
  }
  updateRecordingFrame(sink, payload);
}

function attachSinkToSession(
  mc: MachineCapture,
  session: MacWindowSession,
  sink: CaptureSink,
): void {
  session.sinks.set(sink.key, sink);
  mc.sinkToTarget.set(sink.key, session.targetKey);
  log('sink-attach', sink.key, `session=${session.sessionId} type=${sink.sinkType}`);
  replayBootstrapFrame(session, sink);
}

function clearKillTimer(mc: MachineCapture): void {
  if (!mc.killTimer) return;
  clearTimeout(mc.killTimer);
  mc.killTimer = null;
}

function assertStartActive(generation: number, token: PendingStartToken, sinkKey: string): void {
  if (generation !== captureGeneration) {
    throw new Error('capture cancelled during teardown');
  }
  if (token.cancelled) {
    throw new Error(`capture cancelled for ${sinkKey}`);
  }
}

function markStartTokenCancelled(token: PendingStartToken): void {
  if (token.cancelled) return;
  token.cancelled = true;
  const onCancel = token.onCancel;
  token.onCancel = undefined;
  onCancel?.();
}

function cancelPendingStart(key: string): void {
  const pending = pendingStarts.get(key);
  if (!pending) return;
  pendingStarts.delete(key);
  markStartTokenCancelled(pending);
}

function cancelPendingStartsByPrefix(prefix: string): void {
  for (const [key, token] of Array.from(pendingStarts.entries())) {
    if (key.startsWith(prefix)) {
      pendingStarts.delete(key);
      markStartTokenCancelled(token);
    }
  }
}

function cancelAllPendingStarts(): void {
  const tokens = Array.from(pendingStarts.values());
  pendingStarts.clear();
  for (const token of tokens) {
    markStartTokenCancelled(token);
  }
}

function isProcConfirmedExited(proc: CaptureChildProcess): boolean {
  return proc.exitCode !== null || proc.signalCode !== null;
}

function markMachineCaptureExited(mc: MachineCapture): void {
  mc.exited = true;
  mc.retireError = null;
  clearKillTimer(mc);
  retiringCaptures.delete(mc);
  mc.resolveExit();
}

function failMachineCaptureRetirement(mc: MachineCapture, error: Error): void {
  if (mc.exited || isProcConfirmedExited(mc.proc)) {
    markMachineCaptureExited(mc);
    return;
  }
  clearKillTimer(mc);
  retiringCaptures.add(mc);
  if (!mc.retireError) {
    mc.retireError = error;
    console.error(`[screen] retire-error slot=machine ${error.message}`);
    mc.rejectExit(error);
  }
}

function trackRetiringCapture(mc: MachineCapture): void {
  if (mc.exited || isProcConfirmedExited(mc.proc)) {
    markMachineCaptureExited(mc);
    return;
  }
  retiringCaptures.add(mc);
}

export async function waitForRetiringCaptures(): Promise<void> {
  const retiring = Array.from(retiringCaptures);
  if (retiring.length === 0) return;
  for (const mc of retiring) {
    if (mc.retireError) {
      throw mc.retireError;
    }
  }
  await Promise.all(retiring.map((mc) => mc.exitPromise));
}

function killMachineCaptureProc(mc: MachineCapture): void {
  if (mc.exited || isProcConfirmedExited(mc.proc)) {
    markMachineCaptureExited(mc);
    return;
  }
  let termSent = false;
  let termErr: Error | null = null;
  try {
    termSent = mc.proc.kill('SIGTERM') !== false;
  } catch (err) {
    termSent = false;
    termErr = err instanceof Error ? err : new Error(String(err));
  }
  if (!termSent) {
    if (isProcConfirmedExited(mc.proc)) {
      markMachineCaptureExited(mc);
      return;
    }
    failMachineCaptureRetirement(
      mc,
      new Error(
        `failed to signal retiring capture-helper pid=${mc.proc.pid ?? 0}${termErr ? `: ${termErr.message}` : ''}`,
      ),
    );
    return;
  }
  if (!mc.killTimer) {
    mc.killTimer = setTimeout(() => {
      mc.killTimer = null;
      if (mc.exited || isProcConfirmedExited(mc.proc)) {
        markMachineCaptureExited(mc);
        return;
      }
      log('sigkill', 'machine', `pid=${mc.proc.pid ?? 0} ignored SIGTERM`);
      let killSent = false;
      let killErr: Error | null = null;
      try {
        killSent = mc.proc.kill('SIGKILL') !== false;
      } catch (err) {
        killSent = false;
        killErr = err instanceof Error ? err : new Error(String(err));
      }
      if (!killSent) {
        if (isProcConfirmedExited(mc.proc)) {
          markMachineCaptureExited(mc);
          return;
        }
        failMachineCaptureRetirement(
          mc,
          new Error(
            `failed to SIGKILL retiring capture-helper pid=${mc.proc.pid ?? 0}${killErr ? `: ${killErr.message}` : ''}`,
          ),
        );
        return;
      }
      mc.killTimer = setTimeout(() => {
        mc.killTimer = null;
        if (mc.exited || isProcConfirmedExited(mc.proc)) {
          markMachineCaptureExited(mc);
          return;
        }
        failMachineCaptureRetirement(
          mc,
          new Error(
            `retiring capture-helper pid=${mc.proc.pid ?? 0} did not confirm exit after SIGKILL`,
          ),
        );
      }, capturePostKillGraceMs());
      mc.killTimer.unref?.();
    }, captureKillGraceMs());
    mc.killTimer.unref?.();
  }
}

function isMachineCaptureIdle(mc: MachineCapture): boolean {
  return mc.sessions.size === 0 && !mc.pendingAdd && mc.addQueue.length === 0;
}

function resolvePendingAdd(pending: PendingAdd, session: MacWindowSession): void {
  const waiters = pending.waiters.splice(0);
  pending.resolve(session);
  for (const waiter of waiters) {
    waiter.resolve(session);
  }
}

function rejectPendingAdd(pending: PendingAdd, error: Error): void {
  const waiters = pending.waiters.splice(0);
  pending.reject(error);
  for (const waiter of waiters) {
    waiter.reject(error);
  }
}

function terminateMachineCapture(mc: MachineCapture, reason: string, disposeError?: Error): void {
  if (machineCapture === mc) {
    machineCapture = null;
  }
  trackRetiringCapture(mc);
  if (!mc.disposed) {
    log('stop', 'machine', reason);
  }
  disposeMachineCapture(mc, disposeError);
  killMachineCaptureProc(mc);
}

function stopMachineCaptureIfIdle(mc: MachineCapture, reason: string): boolean {
  if (mc.disposed || !isMachineCaptureIdle(mc)) return false;
  terminateMachineCapture(mc, reason);
  return true;
}

function removeMacOsSessionWindow(mc: MachineCapture, session: MacWindowSession): void {
  mc.sessions.delete(session.targetKey);
  mc.windowIndexToTarget.delete(session.windowIndex);
  try {
    mc.proc.stdin?.write(`-${session.windowIndex}\n`);
  } catch {
    /* helper stdin already closed */
  }
  log(
    'remove-window',
    session.targetKey,
    `index=${session.windowIndex} session=${session.sessionId}`,
  );
}

function detachSinkByKey(mc: MachineCapture, sinkKey: string): void {
  const targetKey = mc.sinkToTarget.get(sinkKey);
  if (!targetKey) return;
  const session = mc.sessions.get(targetKey);
  mc.sinkToTarget.delete(sinkKey);
  if (!session) return;
  const sink = session.sinks.get(sinkKey);
  if (sink) {
    cleanupSink(sink);
  }
  session.sinks.delete(sinkKey);
  log('sink-detach', sinkKey, `session=${session.sessionId}`);
  if (session.sinks.size > 0) return;
  removeMacOsSessionWindow(mc, session);
  stopMachineCaptureIfIdle(mc, 'no sessions left');
}

function disposeMachineCapture(
  mc: MachineCapture,
  error = new Error('capture owner disposed'),
): void {
  if (mc.disposed) return;
  mc.disposed = true;
  const pending = mc.pendingAdd;
  mc.pendingAdd = null;
  const queued = mc.addQueue.splice(0);
  const sessions = Array.from(mc.sessions.values());
  mc.sessions.clear();
  mc.sinkToTarget.clear();
  mc.windowIndexToTarget.clear();

  if (pending) {
    rejectPendingAdd(pending, error);
  }
  for (const entry of queued) {
    rejectPendingAdd(entry, error);
  }
  for (const session of sessions) {
    for (const sink of session.sinks.values()) {
      cleanupSink(sink);
    }
    session.sinks.clear();
  }
}

function ensureMachineCaptureSync(maxFps: number, maxSize: number): MachineCapture {
  if (machineCapture && !machineCapture.disposed && !machineCapture.exited) {
    if (isCaptureCompatible(machineCapture, maxFps, maxSize)) {
      return machineCapture;
    }
    throw new Error(
      `shared capture already running at ${machineCapture.maxFps}fps/${machineCapture.maxSize}px; cannot satisfy ${maxFps}fps/${maxSize}px without a separate owner`,
    );
  }

  log('spawn', 'machine', `fps=${maxFps} size=${maxSize}`);

  const proc = spawnProcess(
    resolvedCaptureHelperPath(),
    ['stream', '--framed', '--max-fps', String(maxFps), '--max-size', String(maxSize)],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );

  let resolveExit = () => {};
  let rejectExit = (_err: Error) => {};
  const exitPromise = new Promise<void>((resolve, reject) => {
    resolveExit = resolve;
    rejectExit = reject;
  });
  exitPromise.catch(() => {});

  const mc: MachineCapture = {
    proc,
    maxFps,
    maxSize,
    sessions: new Map(),
    sinkToTarget: new Map(),
    windowIndexToTarget: new Map(),
    buffer: Buffer.alloc(0),
    pendingAdd: null,
    addQueue: [],
    nextSessionOrdinal: 0,
    disposed: false,
    exited: false,
    exitPromise,
    resolveExit,
    rejectExit,
    retireError: null,
    killTimer: null,
  };

  proc.stdin?.on('error', (err) => {
    log('stdin-error', 'machine', err.message);
    if (mc.disposed) return;
    terminateMachineCapture(mc, `stdin error: ${err.message}`, err);
  });
  proc.stdout!.on('data', (chunk: Buffer) => {
    if (!mc.disposed) parseFramedStdout(mc, chunk);
  });
  wireMacOsStderr(proc, mc);

  proc.on('exit', (code, signal) => {
    markMachineCaptureExited(mc);
    if (machineCapture === mc) {
      log(
        'exit',
        'machine',
        `code=${code} signal=${signal ?? 'none'} sessions=${mc.sessions.size}`,
      );
      machineCapture = null;
    }
    disposeMachineCapture(mc);
  });

  proc.on('error', (err) => {
    if (mc.proc.pid == null || isProcConfirmedExited(mc.proc)) {
      markMachineCaptureExited(mc);
      if (machineCapture === mc) {
        log('error', 'machine', err.message);
        machineCapture = null;
      }
      disposeMachineCapture(mc, err);
      return;
    }
    log('error', 'machine', err.message);
    if (machineCapture === mc) {
      machineCapture = null;
    }
    disposeMachineCapture(mc, err);
    failMachineCaptureRetirement(mc, err);
  });

  machineCapture = mc;
  return mc;
}

function findInFlightAdd(mc: MachineCapture, selector: TargetSelector): PendingAdd | undefined {
  if (mc.pendingAdd?.targetKey === selector.rawCommand) {
    return mc.pendingAdd;
  }
  return mc.addQueue.find((entry) => entry.targetKey === selector.rawCommand);
}

function waitForInFlightAdd(
  mc: MachineCapture,
  inFlight: PendingAdd,
  selector: TargetSelector,
  sink: CaptureSink,
  generation: number,
  startToken: PendingStartToken,
): Promise<{ sessionId: string; helperPid: number; targetKey: string }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const removeWaiter = () => {
      const index = inFlight.waiters.indexOf(waiter);
      if (index >= 0) inFlight.waiters.splice(index, 1);
    };
    const waiter: PendingAddWaiter = {
      resolve: (session) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        startToken.onCancel = undefined;
        try {
          assertStartActive(generation, startToken, sink.key);
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        attachSinkToSession(mc, session, sink);
        resolve({
          sessionId: session.sessionId,
          helperPid: mc.proc.pid ?? 0,
          targetKey: session.targetKey,
        });
      },
      reject: (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        startToken.onCancel = undefined;
        reject(err);
      },
    };
    startToken.onCancel = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      removeWaiter();
      reject(new Error(`capture cancelled for ${sink.key}`));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      startToken.onCancel = undefined;
      removeWaiter();
      reject(new Error(`timed out waiting for capture ${selector.rawCommand}`));
    }, captureWaitTimeoutMs());
    inFlight.waiters.push(waiter);
  });
}

function registerSinkOnMachineCapture(
  mc: MachineCapture,
  config: ScreenCaptureConfig,
  selector: TargetSelector,
  sink: CaptureSink,
  maxFps: number,
  maxSize: number,
  generation: number,
  startToken: PendingStartToken,
): Promise<{ sessionId: string; helperPid: number; targetKey: string }> {
  assertStartActive(generation, startToken, sink.key);
  const existing = findMacSession(mc, selector);
  if (existing) {
    if (!isCaptureCompatible(existing, maxFps, maxSize)) {
      throw new Error(
        `existing shared session ${existing.sessionId} is ${existing.maxFps}fps/${existing.maxSize}px; requested ${maxFps}fps/${maxSize}px`,
      );
    }
    attachSinkToSession(mc, existing, sink);
    return Promise.resolve({
      sessionId: existing.sessionId,
      helperPid: mc.proc.pid ?? 0,
      targetKey: existing.targetKey,
    });
  }

  const inFlight = findInFlightAdd(mc, selector);
  if (inFlight) {
    log('dedupe-add', sink.key, `waiting for target=${selector.rawCommand}`);
    return waitForInFlightAdd(mc, inFlight, selector, sink, generation, startToken);
  }

  return new Promise<{ sessionId: string; helperPid: number; targetKey: string }>(
    (resolve, reject) => {
      mc.addQueue.push({
        config,
        targetKey: selector.rawCommand,
        selector,
        firstSink: sink,
        key: sink.key,
        slotId: config.slotId,
        resolve: (session) => {
          try {
            assertStartActive(generation, startToken, sink.key);
          } catch (err) {
            reject(err instanceof Error ? err : new Error(String(err)));
            return;
          }
          attachSinkToSession(mc, session, sink);
          resolve({
            sessionId: session.sessionId,
            helperPid: mc.proc.pid ?? 0,
            targetKey: session.targetKey,
          });
        },
        reject,
        waiters: [],
      });
      drainAddQueue(mc);
    },
  );
}

async function addMacOsSink(
  config: ScreenCaptureConfig,
  sink: CaptureSink,
): Promise<{ sessionId: string; helperPid: number; targetKey: string }> {
  const generation = captureGeneration;
  cancelPendingStart(sink.key);
  const startToken: PendingStartToken = { cancelled: false };
  pendingStarts.set(sink.key, startToken);

  const { maxFps = 15, maxSize = 720 } = config;
  let mc: MachineCapture | null = null;
  try {
    const isBrowserPlatform = config.platform === 'chrome-extension' || config.platform === 'web';
    if (isBrowserPlatform && !config.targetPid) {
      const livePid = await resolveLiveBrowserPid(config);
      assertStartActive(generation, startToken, sink.key);
      if (livePid !== config.browserPid) {
        config = { ...config, browserPid: livePid };
      }
    }
    if (isBrowserPlatform) {
      const browserPid = config.targetPid ?? config.browserPid;
      if (browserPid && (await checkHeadlessBrowserProcess(browserPid))) {
        assertStartActive(generation, startToken, sink.key);
        log('headless-browser', config.slotId, `pid=${browserPid}`);
        throw new Error(HEADLESS_BROWSER_CAPTURE_ERROR);
      }
      assertStartActive(generation, startToken, sink.key);
    }
    const selector = selectorForConfig(config);

    const attachOnce = async (): Promise<{
      sessionId: string;
      helperPid: number;
      targetKey: string;
    }> => {
      while (true) {
        assertStartActive(generation, startToken, sink.key);
        if (machineCapture) {
          if (machineCapture.disposed || machineCapture.exited) {
            machineCapture = null;
          } else if (isCaptureCompatible(machineCapture, maxFps, maxSize)) {
            break;
          } else if (isMachineCaptureIdle(machineCapture)) {
            terminateMachineCapture(
              machineCapture,
              'replacing idle capture with incompatible config',
            );
          } else {
            throw new Error(
              `shared capture already running at ${machineCapture.maxFps}fps/${machineCapture.maxSize}px; cannot satisfy ${maxFps}fps/${maxSize}px without a separate owner`,
            );
          }
        }

        if (retiringCaptures.size > 0) {
          await waitForRetiringCaptures();
          continue;
        }

        break;
      }

      assertStartActive(generation, startToken, sink.key);

      // Owner selection/spawn and sink/add registration happen synchronously in the same turn.
      mc = ensureMachineCaptureSync(maxFps, maxSize);
      return await registerSinkOnMachineCapture(
        mc,
        config,
        selector,
        sink,
        maxFps,
        maxSize,
        generation,
        startToken,
      );
    };

    try {
      return await attachOnce();
    } catch (err) {
      if (config.platform === 'ios' && !config.targetPid && isSimulatorWindowMissingError(err)) {
        assertStartActive(generation, startToken, sink.key);
        const simName = config.iosWindowName ?? config.slotId;
        const lookup = await lookupBootedSimulatorUdid(simName, config.slotId);
        assertStartActive(generation, startToken, sink.key);
        if (lookup.status === 'found') {
          log('simulator-gui-open', config.slotId, `name=${simName} udid=${lookup.udid}`);
          const isCancelled = () => startToken.cancelled || generation !== captureGeneration;
          try {
            await openSimulatorGui(lookup.udid, isCancelled);
          } catch (openErr) {
            log(
              'simulator-gui-open-failed',
              config.slotId,
              openErr instanceof Error ? openErr.message : String(openErr),
            );
            throw err;
          }
          assertStartActive(generation, startToken, sink.key);
          await waitForSimulatorGui(simulatorGuiWaitMs(), generation, startToken, sink.key);
          return await attachOnce();
        }
        if (lookup.status === 'error') {
          const baseMessage = err instanceof Error ? err.message : String(err);
          throw new Error(`${baseMessage} (booted simulator lookup failed: ${lookup.reason})`);
        }
      }
      throw err;
    }
  } catch (err) {
    if (mc) {
      stopMachineCaptureIfIdle(mc, 'add failed, no sessions left');
    }
    throw err;
  } finally {
    startToken.onCancel = undefined;
    if (pendingStarts.get(sink.key) === startToken) {
      pendingStarts.delete(sink.key);
    }
  }
}

/** Serialize add-window commands: only send next when current pending resolves. */
function drainAddQueue(mc: MachineCapture): void {
  if (mc.disposed || mc.pendingAdd || mc.addQueue.length === 0) return;
  const next = mc.addQueue.shift()!;
  log('add-window', next.slotId, next.selector.rawCommand);
  mc.pendingAdd = next;
  try {
    mc.proc.stdin!.write(`${next.selector.rawCommand}\n`);
  } catch (err) {
    mc.pendingAdd = null;
    const error = err instanceof Error ? err : new Error(String(err));
    rejectPendingAdd(next, error);
    drainAddQueue(mc);
    stopMachineCaptureIfIdle(mc, 'stdin write failed, no sessions left');
  }
}

function removeMacOsSink(key: string): void {
  cancelPendingStart(key);
  if (!machineCapture) return;
  detachSinkByKey(machineCapture, key);
}

// --- Android spawn ---

async function resolvedAdbBinary(): Promise<string> {
  if (testHooks.resolveAdbBinary) return testHooks.resolveAdbBinary();
  const loginEnv = await (testHooks.resolveLoginEnvironment ?? resolveLoginEnvironment)();
  return resolveAdbBinary({
    env: { ...process.env, ...loginEnv },
    homeDir: loginEnv.HOME || undefined,
  });
}

async function spawnAndroid(
  config: ScreenCaptureConfig,
  onFrame: (frame: Buffer) => void,
  restartCount = 0,
): Promise<AndroidCapture> {
  const { slotId, maxSize = 720, androidSerial } = config;
  if (!androidSerial) {
    throw new Error(`No Android serial for slot ${slotId}`);
  }

  const key = captureKey(config);
  const generation = captureGeneration;
  cancelPendingStart(key);
  const startToken: PendingStartToken = { cancelled: false };
  pendingStarts.set(key, startToken);

  const frameKey = frameRoutingKey(config);
  const sizeArg = `${maxSize}x${maxSize}`;
  let adbBin: string;
  try {
    adbBin = await resolvedAdbBinary();
    assertStartActive(generation, startToken, key);
  } finally {
    if (pendingStarts.get(key) === startToken) {
      pendingStarts.delete(key);
    }
  }
  log(
    'spawn-android',
    slotId,
    `adb=${adbBin} serial=${androidSerial} size=${maxSize} restart=${restartCount}`,
  );

  const proc = spawnProcess(
    adbBin,
    [
      '-s',
      androidSerial,
      'exec-out',
      'screenrecord',
      '--output-format=h264',
      '--size',
      sizeArg,
      '--bit-rate',
      '500000',
      '-',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  const cap: AndroidCapture = {
    proc,
    slotId,
    frameKey,
    width: 0,
    height: 0,
    // Shared H.264 splitter (@farmslot/capabilities) encodes each frame and hands it off.
    // width/height are read live — they arrive on stderr after the first frames.
    h264: createH264FrameSplitter((payload, keyFrame) =>
      cap.onFrame(encodeNodeFrame(cap.frameKey, payload, keyFrame, cap.width, cap.height)),
    ),
    onFrame,
    restartCount,
    config,
  };

  proc.stdout!.on('data', (chunk: Buffer) => cap.h264.push(chunk));

  wireAndroidStderr(proc, cap);

  androidCaptures.set(key, cap);

  return new Promise<AndroidCapture>((resolve, reject) => {
    let settled = false;

    proc.on('spawn', () => {
      if (settled) return;
      settled = true;
      resolve(cap);
    });

    proc.on('error', (err) => {
      log('error', slotId, `adb spawn error: ${err.message}`);
      if (androidCaptures.get(key) === cap) {
        androidCaptures.delete(key);
      }
      if (!settled) {
        settled = true;
        reject(err);
      }
    });

    proc.on('exit', (code) => {
      const current = androidCaptures.get(key);
      if (!settled) {
        settled = true;
        if (current === cap) {
          androidCaptures.delete(key);
        }
        reject(new Error(`adb screenrecord exited before spawn (code=${code ?? 'null'})`));
        return;
      }
      if (current === cap) {
        const next = restartCount + 1;
        if (next >= 3) {
          log('error', slotId, `screenrecord exited code=${code}, max restarts reached`);
          androidCaptures.delete(key);
          return;
        }
        log('restart', slotId, `screenrecord exited code=${code}, restarting (${next}/3)`);
        void spawnAndroid(config, onFrame, next).catch((err: unknown) => {
          log(
            'error',
            slotId,
            `adb restart failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      }
    });
  });
}

// --- Public API ---

export async function startCapture(
  config: ScreenCaptureConfig,
  onFrame: (frame: Buffer) => void,
): Promise<void> {
  // Stop any existing capture for this slot first
  stopCapture(config);

  if (config.platform === 'android') {
    await spawnAndroid(config, onFrame);
  } else {
    // iOS, chrome-extension, web — all go through shared capture-helper
    await addMacOsSink(
      config,
      buildStreamSink(captureKey(config), config.slotId, onFrame, frameRoutingKey(config)),
    );
  }
}

export function stopCapture(configOrSlotId: ScreenCaptureConfig | string): void {
  const key =
    typeof configOrSlotId === 'string' ? `${configOrSlotId}:` : captureKey(configOrSlotId);
  if (typeof configOrSlotId !== 'string') {
    cancelPendingStart(key);
  }
  // Check Android
  const androidCap = typeof configOrSlotId === 'string' ? null : androidCaptures.get(key);
  if (androidCap) {
    log('stop', key);
    androidCaptures.delete(key);
    try {
      androidCap.proc.kill('SIGTERM');
    } catch {
      /* already dead */
    }
    return;
  }

  // Check macOS (shared capture-helper)
  if (typeof configOrSlotId === 'string') {
    cancelPendingStartsByPrefix(key);
    if (!machineCapture) return;
    for (const existingKey of Array.from(machineCapture.sinkToTarget.keys())) {
      if (existingKey.startsWith(key)) removeMacOsSink(existingKey);
    }
    return;
  }
  removeMacOsSink(key);
}

export async function startMacOsRecording(
  params: StartRecordingParams,
): Promise<{ helperPid: number; sessionId: string; targetKey: string }> {
  const {
    recordingId,
    outputPath,
    windowName,
    appName,
    targetPid,
    maxFps = 15,
    maxSize = 720,
  } = params;
  if (!windowName && !targetPid) {
    throw new Error('recording requires windowName or targetPid');
  }
  if (process.platform !== 'darwin') {
    throw new Error('macOS recording control is only supported on darwin');
  }

  const sinkKey = `record:${recordingId}`;
  stopMacOsRecording(recordingId);

  const writer = createWriteStream(outputPath, { flags: 'w' });
  const sink: RecordingSink = {
    key: sinkKey,
    sinkType: 'record',
    slotId: recordingId,
    recordingId,
    fifoPath: outputPath,
    minFrameIntervalMs: Math.max(1, Math.floor(1000 / maxFps)),
    lastWriteAtMs: 0,
    latestChunk: null,
    tickTimer: null,
    writer,
    queue: [],
    queueBytes: 0,
    backpressured: false,
    maxQueueBytes: RECORDING_MAX_QUEUE_BYTES,
    stats: createSinkStats(),
    droppedDueToBackpressure: false,
  };

  writer.on('error', (err) => {
    logRecordingDegrade(sink, `writer error: ${err.message}`);
  });

  const config: ScreenCaptureConfig = {
    slotId: recordingId,
    platform: 'ios',
    maxFps,
    maxSize,
    ...(windowName ? { iosWindowName: windowName } : {}),
    ...(appName ? { windowAppName: appName } : {}),
    ...(targetPid ? { targetPid } : {}),
  };

  try {
    return await addMacOsSink(config, sink);
  } catch (err) {
    cleanupSink(sink);
    throw err;
  }
}

export function stopMacOsRecording(recordingId: string): void {
  removeMacOsSink(`record:${recordingId}`);
}

export async function startMacOsProbe(
  params: StartProbeParams,
): Promise<{ helperPid: number; sessionId: string; targetKey: string }> {
  const { probeId, windowName, appName, targetPid, maxFps = 15, maxSize = 720 } = params;
  if (!windowName && !targetPid) {
    throw new Error('probe requires windowName or targetPid');
  }
  stopMacOsProbe(probeId);
  const config: ScreenCaptureConfig = {
    slotId: probeId,
    platform: 'ios',
    maxFps,
    maxSize,
    ...(windowName ? { iosWindowName: windowName } : {}),
    ...(appName ? { windowAppName: appName } : {}),
    ...(targetPid ? { targetPid } : {}),
  };
  const sink: ProbeSink = {
    key: `probe:${probeId}`,
    sinkType: 'probe',
    slotId: probeId,
    probeId,
    stats: createSinkStats(),
    lastFrameAtMs: 0,
  };
  return addMacOsSink(config, sink);
}

export function stopMacOsProbe(probeId: string): void {
  removeMacOsSink(`probe:${probeId}`);
}

export function getMacOsCaptureOwnerStatus(): {
  helperPid: number | null;
  sessionCount: number;
  sessions: Array<{
    sessionId: string;
    targetKey: string;
    sinks: Array<{
      key: string;
      type: string;
      frames: number;
      bytes: number;
      droppedFrames: number;
      lastFrameAtMs?: number;
    }>;
  }>;
} {
  return {
    helperPid: machineCapture?.proc.pid ?? null,
    sessionCount: machineCapture?.sessions.size ?? 0,
    sessions: machineCapture
      ? Array.from(machineCapture.sessions.values()).map((session) => ({
          sessionId: session.sessionId,
          targetKey: session.targetKey,
          sinks: Array.from(session.sinks.values()).map((sink) => ({
            key: sink.key,
            type: sink.sinkType,
            frames: sink.stats.frames,
            bytes: sink.stats.bytes,
            droppedFrames: sink.stats.droppedFrames,
            ...(sink.sinkType === 'probe' ? { lastFrameAtMs: sink.lastFrameAtMs } : {}),
          })),
        }))
      : [],
  };
}

export function stopAllCaptures(): void {
  captureGeneration += 1;
  cancelAllPendingStarts();

  // Android
  for (const [, cap] of androidCaptures) {
    try {
      cap.proc.kill('SIGTERM');
    } catch {
      /* already dead */
    }
  }
  androidCaptures.clear();

  // macOS
  if (machineCapture) {
    terminateMachineCapture(machineCapture, 'stop all captures');
  }
}
