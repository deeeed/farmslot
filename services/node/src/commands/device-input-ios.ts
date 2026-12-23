// Simulator input through `idb_companion` HID (ADR-081 §4.3). One client stream stays open per
// finger, so a drag is continuous, and its closing ack is checked. A wheel scroll is a finger
// drag too: idb has no wheel event.

import {
  DeviceControlRefusal,
  type DeviceNamedKey,
  type DeviceOrientation,
  type DeviceTouchPhase,
} from '@farmslot/protocol';

import type { DeviceInputBackend } from './device-input-backend.js';
import {
  acquireIdbCompanion,
  type HidStream,
  type IdbCompanion,
  releaseIdbCompanion,
} from './idb-companion.js';
import { hidNamedKey, hidText, hidTouch, type PointSize } from './idb-hid-codec.js';
import { isLandscape, toNativePoint } from './ios-orientation.js';
import { readUiOrientation } from './ios-simctl.js';
import type { FrameSource } from './screen-types.js';

/** A wheel drag shorter than this would land as a tap, so it is never started. */
const MIN_SCROLL_POINTS = 12;
const SCROLL_IDLE_MS = 150;
/**
 * Landscape left and right have the same video size, so a 180° flip does not change the
 * geometry generation. A landscape gesture re-reads the orientation when older than this.
 */
const LANDSCAPE_MAX_AGE_MS = 2_000;

interface Finger {
  pointerId: number;
  stream: HidStream;
  x: number;
  y: number;
}

interface WheelDrag {
  u: number;
  v: number;
  /** Distance so far, as a fraction of the video. */
  du: number;
  dv: number;
  finger: Finger | null;
  idle: NodeJS.Timeout | undefined;
}

export class IdbInputBackend implements DeviceInputBackend {
  private finger: Finger | null = null;
  private wheel: WheelDrag | null = null;
  private orientation: { value: DeviceOrientation; generation: string; readAt: number } | null =
    null;

  private constructor(
    private readonly companion: IdbCompanion,
    private readonly native: PointSize,
  ) {}

  static async open(udid: string): Promise<IdbInputBackend> {
    const companion = await acquireIdbCompanion(udid);
    try {
      return new IdbInputBackend(companion, await companion.screenPoints());
    } catch (error) {
      await releaseIdbCompanion(companion);
      throw error;
    }
  }

  /** The video must agree with what the simulator says it shows, or no point can be trusted. */
  private async orientationOf(source: FrameSource): Promise<DeviceOrientation> {
    const generation = `${source.captureGen}:${source.geomGen}`;
    const landscape = source.width > source.height;
    const known = this.orientation;
    const fresh = !landscape || (known && Date.now() - known.readAt < LANDSCAPE_MAX_AGE_MS);
    if (known?.generation === generation && fresh) return known.value;
    const value = await readUiOrientation(this.companion.udid);
    if (!value || isLandscape(value) !== landscape) {
      throw new DeviceControlRefusal(
        'GEOMETRY_UNTRUSTED',
        `the video is ${landscape ? 'landscape' : 'portrait'} but the app shows ${value ?? 'an unknown orientation'}.`,
        { untrustedReason: value ? 'orientation_mismatch' : 'orientation_unknown' },
      );
    }
    this.orientation = { value, generation, readAt: Date.now() };
    return value;
  }

  private async pointAt(u: number, v: number, source: FrameSource) {
    return toNativePoint(u, v, this.native, await this.orientationOf(source));
  }

  private press(pointerId: number, at: { x: number; y: number }): Finger {
    const stream = this.companion.openHid();
    stream.write(hidTouch(at.x, at.y, 'down'));
    return { pointerId, stream, ...at };
  }

  private async lift(finger: Finger): Promise<void> {
    finger.stream.write(hidTouch(finger.x, finger.y, 'up'));
    await finger.stream.finish();
  }

  private drag(finger: Finger, at: { x: number; y: number }): void {
    finger.stream.write(hidTouch(at.x, at.y, 'down'));
    Object.assign(finger, at);
  }

  async touch(
    phase: DeviceTouchPhase,
    pointerId: number,
    u: number,
    v: number,
    source: FrameSource,
  ): Promise<void> {
    if (phase === 'down') {
      if (this.finger && this.finger.pointerId !== pointerId) {
        throw new DeviceControlRefusal('INPUT_INVALID', 'a simulator takes one finger at a time.');
      }
      await this.liftAll();
      this.finger = this.press(pointerId, await this.pointAt(u, v, source));
      return;
    }
    const finger = this.finger;
    if (finger?.pointerId !== pointerId) return;
    try {
      // A cancelled gesture ends where it was: the event's own position is not meaningful.
      if (phase !== 'cancel') this.drag(finger, await this.pointAt(u, v, source));
    } catch (error) {
      await this.liftAll();
      throw error;
    }
    if (phase === 'move') return;
    this.finger = null;
    await this.lift(finger);
  }

  async scroll(u: number, v: number, dx: number, dy: number, source: FrameSource): Promise<void> {
    if (this.finger) return;
    const orientation = await this.orientationOf(source);
    const landscape = isLandscape(orientation);
    const width = landscape ? this.native.height : this.native.width;
    const height = landscape ? this.native.width : this.native.height;
    const wheel = (this.wheel ??= { u, v, du: 0, dv: 0, finger: null, idle: undefined });
    clearTimeout(wheel.idle);
    wheel.du -= dx / width;
    wheel.dv -= dy / height;
    const at = (du: number, dv: number) =>
      toNativePoint(wheel.u + du, wheel.v + dv, this.native, orientation);
    if (!wheel.finger && Math.hypot(wheel.du * width, wheel.dv * height) >= MIN_SCROLL_POINTS) {
      wheel.finger = this.press(0, at(0, 0));
    }
    if (wheel.finger) this.drag(wheel.finger, at(wheel.du, wheel.dv));
    const [endU, endV] = [wheel.u + wheel.du, wheel.v + wheel.dv];
    // The finger ran out of screen: lift it, and the next wheel event starts again.
    if (endU <= 0 || endU >= 1 || endV <= 0 || endV >= 1) return this.endWheel();
    wheel.idle = setTimeout(() => {
      this.endWheel().catch((error: unknown) => {
        // The wheel events were already answered; the next input reports a dead channel itself.
        console.warn(`[device-control] scroll release failed: ${String(error)}`);
      });
    }, SCROLL_IDLE_MS);
  }

  private async endWheel(): Promise<void> {
    const wheel = this.wheel;
    this.wheel = null;
    clearTimeout(wheel?.idle);
    if (wheel?.finger) await this.lift(wheel.finger);
  }

  async key(key: DeviceNamedKey): Promise<void> {
    const events = hidNamedKey(key);
    if (!events) throw new DeviceControlRefusal('INPUT_INVALID', `iOS has no ${key} key.`);
    await this.companion.sendHid(events);
  }

  async text(text: string): Promise<void> {
    const events = hidText(text);
    if (!events) {
      throw new DeviceControlRefusal(
        'INPUT_INVALID',
        'simulator text is typed on a US keyboard; a character is not on it.',
      );
    }
    await this.companion.sendHid(events);
  }

  /** Called when the picture changed: what was known of the orientation is void too. */
  async releaseHeld(): Promise<void> {
    this.orientation = null;
    await this.liftAll();
  }

  private async liftAll(): Promise<void> {
    const finger = this.finger;
    this.finger = null;
    await this.endWheel();
    if (finger) await this.lift(finger);
  }

  async close(): Promise<void> {
    try {
      await this.releaseHeld();
    } finally {
      await releaseIdbCompanion(this.companion);
    }
  }
}
