// screen.ts — Local screen capture for agent-mediated streaming (public API).
// macOS (iOS Simulator + browser windows): one shared capture-helper process per machine
// (screen-macos.ts), negotiated to framed protocol v2 with a v1 fallback. Android: one
// scrcpy source per device (screen-sources-android.ts). Every target keeps a consumer
// table; screen-arbiter.ts picks the effective tier. Stream consumers get 0xAE frames
// when the gateway asked for protocol v2, else legacy 0xAF frames.

import { createWriteStream } from 'node:fs';

import type {
  ScreenRequestIdrParams,
  ScreenStreamTier,
  ScreenSubscribeResult,
} from '@farmslot/protocol';

import { tierForLegacyRequest } from './screen-arbiter.js';
import { ensureLiveBrowserPid } from './screen-browser-pid.js';
import { screenHooks, screenTiming } from './screen-hooks.js';
import {
  applySessionTier,
  currentMachineCapture,
  detachSinkByKey,
  requestSessionIdr,
  stopMachineCaptureIfIdle,
  terminateMachineCapture,
} from './screen-macos.js';
import { attachToOwner, type PendingStartToken } from './screen-macos-attach.js';
import {
  type BootedSimulatorLookupResult,
  checkHeadlessBrowserProcess,
  isSimulatorViewerName,
  isSimulatorWindowMissingError,
  lookupBootedSimulator,
  openSimulatorGui,
  resolveSimulatorViewer,
} from './screen-simulator.js';
import {
  buildStreamSink,
  cleanupSink,
  createSinkStats,
  failRecordingSink,
  RECORDING_MAX_QUEUE_BYTES,
} from './screen-sinks.js';
import {
  androidTargetForSinkPrefix,
  attachAndroidStream,
  detachAndroidSinks,
  stopAllAndroidSources,
  upsertAndroidStream,
} from './screen-sources-android.js';
import type {
  CaptureSink,
  MachineCapture,
  MacWindowSession,
  ProbeSink,
  RecordingSink,
  ScreenCaptureConfig,
  SimulatorViewer,
  StartProbeParams,
  StartRecordingParams,
  StreamSink,
  StreamTransport,
  TargetSelector,
} from './screen-types.js';
export { resolveAdbBinary } from './adb-path.js';
export { setScreenCaptureHooksForTests } from './screen-hooks.js';
export { screenshotForSlot } from './screen-screenshot.js';
export type { ScreenCaptureConfig, StartProbeParams, StartRecordingParams, StreamTransport };

export const HEADLESS_BROWSER_CAPTURE_ERROR =
  'Browser is running in headless mode (no desktop window to capture)';

const pendingStarts = new Map<string, PendingStartToken>();
let captureGeneration = 0;

function log(action: string, slotId: string, detail?: string) {
  console.log(`[screen] ${action} slot=${slotId}${detail ? ` ${detail}` : ''}`);
}

function captureKey(config: Pick<ScreenCaptureConfig, 'slotId' | 'resourceId' | 'platform'>) {
  return `${config.slotId}:${config.resourceId ?? config.platform}`;
}

function frameRoutingKey(config: Pick<ScreenCaptureConfig, 'slotId' | 'frameKey'>): string {
  return config.frameKey || config.slotId;
}

/** One consumer per (slot resource, consumerId); the default consumer is the frame key. */
function consumerKey(config: ScreenCaptureConfig): string {
  return `${captureKey(config)}#${config.consumerId ?? frameRoutingKey(config)}`;
}

function targetSignature(config: ScreenCaptureConfig): string {
  const { platform, iosWindowName, windowAppName, targetPid, browserPid, androidSerial } = config;
  return JSON.stringify([
    platform,
    iosWindowName,
    windowAppName,
    targetPid,
    browserPid,
    androidSerial,
  ]);
}

// --- start cancellation ---

function assertStartActive(generation: number, token: PendingStartToken, sinkKey: string): void {
  if (generation !== captureGeneration) throw new Error('capture cancelled during teardown');
  if (token.cancelled) throw new Error(`capture cancelled for ${sinkKey}`);
}

function markStartTokenCancelled(token: PendingStartToken): void {
  if (token.cancelled) return;
  token.cancelled = true;
  const onCancel = token.onCancel;
  token.onCancel = undefined;
  onCancel?.();
}

function cancelPendingStarts(matches: (key: string) => boolean): void {
  for (const [key, token] of Array.from(pendingStarts.entries())) {
    if (!matches(key)) continue;
    pendingStarts.delete(key);
    markStartTokenCancelled(token);
  }
}

function waitForSimulatorGui(generation: number, token: PendingStartToken, sinkKey: string) {
  assertStartActive(generation, token, sinkKey);
  const ms = screenTiming.simulatorGuiWaitMs();
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const prevCancel = token.onCancel;
    const timer = setTimeout(() => {
      token.onCancel = prevCancel;
      try {
        assertStartActive(generation, token, sinkKey);
        resolve();
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    }, ms);
    token.onCancel = () => {
      clearTimeout(timer);
      token.onCancel = prevCancel;
      prevCancel?.();
      reject(new Error(`capture cancelled for ${sinkKey}`));
    };
  });
}

// --- target resolution ---

interface ResolvedTarget {
  selector: TargetSelector;
  lookup: BootedSimulatorLookupResult | null;
  viewer: SimulatorViewer | null;
}

function isBrowserPlatform(platform: string): boolean {
  return platform === 'chrome-extension' || platform === 'web';
}

async function resolveBrowserPid(config: ScreenCaptureConfig, guard: () => void) {
  const pid =
    config.targetPid ??
    (await (screenHooks().ensureLiveBrowserPid ?? ensureLiveBrowserPid)(config));
  guard();
  if (await checkHeadlessBrowserProcess(pid)) {
    guard();
    log('headless-browser', config.slotId, `pid=${pid}`);
    throw new Error(HEADLESS_BROWSER_CAPTURE_ERROR);
  }
  guard();
  return pid;
}

/** Canonical target: `pid:<pid>`, `ios:<udid>` for a booted simulator, else `ios-window:<app>:<name>`. */
async function resolveTarget(
  config: ScreenCaptureConfig,
  sinkType: CaptureSink['sinkType'],
  guard: () => void,
): Promise<ResolvedTarget> {
  if (isBrowserPlatform(config.platform)) {
    const pid = await resolveBrowserPid(config, guard);
    return { selector: { targetId: `pid:${pid}`, pid }, lookup: null, viewer: null };
  }
  if (config.targetPid) {
    return {
      selector: { targetId: `pid:${config.targetPid}`, pid: config.targetPid },
      lookup: null,
      viewer: null,
    };
  }
  const windowName = config.iosWindowName ?? config.slotId;
  const requested = config.windowAppName;
  const simulator = config.platform === 'ios' && (!requested || isSimulatorViewerName(requested));
  const [lookup, viewer] = simulator
    ? await Promise.all([
        lookupBootedSimulator(windowName, config.slotId),
        resolveSimulatorViewer(),
      ])
    : [null, null];
  guard();
  // A recording or probe that names no app may target any window, unless a simulator has its name.
  // A stream never may: without a viewer it still asks for Simulator.
  const anyApp = !requested && sinkType !== 'stream' && lookup?.status !== 'found';
  const appName = anyApp ? undefined : (viewer?.appName ?? requested ?? 'Simulator');
  const named = { windowName, ...(appName ? { appName } : {}) };
  if (lookup?.status === 'found') {
    const { udid, name } = lookup;
    return {
      selector: { targetId: `ios:${udid}`, ...named, windowName: name, udid },
      lookup,
      viewer,
    };
  }
  return {
    selector: { targetId: `ios-window:${appName ?? '*'}:${windowName}`, ...named },
    lookup,
    viewer,
  };
}

/** A headless booted simulator has no window: open the node's viewer once, then retry. */
async function openMissingSimulatorWindow(
  config: ScreenCaptureConfig,
  target: ResolvedTarget,
  err: unknown,
  generation: number,
  token: PendingStartToken,
  sinkKey: string,
): Promise<void> {
  const lookup = target.lookup;
  if (config.targetPid || !lookup || !isSimulatorWindowMissingError(err)) throw err;
  if (lookup.status === 'error') {
    const baseMessage = err instanceof Error ? err.message : String(err);
    throw new Error(`${baseMessage} (booted simulator lookup failed: ${lookup.reason})`, {
      cause: err,
    });
  }
  if (lookup.status !== 'found') throw err;
  if (!target.viewer) {
    const baseMessage = err instanceof Error ? err.message : String(err);
    throw new Error(`${baseMessage} (no DeviceHub.app or Simulator.app in the selected Xcode)`, {
      cause: err,
    });
  }
  assertStartActive(generation, token, sinkKey);
  log(
    'simulator-gui-open',
    config.slotId,
    `app=${target.viewer.appPath} name=${target.selector.windowName} udid=${lookup.udid}`,
  );
  const isCancelled = () => token.cancelled || generation !== captureGeneration;
  try {
    await openSimulatorGui(target.viewer, lookup.udid, isCancelled);
  } catch (openErr) {
    log(
      'simulator-gui-open-failed',
      config.slotId,
      openErr instanceof Error ? openErr.message : String(openErr),
    );
    throw err;
  }
  await waitForSimulatorGui(generation, token, sinkKey);
}

async function addMacOsSink(
  config: ScreenCaptureConfig,
  sink: CaptureSink,
): Promise<{ session: MacWindowSession; helperPid: number }> {
  const generation = captureGeneration;
  cancelPendingStarts((key) => key === sink.key);
  const token: PendingStartToken = { cancelled: false };
  pendingStarts.set(sink.key, token);
  const guard = () => assertStartActive(generation, token, sink.key);
  const owner: { mc: MachineCapture | null } = { mc: null };
  try {
    const target = await resolveTarget(config, sink.sinkType, guard);
    let session: MacWindowSession;
    try {
      session = await attachToOwner(target.selector, sink, guard, token, owner);
    } catch (err) {
      await openMissingSimulatorWindow(config, target, err, generation, token, sink.key);
      session = await attachToOwner(target.selector, sink, guard, token, owner);
    }
    return { session, helperPid: owner.mc?.proc.pid ?? 0 };
  } catch (err) {
    if (owner.mc) stopMachineCaptureIfIdle(owner.mc, 'add failed, no sessions left');
    throw err;
  } finally {
    token.onCancel = undefined;
    if (pendingStarts.get(sink.key) === token) pendingStarts.delete(sink.key);
  }
}

// --- public API ---

function subscribeResult(session: MacWindowSession, sink: StreamSink): ScreenSubscribeResult {
  return {
    ok: true,
    protocolVersion: sink.wireVersion,
    requestedTier: sink.requestedTier,
    effectiveTier: session.effectiveTier,
    captureGen: session.generation,
    geomGen: session.geomGen,
    width: session.width,
    height: session.height,
    geometryTrusted: session.geometryTrusted,
  };
}

type StreamUpdate = Pick<StreamSink, 'requestedTier' | 'wireVersion' | 'transport' | 'frameKey'>;

/** Idempotent re-subscribe: same consumer and target → update the consumer, never restart. */
function upsertStream(key: string, signature: string, update: StreamUpdate) {
  const mc = currentMachineCapture();
  const session = mc?.sessions.get(mc.sinkToTarget.get(key) ?? '');
  const sink = session?.sinks.get(key);
  if (mc && session && sink?.sinkType === 'stream' && sink.targetSignature === signature) {
    Object.assign(sink, update);
    applySessionTier(mc, session);
    return subscribeResult(session, sink);
  }
  return upsertAndroidStream(key, signature, update);
}

function detachConsumers(matches: (key: string) => boolean): void {
  cancelPendingStarts(matches);
  const mc = currentMachineCapture();
  for (const key of Array.from(mc?.sinkToTarget.keys() ?? [])) {
    if (mc && matches(key)) detachSinkByKey(mc, key);
  }
  detachAndroidSinks(matches);
}

export async function startCapture(
  config: ScreenCaptureConfig,
  transport: StreamTransport,
): Promise<ScreenSubscribeResult> {
  const key = consumerKey(config);
  const signature = targetSignature(config);
  const update: StreamUpdate = {
    requestedTier: config.tier ?? tierForLegacyRequest(config.maxFps),
    wireVersion: config.protocolVersion === 2 ? 2 : 1,
    transport,
    frameKey: frameRoutingKey(config),
  };
  const upserted = upsertStream(key, signature, update);
  if (upserted) return upserted;
  detachConsumers((existing) => existing === key);
  const sink = buildStreamSink({
    key,
    slotId: config.slotId,
    targetSignature: signature,
    ...update,
  });
  if (config.platform === 'android') {
    if (!config.androidSerial) throw new Error(`No Android serial for slot ${config.slotId}`);
    return attachAndroidStream(config.androidSerial, sink);
  }
  const { session } = await addMacOsSink(config, sink);
  return subscribeResult(session, sink);
}

/** A slotId string stops every consumer of that slot; a config stops one consumer. */
export function stopCapture(configOrSlotId: ScreenCaptureConfig | string): void {
  if (typeof configOrSlotId === 'string') {
    const prefix = `${configOrSlotId}:`;
    detachConsumers((key) => key.startsWith(prefix));
    return;
  }
  const key = consumerKey(configOrSlotId);
  detachConsumers((existing) => existing === key);
}

export function requestCaptureIdr(params: ScreenRequestIdrParams): {
  ok: true;
  supported: boolean;
  reason?: string;
} {
  const prefix = `${captureKey(params)}#`;
  if (params.platform === 'android') {
    const source = androidTargetForSinkPrefix(prefix);
    return source
      ? { ok: true, ...source.requestIdr() }
      : { ok: true, supported: false, reason: 'no-active-capture' };
  }
  const mc = currentMachineCapture();
  for (const [key, targetKey] of mc?.sinkToTarget ?? []) {
    const session = mc?.sessions.get(targetKey);
    if (!mc || !session || !key.startsWith(prefix)) continue;
    return requestSessionIdr(mc, session, 'explicit')
      ? { ok: true, supported: true }
      : { ok: true, supported: false, reason: 'capture-helper-v1' };
  }
  return { ok: true, supported: false, reason: 'no-active-capture' };
}

function windowConfig(
  slotId: string,
  params: Pick<StartProbeParams, 'windowName' | 'appName' | 'targetPid'>,
): ScreenCaptureConfig {
  const { windowName, appName, targetPid } = params;
  return {
    slotId,
    platform: 'ios',
    ...(windowName ? { iosWindowName: windowName } : {}),
    ...(appName ? { windowAppName: appName } : {}),
    ...(targetPid ? { targetPid } : {}),
  };
}

function ownerResult(attached: { session: MacWindowSession; helperPid: number }) {
  const { session, helperPid } = attached;
  return { helperPid, sessionId: session.sessionId, targetKey: session.targetKey };
}

/** Records the complete access-unit stream from a keyframe on. The recording pins the
 *  source's encoder tier while attached; maxFps > 15 requests `focus`. */
export async function startMacOsRecording(
  params: StartRecordingParams,
): Promise<{ helperPid: number; sessionId: string; targetKey: string }> {
  const { recordingId, outputPath, windowName, targetPid, maxFps = 15 } = params;
  if (!windowName && !targetPid) throw new Error('recording requires windowName or targetPid');
  if (process.platform !== 'darwin') {
    throw new Error('macOS recording control is only supported on darwin');
  }
  stopMacOsRecording(recordingId);
  const sink: RecordingSink = {
    key: `record:${recordingId}`,
    sinkType: 'record',
    slotId: recordingId,
    recordingId,
    fifoPath: outputPath,
    requestedTier: tierForLegacyRequest(maxFps),
    writer: createWriteStream(outputPath, { flags: 'w' }),
    queue: [],
    queueBytes: 0,
    backpressured: false,
    maxQueueBytes: RECORDING_MAX_QUEUE_BYTES,
    stats: createSinkStats(),
    awaitingKeyframe: true,
    failure: null,
  };
  sink.writer.on('error', (err) => failRecordingSink(sink, `writer error: ${err.message}`));
  try {
    return ownerResult(await addMacOsSink(windowConfig(recordingId, params), sink));
  } catch (err) {
    cleanupSink(sink);
    throw err;
  }
}

export function stopMacOsRecording(recordingId: string): void {
  const key = `record:${recordingId}`;
  detachConsumers((existing) => existing === key);
}

export async function startMacOsProbe(
  params: StartProbeParams,
): Promise<{ helperPid: number; sessionId: string; targetKey: string }> {
  const { probeId, windowName, targetPid, maxFps = 15 } = params;
  if (!windowName && !targetPid) throw new Error('probe requires windowName or targetPid');
  stopMacOsProbe(probeId);
  const sink: ProbeSink = {
    key: `probe:${probeId}`,
    sinkType: 'probe',
    slotId: probeId,
    probeId,
    requestedTier: tierForLegacyRequest(maxFps),
    stats: createSinkStats(),
    lastFrameAtMs: 0,
  };
  return ownerResult(await addMacOsSink(windowConfig(probeId, params), sink));
}

export function stopMacOsProbe(probeId: string): void {
  const key = `probe:${probeId}`;
  detachConsumers((existing) => existing === key);
}

function sinkStatus(sink: CaptureSink) {
  return {
    key: sink.key,
    type: sink.sinkType,
    requestedTier: sink.requestedTier,
    frames: sink.stats.frames,
    bytes: sink.stats.bytes,
    droppedFrames: sink.stats.droppedFrames,
    ...(sink.sinkType === 'probe' ? { lastFrameAtMs: sink.lastFrameAtMs } : {}),
    ...(sink.sinkType === 'record' && sink.failure ? { failure: sink.failure } : {}),
  };
}

export function getMacOsCaptureOwnerStatus(): {
  helperPid: number | null;
  protocolVersion: number | null;
  sessionCount: number;
  sessions: Array<{
    sessionId: string;
    targetKey: string;
    generation: number;
    effectiveTier: ScreenStreamTier;
    sinks: Array<ReturnType<typeof sinkStatus>>;
  }>;
} {
  const mc = currentMachineCapture();
  return {
    helperPid: mc?.proc.pid ?? null,
    protocolVersion: mc && mc.protocol !== 'negotiating' ? mc.protocol : null,
    sessionCount: mc?.sessions.size ?? 0,
    sessions: Array.from(mc?.sessions.values() ?? [], (session) => ({
      sessionId: session.sessionId,
      targetKey: session.targetKey,
      generation: session.generation,
      effectiveTier: session.effectiveTier,
      sinks: Array.from(session.sinks.values(), sinkStatus),
    })),
  };
}

export function stopAllCaptures(): void {
  captureGeneration += 1;
  cancelPendingStarts(() => true);
  stopAllAndroidSources();
  const mc = currentMachineCapture();
  if (mc) terminateMachineCapture(mc, 'stop all captures');
}
