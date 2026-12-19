// What a control session needs from a platform. The idb and scrcpy backends implement it; a
// WebDriverAgent backend could replace idb behind it (ADR-081 §4.3).

import type { DeviceNamedKey, DeviceTouchPhase } from '@farmslot/protocol';

import type { FrameSource } from './screen-types.js';

/** `u`/`v` are fractions of `source`'s current video; the session checked its generation. */
export interface DeviceInputBackend {
  /** A `move`, `up` or `cancel` for a pointer that is not down is already over: ignored. */
  touch(
    phase: DeviceTouchPhase,
    pointerId: number,
    u: number,
    v: number,
    source: FrameSource,
  ): Promise<void>;
  /** DOM wheel pixels: positive `dy` reads further down. */
  scroll(u: number, v: number, dx: number, dy: number, source: FrameSource): Promise<void>;
  key(key: DeviceNamedKey): Promise<void>;
  text(text: string): Promise<void>;
  /** Lifts every finger this backend still holds down. */
  releaseHeld(): Promise<void>;
  /** Releases, then gives up the input channel. */
  close(): Promise<void>;
}
