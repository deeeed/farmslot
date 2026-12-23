// Interactive control sessions (ADR-081 §4): at most one per device. The gateway decides who may
// hold a device; this module only refuses input that does not match the picture now captured, and
// makes sure no way of ending a session leaves a finger pressed.

import {
  DeviceControlRefusal,
  type DeviceIdentity,
  type DeviceInputEvent,
  type NodeDeviceInputParams,
  type NodeDeviceStartParams,
  type NodeDeviceStartResult,
} from '@farmslot/protocol';

import { probeAndroidInput, ScrcpyInputBackend } from './device-input-android.js';
import type { DeviceInputBackend } from './device-input-backend.js';
import { parseDeviceInputEvent } from './device-input-event.js';
import { IdbInputBackend } from './device-input-ios.js';
import { resolveSimulator } from './ios-simctl.js';
import { currentMachineCapture } from './screen-macos.js';
import { onSourceGeneration } from './screen-source-events.js';
import { androidCapture } from './screen-sources-android.js';
import type { FrameSource } from './screen-types.js';

interface ControlSession {
  controlId: string;
  /** The capture target of this device: `ios:<udid>` or `android:<serial>`. */
  targetKey: string;
  opening: Promise<NodeDeviceStartResult>;
  backend: DeviceInputBackend | null;
  /** Why there is no backend. */
  detail: string;
  /** Input runs one event at a time, in arrival order. */
  queue: Promise<void>;
  /** Set once the session is over; resolves when its fingers are lifted and its channel closed. */
  ending: Promise<void> | null;
}

const sessions = new Map<string, ControlSession>();

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The live capture of a device, or null: its size, generations and trust are the current ones. */
function liveSource(targetKey: string): FrameSource | null {
  if (targetKey.startsWith('android:')) {
    return androidCapture(targetKey.slice('android:'.length))?.source ?? null;
  }
  return currentMachineCapture()?.sessions.get(targetKey) ?? null;
}

async function targetKeyOf(platform: string, identity: DeviceIdentity): Promise<string> {
  if (platform === 'android' && identity.key === 'adb_serial') return `android:${identity.value}`;
  if (platform === 'ios' && identity.key !== 'adb_serial') {
    const { udid, state } = await resolveSimulator(identity);
    if (state === 'Booted') return `ios:${udid}`;
    throw new DeviceControlRefusal('INPUT_UNAVAILABLE', `simulator ${udid} is ${state}.`);
  }
  throw new DeviceControlRefusal(
    'INPUT_UNAVAILABLE',
    `${platform} cannot be controlled through ${identity.key}.`,
  );
}

async function openBackend(session: ControlSession): Promise<NodeDeviceStartResult> {
  const deviceId = session.targetKey.slice(session.targetKey.indexOf(':') + 1);
  let result: NodeDeviceStartResult = { inputCapability: 'ready' };
  let backend: DeviceInputBackend | null = null;
  if (session.targetKey.startsWith('android:')) {
    result = await probeAndroidInput(deviceId);
    if (result.inputCapability === 'ready') backend = await ScrcpyInputBackend.open(deviceId);
  } else {
    try {
      backend = await IdbInputBackend.open(deviceId);
    } catch (error) {
      if (!(error instanceof DeviceControlRefusal)) throw error;
      // Viewing and tools still work without an input backend, so control itself is granted.
      result = { inputCapability: 'unverified', detail: error.message };
    }
  }
  if (session.ending) {
    await backend?.close();
    throw new DeviceControlRefusal('CONTROL_NOT_HELD', 'control ended while it was starting.');
  }
  session.backend = backend;
  session.detail = result.detail ?? '';
  return result;
}

function endSession(session: ControlSession): Promise<void> {
  if (session.ending) return session.ending;
  if (sessions.get(session.controlId) === session) sessions.delete(session.controlId);
  const close = () => session.backend?.close();
  // A session still opening sees `ending` and closes its backend itself before `opening` rejects.
  session.ending = session.backend ? session.backend.close() : session.opening.then(close, close);
  return session.ending;
}

/** Starting again with the same id joins that session; a new id takes the device over. */
export async function startDeviceControl(
  params: NodeDeviceStartParams,
): Promise<NodeDeviceStartResult> {
  const targetKey = await targetKeyOf(params.platform, params.identity);
  const known = sessions.get(params.controlId);
  if (known && known.targetKey !== targetKey) {
    throw new DeviceControlRefusal(
      'CONTROL_NOT_HELD',
      'this control id belongs to another device.',
    );
  }
  if (known) return known.opening;
  const previous = Array.from(sessions.values()).filter((other) => other.targetKey === targetKey);
  const session: ControlSession = {
    controlId: params.controlId,
    targetKey,
    opening: Promise.resolve({ inputCapability: 'unverified' }),
    backend: null,
    detail: '',
    queue: Promise.resolve(),
    ending: null,
  };
  sessions.set(session.controlId, session);
  session.opening = Promise.all(previous.map(endSession)).then(() => openBackend(session));
  try {
    return await session.opening;
  } catch (error) {
    await endSession(session);
    throw error;
  }
}

async function dispatch(backend: DeviceInputBackend, event: DeviceInputEvent, source: FrameSource) {
  switch (event.type) {
    case 'touch':
      return backend.touch(event.phase, event.pointerId, event.u, event.v, source);
    case 'scroll':
      return backend.scroll(event.u, event.v, event.dx, event.dy, source);
    case 'key':
      return backend.key(event.key);
    case 'text':
      return backend.text(event.text);
  }
}

/** The refusal names what the helper reported about the picture the client saw, or nothing. */
export async function untrustedPicture(
  source: Pick<FrameSource, 'captureGen' | 'whyUntrusted'> | null,
  seen: Pick<NodeDeviceInputParams, 'captureGeneration' | 'geometryGeneration'>,
) {
  const untrustedReason =
    source?.captureGen === seen.captureGeneration
      ? await source.whyUntrusted?.(seen.geometryGeneration)
      : undefined;
  return new DeviceControlRefusal(
    'GEOMETRY_UNTRUSTED',
    source
      ? `the video is not cropped to the device screen${untrustedReason ? ` (${untrustedReason})` : ''}, so a touch could land elsewhere.`
      : 'the device has no live video on this node.',
    untrustedReason ? { untrustedReason } : undefined,
  );
}

type UncheckedInput = Omit<NodeDeviceInputParams, 'event'> & { event: unknown };

async function applyInput(
  session: ControlSession,
  params: UncheckedInput,
  event: DeviceInputEvent,
): Promise<void> {
  if (session.ending) throw new DeviceControlRefusal('CONTROL_NOT_HELD', 'control has ended.');
  if (!session.backend) {
    throw new DeviceControlRefusal('INPUT_UNAVAILABLE', session.detail || 'input is starting.');
  }
  const source = liveSource(session.targetKey);
  if (!source?.geometryTrusted) {
    await session.backend.releaseHeld();
    throw await untrustedPicture(source, params);
  }
  if (
    source.captureGen !== params.captureGeneration ||
    source.geomGen !== params.geometryGeneration
  ) {
    await session.backend.releaseHeld();
    throw new DeviceControlRefusal(
      'STALE_DEVICE_GENERATION',
      `input was for frame ${params.captureGeneration}/${params.geometryGeneration}, the device shows ${source.captureGen}/${source.geomGen}.`,
    );
  }
  await dispatch(session.backend, event, source);
}

/** Resolves once the event reached the device's input channel (an `up`: once it was acked). */
export function sendDeviceInput(params: UncheckedInput): Promise<void> {
  const session = sessions.get(params.controlId);
  if (!session) {
    return Promise.reject(
      new DeviceControlRefusal('CONTROL_NOT_HELD', 'no such control session on this node.'),
    );
  }
  const event = parseDeviceInputEvent(params.event);
  const applied = session.queue.then(() => applyInput(session, params, event));
  // The caller gets `applied` and its error; the queue only needs to know it settled.
  session.queue = applied.then(
    () => undefined,
    () => undefined,
  );
  return applied;
}

/** Idempotent. Held fingers are lifted before this resolves. */
export async function stopDeviceControl(controlId: string): Promise<void> {
  const session = sessions.get(controlId);
  if (session) await endSession(session);
}

/** The gateway is gone or the node is: nobody is left who may hold a device. */
export async function stopAllDeviceControl(): Promise<void> {
  const ended = await Promise.allSettled(Array.from(sessions.values(), endSession));
  for (const result of ended) {
    if (result.status === 'rejected') {
      console.warn(`[device-control] release failed: ${errorMessage(result.reason)}`);
    }
  }
}

// A gesture does not survive a geometry change. Android's source releases its own pointers.
onSourceGeneration((targetKey) => {
  for (const session of sessions.values()) {
    if (session.targetKey !== targetKey) continue;
    session.backend?.releaseHeld().catch((error: unknown) => {
      console.warn(`[device-control] ${targetKey} release failed: ${errorMessage(error)}`);
    });
  }
});
