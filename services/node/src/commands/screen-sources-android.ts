// screen-sources-android.ts — node-side consumer table for Android scrcpy sources.
// One AndroidSource per serial (target `android:<serial>`); stream consumers share it and
// the source runs at the arbitrated tier. A passive source cannot serve IDR requests, so joining
// or congested consumers wait for the next periodic keyframe; while a control session holds the
// serial the source runs interactive and resets its encoder instead.

import {
  SCREEN_STREAM_TIER_PROFILES,
  type ScreenStreamTier,
  type ScreenSubscribeResult,
} from '@farmslot/protocol';

import type { ScrcpyControlChannel } from './scrcpy-control-channel.js';
import {
  type AndroidSource,
  type AndroidVideoFrame,
  startAndroidSource,
} from './screen-android.js';
import { arbitrateTier, hostFocusLedger } from './screen-arbiter.js';
import { screenHooks } from './screen-hooks.js';
import { createIdrThrottle, emitSourceFrame, requestCoalescedIdr } from './screen-sinks.js';
import type { FrameSource, StreamSink } from './screen-types.js';

interface AndroidTarget extends FrameSource {
  targetKey: string;
  serial: string;
  source: AndroidSource | null;
  starting: Promise<AndroidSource> | null;
  sinks: Map<string, StreamSink>;
  effectiveTier: ScreenStreamTier;
  /** Tier of the running scrcpy session; switches when the first frame of a newer captureGen
   *  (the restart started for `pendingTier`) arrives. */
  appliedTier: ScreenStreamTier;
  pendingTier: { tier: ScreenStreamTier; fromCaptureGen: number } | null;
  width: number;
  height: number;
  captureGen: number;
  geomGen: number;
  stopped: boolean;
}

const androidTargets = new Map<string, AndroidTarget>();
/** Serials under an authorized control session; a source started meanwhile opens its control socket. */
const interactiveSerials = new Set<string>();

function log(action: string, key: string, detail?: string): void {
  console.log(`[screen] ${action} slot=${key}${detail ? ` ${detail}` : ''}`);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function resultFor(target: AndroidTarget, sink: StreamSink): ScreenSubscribeResult {
  return {
    ok: true,
    protocolVersion: sink.wireVersion,
    requestedTier: sink.requestedTier,
    effectiveTier: target.effectiveTier,
    captureGen: target.captureGen,
    geomGen: target.geomGen,
    width: target.width,
    height: target.height,
    geometryTrusted: true,
  };
}

function arbitrate(target: AndroidTarget, currentTier: ScreenStreamTier | null) {
  return arbitrateTier({
    consumers: Array.from(target.sinks.values(), (sink) => ({
      id: sink.key,
      kind: sink.sinkType,
      requestedTier: sink.requestedTier,
    })),
    currentTier,
    otherFocusTargets: hostFocusLedger.othersAt(target.targetKey),
  });
}

function onFrame(target: AndroidTarget, frame: AndroidVideoFrame): void {
  if (target.stopped) return;
  target.width = frame.width;
  target.height = frame.height;
  const pending = target.pendingTier;
  if (pending && frame.captureGen !== pending.fromCaptureGen) {
    target.appliedTier = pending.tier;
    target.pendingTier = null;
  }
  target.captureGen = frame.captureGen;
  target.geomGen = frame.geomGen;
  emitSourceFrame(target, target.sinks.values(), frame);
}

function stopTarget(target: AndroidTarget, reason: string): void {
  if (target.stopped) return;
  target.stopped = true;
  hostFocusLedger.set(target.targetKey, null);
  if (androidTargets.get(target.targetKey) === target) androidTargets.delete(target.targetKey);
  log('android-stop', target.targetKey, reason);
  const stopSource = (source: AndroidSource) =>
    source.stop().catch((err: unknown) => {
      log('android-stop-failed', target.targetKey, errorMessage(err));
    });
  if (target.source) void stopSource(target.source);
  else
    void target.starting?.then(stopSource, (err: unknown) => {
      log('android-start-abandoned', target.targetKey, errorMessage(err));
    });
}

function applyTier(target: AndroidTarget): void {
  const next = arbitrate(target, target.effectiveTier);
  hostFocusLedger.set(target.targetKey, next);
  if (next === target.effectiveTier || !target.source) return;
  log('android-reconfigure', target.targetKey, `${target.effectiveTier}->${next}`);
  target.effectiveTier = next;
  target.pendingTier = { tier: next, fromCaptureGen: target.captureGen };
  target.source.reconfigure(SCREEN_STREAM_TIER_PROFILES[next]).catch((err: unknown) => {
    log('android-reconfigure-failed', target.targetKey, errorMessage(err));
  });
}

// A released focus slot may admit a target that was capped to grid.
hostFocusLedger.onRelease(() => {
  for (const target of Array.from(androidTargets.values())) {
    if (!target.stopped) applyTier(target);
  }
});

function createTarget(serial: string): AndroidTarget {
  const idr = createIdrThrottle(screenHooks().idrClock);
  const target: AndroidTarget = {
    targetKey: `android:${serial}`,
    serial,
    source: null,
    starting: null,
    sinks: new Map(),
    effectiveTier: 'grid',
    appliedTier: 'grid',
    pendingTier: null,
    width: 0,
    height: 0,
    captureGen: 0,
    geomGen: 0,
    geometryTrusted: true,
    stopped: false,
    // An encoder reset is expensive, so requests coalesce like the macOS ones. A passive source
    // answers `supported: false`; its 2 s keyframe interval recovers.
    requestIdr: (kind) =>
      requestCoalescedIdr(idr, kind, () => {
        if (!target.stopped) target.source?.requestIdr();
      }),
  };
  androidTargets.set(target.targetKey, target);
  return target;
}

async function startSource(target: AndroidTarget): Promise<void> {
  target.effectiveTier = arbitrate(target, null);
  target.appliedTier = target.effectiveTier;
  target.pendingTier = null;
  hostFocusLedger.set(target.targetKey, target.effectiveTier);
  const start = screenHooks().startAndroidSource ?? startAndroidSource;
  target.starting = start({
    serial: target.serial,
    profile: SCREEN_STREAM_TIER_PROFILES[target.effectiveTier],
    interactive: interactiveSerials.has(target.serial),
    onFrame: (frame) => onFrame(target, frame),
    onFatal: (err) => {
      log('android-fatal', target.targetKey, err.message);
      stopTarget(target, 'source gave up');
    },
    log: (action, detail) => log(action, target.targetKey, detail),
  });
  const source = await target.starting;
  target.starting = null;
  if (target.stopped) return;
  target.source = source;
  target.captureGen = source.captureGen;
  target.width = source.width;
  target.height = source.height;
  applyTier(target);
  // Control may have been taken or released while the source was starting.
  await source.setInteractive(interactiveSerials.has(target.serial));
}

/** Takes or drops the control socket of a serial, now and for any source started later. */
export async function setAndroidInteractive(serial: string, interactive: boolean): Promise<void> {
  if (interactive) interactiveSerials.add(serial);
  else interactiveSerials.delete(serial);
  await androidTargets.get(`android:${serial}`)?.source?.setInteractive(interactive);
}

/** The live capture of a serial: its current geometry and, while interactive, its control socket. */
export function androidCapture(
  serial: string,
): { source: FrameSource; control: ScrcpyControlChannel | null } | null {
  const target = androidTargets.get(`android:${serial}`);
  if (!target?.source || target.stopped) return null;
  return { source: target, control: target.source.control };
}

/** Attaches a stream consumer, starting the device source when it is the first one. */
export async function attachAndroidStream(
  serial: string,
  sink: StreamSink,
): Promise<ScreenSubscribeResult> {
  const existing = androidTargets.get(`android:${serial}`);
  const target = existing && !existing.stopped ? existing : createTarget(serial);
  target.sinks.set(sink.key, sink);
  log('sink-attach', sink.key, `target=${target.targetKey}`);
  try {
    if (target.source) {
      applyTier(target);
      target.requestIdr('explicit');
    } else if (target.starting) await target.starting;
    else await startSource(target);
  } catch (err) {
    target.sinks.delete(sink.key);
    if (target.sinks.size === 0) stopTarget(target, 'start failed');
    throw err;
  }
  if (target.sinks.get(sink.key) !== sink) throw new Error(`capture cancelled for ${sink.key}`);
  return resultFor(target, sink);
}

function targetOfSink(key: string): AndroidTarget | undefined {
  for (const target of androidTargets.values()) if (target.sinks.has(key)) return target;
  return undefined;
}

/** Idempotent re-subscribe of an attached consumer: tier change only, never a restart. */
export function upsertAndroidStream(
  key: string,
  targetSignature: string,
  update: Pick<StreamSink, 'requestedTier' | 'transport' | 'wireVersion' | 'frameKey'>,
): ScreenSubscribeResult | null {
  const target = targetOfSink(key);
  const sink = target?.sinks.get(key);
  if (!target || !sink || sink.targetSignature !== targetSignature) return null;
  Object.assign(sink, update);
  applyTier(target);
  return resultFor(target, sink);
}

export function detachAndroidSinks(matches: (key: string) => boolean): void {
  for (const target of Array.from(androidTargets.values())) {
    const removed = Array.from(target.sinks.keys()).filter(matches);
    if (removed.length === 0) continue;
    for (const key of removed) {
      target.sinks.delete(key);
      log('sink-detach', key, `target=${target.targetKey}`);
    }
    if (target.sinks.size === 0) stopTarget(target, 'no consumers left');
    else applyTier(target);
  }
}

export function androidTargetForSinkPrefix(prefix: string): AndroidSource | null {
  for (const target of androidTargets.values()) {
    for (const key of target.sinks.keys()) if (key.startsWith(prefix)) return target.source;
  }
  return null;
}

export function stopAllAndroidSources(): void {
  for (const target of Array.from(androidTargets.values())) stopTarget(target, 'stop all captures');
}
