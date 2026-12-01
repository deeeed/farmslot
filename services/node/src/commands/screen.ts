// screen.ts — Local screen capture for agent-mediated streaming
// Spawns capture-helper (iOS/browser) or adb screenrecord (Android) on the same machine.
// Frames are wrapped in a binary envelope (0xAF magic) and sent to the gateway.
//
// macOS: one capture-helper process per machine captures all windows (Simulator + browser).
// Windows are added/removed dynamically via stdin commands — zero disruption to existing streams.
// Android: per-slot adb screenrecord (unchanged).

import { type ChildProcess, spawn, type SpawnOptions } from 'node:child_process';
import { createWriteStream } from 'node:fs';

import { encodeNodeFrame } from '@farmslot/capabilities/screen-frame';
import { createH264FrameSplitter } from '@farmslot/capabilities/screen-h264';

import { captureHelperPath } from './capture-helper-path.js';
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
export { screenshotForSlot } from './screen-screenshot.js';
export type { ScreenCaptureConfig, StartProbeParams, StartRecordingParams };

const androidCaptures = new Map<string, AndroidCapture>();
let machineCapture: MachineCapture | null = null;
let retiringCaptureExit: Promise<void> | null = null;
let captureGeneration = 0;
const MACOS_CAPTURE_WAIT_TIMEOUT_MS = 60_000;
const CAPTURE_HELPER_KILL_GRACE_MS = 2_000;
const POST_SIGKILL_EXIT_GRACE_MS = 250;
const RECORDING_MAX_QUEUE_BYTES = 4 * 1024 * 1024;

interface ScreenCaptureTestHooks {
  spawn?: CaptureProcessSpawner;
  ensureLiveBrowserPid?: typeof ensureLiveBrowserPid;
  captureHelperPath?: () => string;
  killGraceMs?: number;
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

function captureWaitTimeoutMs(): number {
  return testHooks.waitTimeoutMs ?? MACOS_CAPTURE_WAIT_TIMEOUT_MS;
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
            drainAddQueue(mc);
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

function wireAndroidStderr(proc: ChildProcess, cap: AndroidCapture): void {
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
      const frame = encodeNodeFrame(sink.slotId, payload, keyFrame, session.width, session.height);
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
      sink.slotId,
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

function assertCaptureGeneration(generation: number): void {
  if (generation !== captureGeneration) {
    throw new Error('capture cancelled during teardown');
  }
}

function markMachineCaptureExited(mc: MachineCapture): void {
  mc.exited = true;
  clearKillTimer(mc);
  mc.resolveExit();
}

function trackRetiringCapture(mc: MachineCapture): void {
  if (mc.exited || mc.proc.exitCode !== null || mc.proc.signalCode !== null) {
    markMachineCaptureExited(mc);
    return;
  }
  const previous = retiringCaptureExit;
  const tracked = (previous ? previous.then(() => mc.exitPromise) : mc.exitPromise).finally(() => {
    if (retiringCaptureExit === tracked) {
      retiringCaptureExit = null;
    }
  });
  retiringCaptureExit = tracked;
}

function killMachineCaptureProc(mc: MachineCapture): void {
  if (mc.exited || mc.proc.exitCode !== null || mc.proc.signalCode !== null) {
    markMachineCaptureExited(mc);
    return;
  }
  let termSent = false;
  try {
    termSent = mc.proc.kill('SIGTERM') !== false;
  } catch {
    termSent = false;
  }
  if (!termSent) {
    markMachineCaptureExited(mc);
    return;
  }
  if (!mc.killTimer) {
    mc.killTimer = setTimeout(() => {
      mc.killTimer = null;
      if (mc.exited || mc.proc.exitCode !== null || mc.proc.signalCode !== null) {
        markMachineCaptureExited(mc);
        return;
      }
      log('sigkill', 'machine', `pid=${mc.proc.pid ?? 0} ignored SIGTERM`);
      let killSent = false;
      try {
        killSent = mc.proc.kill('SIGKILL') !== false;
      } catch {
        killSent = false;
      }
      if (!killSent) {
        markMachineCaptureExited(mc);
        return;
      }
      mc.killTimer = setTimeout(() => {
        mc.killTimer = null;
        if (!mc.exited) {
          markMachineCaptureExited(mc);
        }
      }, POST_SIGKILL_EXIT_GRACE_MS);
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
  mc.sessions.delete(targetKey);
  mc.windowIndexToTarget.delete(session.windowIndex);
  try {
    mc.proc.stdin?.write(`-${session.windowIndex}\n`);
  } catch {
    /* helper stdin already closed */
  }
  log('remove-window', targetKey, `index=${session.windowIndex} session=${session.sessionId}`);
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

async function ensureMachineCapture(
  maxFps: number,
  maxSize: number,
  generation: number,
): Promise<MachineCapture> {
  while (true) {
    assertCaptureGeneration(generation);
    if (machineCapture) {
      if (machineCapture.disposed || machineCapture.exited) {
        machineCapture = null;
      } else if (isCaptureCompatible(machineCapture, maxFps, maxSize)) {
        return machineCapture;
      } else if (isMachineCaptureIdle(machineCapture)) {
        terminateMachineCapture(machineCapture, 'replacing idle capture with incompatible config');
      } else {
        throw new Error(
          `shared capture already running at ${machineCapture.maxFps}fps/${machineCapture.maxSize}px; cannot satisfy ${maxFps}fps/${maxSize}px without a separate owner`,
        );
      }
    }

    if (retiringCaptureExit) {
      await retiringCaptureExit;
      continue;
    }

    assertCaptureGeneration(generation);
    break;
  }

  log('spawn', 'machine', `fps=${maxFps} size=${maxSize}`);

  const proc = spawnProcess(
    resolvedCaptureHelperPath(),
    ['stream', '--framed', '--max-fps', String(maxFps), '--max-size', String(maxSize)],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );

  let resolveExit = () => {};
  const exitPromise = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });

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
    markMachineCaptureExited(mc);
    if (machineCapture === mc) {
      log('error', 'machine', err.message);
      machineCapture = null;
    }
    disposeMachineCapture(mc, err);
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
): Promise<{ sessionId: string; helperPid: number; targetKey: string }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const waiter: PendingAddWaiter = {
      resolve: (session) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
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
        reject(err);
      },
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const index = inFlight.waiters.indexOf(waiter);
      if (index >= 0) inFlight.waiters.splice(index, 1);
      reject(new Error(`timed out waiting for capture ${selector.rawCommand}`));
    }, captureWaitTimeoutMs());
    inFlight.waiters.push(waiter);
  });
}

async function addMacOsSink(
  config: ScreenCaptureConfig,
  sink: CaptureSink,
): Promise<{ sessionId: string; helperPid: number; targetKey: string }> {
  const generation = captureGeneration;
  const { slotId, maxFps = 15, maxSize = 720 } = config;
  if ((config.platform === 'chrome-extension' || config.platform === 'web') && !config.targetPid) {
    const livePid = await resolveLiveBrowserPid(config);
    assertCaptureGeneration(generation);
    if (livePid !== config.browserPid) {
      config = { ...config, browserPid: livePid };
    }
  }
  const selector = selectorForConfig(config);
  const mc = await ensureMachineCapture(maxFps, maxSize, generation);
  try {
    const existing = findMacSession(mc, selector);
    if (existing) {
      if (!isCaptureCompatible(existing, maxFps, maxSize)) {
        throw new Error(
          `existing shared session ${existing.sessionId} is ${existing.maxFps}fps/${existing.maxSize}px; requested ${maxFps}fps/${maxSize}px`,
        );
      }
      attachSinkToSession(mc, existing, sink);
      return {
        sessionId: existing.sessionId,
        helperPid: mc.proc.pid ?? 0,
        targetKey: existing.targetKey,
      };
    }

    const inFlight = findInFlightAdd(mc, selector);
    if (inFlight) {
      log('dedupe-add', sink.key, `waiting for target=${selector.rawCommand}`);
      return await waitForInFlightAdd(mc, inFlight, selector, sink);
    }

    return await new Promise<{ sessionId: string; helperPid: number; targetKey: string }>(
      (resolve, reject) => {
        mc.addQueue.push({
          config,
          targetKey: selector.rawCommand,
          selector,
          firstSink: sink,
          key: sink.key,
          slotId,
          resolve: (session) => {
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
  } catch (err) {
    stopMachineCaptureIfIdle(mc, 'add failed, no sessions left');
    throw err;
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
  if (!machineCapture) return;
  detachSinkByKey(machineCapture, key);
}

// --- Android spawn ---

function spawnAndroid(
  config: ScreenCaptureConfig,
  onFrame: (frame: Buffer) => void,
  restartCount = 0,
): AndroidCapture {
  const { slotId, maxSize = 720, androidSerial } = config;
  if (!androidSerial) throw new Error(`No Android serial for slot ${slotId}`);

  const sizeArg = `${maxSize}x${maxSize}`;
  log('spawn-android', slotId, `serial=${androidSerial} size=${maxSize} restart=${restartCount}`);

  const proc = spawn(
    'adb',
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
    width: 0,
    height: 0,
    // Shared H.264 splitter (@farmslot/capabilities) encodes each frame and hands it off.
    // width/height are read live — they arrive on stderr after the first frames.
    h264: createH264FrameSplitter((payload, keyFrame) =>
      cap.onFrame(encodeNodeFrame(cap.slotId, payload, keyFrame, cap.width, cap.height)),
    ),
    onFrame,
    restartCount,
    config,
  };

  proc.stdout!.on('data', (chunk: Buffer) => cap.h264.push(chunk));

  wireAndroidStderr(proc, cap);

  proc.on('exit', (code) => {
    const current = androidCaptures.get(captureKey(config));
    if (current === cap) {
      const next = restartCount + 1;
      if (next >= 3) {
        log('error', slotId, `screenrecord exited code=${code}, max restarts reached`);
        androidCaptures.delete(captureKey(config));
        return;
      }
      log('restart', slotId, `screenrecord exited code=${code}, restarting (${next}/3)`);
      spawnAndroid(config, onFrame, next);
    }
  });

  androidCaptures.set(captureKey(config), cap);
  return cap;
}

// --- Public API ---

export async function startCapture(
  config: ScreenCaptureConfig,
  onFrame: (frame: Buffer) => void,
): Promise<void> {
  // Stop any existing capture for this slot first
  stopCapture(config);

  if (config.platform === 'android') {
    spawnAndroid(config, onFrame);
  } else {
    // iOS, chrome-extension, web — all go through shared capture-helper
    await addMacOsSink(config, buildStreamSink(captureKey(config), config.slotId, onFrame));
  }
}

export function stopCapture(configOrSlotId: ScreenCaptureConfig | string): void {
  const key =
    typeof configOrSlotId === 'string' ? `${configOrSlotId}:` : captureKey(configOrSlotId);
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
  if (!machineCapture) return;
  if (typeof configOrSlotId === 'string') {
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
