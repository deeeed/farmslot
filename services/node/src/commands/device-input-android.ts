// Android input through the scrcpy control socket (ADR-081 §4.2). Taking control restarts the
// device's stream with `control=true`; releasing it goes back to the passive launch.

import {
  DeviceControlRefusal,
  type DeviceInputCapability,
  type DeviceNamedKey,
  type DeviceTouchPhase,
} from '@farmslot/protocol';

import type { DeviceInputBackend } from './device-input-backend.js';
import type { ScrcpyControlChannel } from './scrcpy-control-channel.js';
import { runAdb } from './scrcpy-forwards.js';
import { resolveAdbRunner } from './screen-android.js';
import { androidCapture, setAndroidInteractive } from './screen-sources-android.js';

/** A restart takes ~1 s on an emulator; the supervisor itself retries a lost device for longer. */
const OPEN_TIMEOUT_MS = 20_000;

const KEYCODES: Record<DeviceNamedKey, number> = {
  home: 3,
  back: 4,
  up: 19,
  down: 20,
  left: 21,
  right: 22,
  lock: 26,
  tab: 61,
  enter: 66,
  backspace: 67,
  escape: 111,
  'app-switch': 187,
};

/**
 * Whether this device lets the shell user inject input. `KEYCODE_UNKNOWN` (0) does nothing, and
 * the verdict is its exit status: vendors that gate injection behind "USB debugging (Security
 * settings)" make it throw. A failing adb is no verdict.
 */
export async function probeAndroidInput(
  serial: string,
): Promise<{ inputCapability: DeviceInputCapability; detail?: string }> {
  let status: string;
  try {
    status = await runAdb(await resolveAdbRunner(), [
      '-s',
      serial,
      'shell',
      'input keyevent 0 >/dev/null 2>&1; echo $?',
    ]);
  } catch (error) {
    return {
      inputCapability: 'unverified',
      detail: `Input could not be checked: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (status.trim() === '0') return { inputCapability: 'ready' };
  return {
    inputCapability: 'blocked-oem-security',
    detail:
      'This device refuses injected input. Enable "USB debugging (Security settings)" in its developer options.',
  };
}

export class ScrcpyInputBackend implements DeviceInputBackend {
  private constructor(private readonly serial: string) {}

  static async open(serial: string): Promise<ScrcpyInputBackend> {
    const backend = new ScrcpyInputBackend(serial);
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(new DeviceControlRefusal('INPUT_UNAVAILABLE', 'the stream did not restart.')),
          OPEN_TIMEOUT_MS,
        );
      });
      await Promise.race([setAndroidInteractive(serial, true), timeout]);
    } catch (error) {
      await backend.close();
      throw error;
    } finally {
      clearTimeout(timer);
    }
    return backend;
  }

  private channel(): ScrcpyControlChannel {
    const control = androidCapture(this.serial)?.control;
    if (!control || control.closed) {
      throw new DeviceControlRefusal('INPUT_UNAVAILABLE', 'the device stream is restarting.');
    }
    return control;
  }

  async touch(phase: DeviceTouchPhase, pointerId: number, u: number, v: number): Promise<void> {
    if (phase === 'cancel') this.channel().release(pointerId);
    else this.channel().touch(phase, pointerId, u, v);
  }

  async scroll(u: number, v: number, dx: number, dy: number): Promise<void> {
    this.channel().scroll(u, v, dx, dy);
  }

  async key(key: DeviceNamedKey): Promise<void> {
    this.channel().key(KEYCODES[key]);
  }

  async text(text: string): Promise<void> {
    this.channel().text(text);
  }

  async releaseHeld(): Promise<void> {
    androidCapture(this.serial)?.control?.releaseHeld();
  }

  /** Resolves once the control socket is gone; the passive restart finishes on its own. */
  async close(): Promise<void> {
    const control = androidCapture(this.serial)?.control;
    setAndroidInteractive(this.serial, false).catch((error: unknown) => {
      // Input is already impossible; the stream supervisor owns and reports its own recovery.
      console.warn(`[device-control] ${this.serial} passive restart: ${String(error)}`);
    });
    await control?.close();
  }
}
