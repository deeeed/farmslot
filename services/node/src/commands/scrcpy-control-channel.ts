// The control socket of one interactive scrcpy session (ADR-081 §4.2). It remembers which
// pointers are down, so whatever ends the session (stop, tier change, stall restart) lifts
// them before the socket closes and the device never keeps a finger pressed.

import { connect, type Socket } from 'node:net';

import { fractionToIndex } from '@farmslot/protocol';

import {
  type AndroidTouchAction,
  encodeKeyPress,
  encodeResetVideo,
  encodeScroll,
  encodeText,
  encodeTouch,
  type ScrcpyPosition,
} from './scrcpy-control-message.js';

const CONNECT_TIMEOUT_MS = 2_000;
const CLOSE_FLUSH_MS = 250;
/** Wheel pixels that make one notch, as browsers report a mouse wheel. */
const PIXELS_PER_NOTCH = 100;
const MAX_NOTCHES_PER_EVENT = 5;

export interface VideoSize {
  width: number;
  height: number;
}

export class ScrcpyControlChannel {
  private readonly held = new Map<number, { u: number; v: number }>();
  private closing: Promise<void> | null = null;

  private constructor(
    private readonly socket: Socket,
    private readonly videoSize: () => VideoSize,
  ) {}

  /** The server accepts this socket right after the video one, before it sends the preamble. */
  static connect(
    port: number,
    videoSize: () => VideoSize,
    onEnded: (error: Error) => void,
  ): Promise<ScrcpyControlChannel> {
    return new Promise((resolve, reject) => {
      const socket = connect({ host: '127.0.0.1', port, noDelay: true });
      socket.setTimeout(CONNECT_TIMEOUT_MS, () => {
        socket.destroy(new Error('scrcpy control socket connect timed out'));
      });
      socket.once('connect', () => {
        socket.setTimeout(0);
        resolve(new ScrcpyControlChannel(socket, videoSize));
      });
      let failure: Error | undefined;
      socket.once('error', (error) => {
        failure = error;
      });
      socket.once('close', () => {
        const error = failure ?? new Error('scrcpy control socket closed');
        reject(error);
        onEnded(error);
      });
      // Device messages are clipboard/UHID only, which this session never asks for.
      socket.resume();
    });
  }

  private write(message: Buffer): void {
    if (this.closed) throw new Error('scrcpy control socket is closed');
    this.socket.write(message);
  }

  private position(u: number, v: number): ScrcpyPosition {
    const { width, height } = this.videoSize();
    return {
      x: fractionToIndex(u, width),
      y: fractionToIndex(v, height),
      videoWidth: width,
      videoHeight: height,
    };
  }

  /** A move or up for a pointer that is not down is a gesture that was already released. */
  touch(action: AndroidTouchAction, pointerId: number, u: number, v: number): void {
    if (action !== 'down' && !this.held.has(pointerId)) return;
    this.write(encodeTouch(action, pointerId, this.position(u, v)));
    if (action === 'up') this.held.delete(pointerId);
    else this.held.set(pointerId, { u, v });
  }

  /** `dx`/`dy` are DOM wheel pixels: positive `dy` reads further down. */
  scroll(u: number, v: number, dx: number, dy: number): void {
    const notches = Math.max(Math.abs(dx), Math.abs(dy)) / PIXELS_PER_NOTCH;
    const steps = Math.min(MAX_NOTCHES_PER_EVENT, Math.ceil(notches));
    for (let step = 0; step < steps; step++) {
      const part = steps * PIXELS_PER_NOTCH;
      this.write(encodeScroll(this.position(u, v), dx / part, -dy / part));
    }
  }

  key(keycode: number): void {
    this.write(encodeKeyPress(keycode));
  }

  text(text: string): void {
    for (const message of encodeText(text)) this.write(message);
  }

  resetVideo(): void {
    this.write(encodeResetVideo());
  }

  get closed(): boolean {
    return !this.socket.writable;
  }

  releaseHeld(): void {
    // Without a socket there is no server left that could hold the finger for us.
    if (this.closed) this.held.clear();
    for (const pointerId of Array.from(this.held.keys())) this.release(pointerId);
  }

  /** Lifts one pointer where it was last seen. */
  release(pointerId: number): void {
    const at = this.held.get(pointerId);
    if (at) this.touch('up', pointerId, at.u, at.v);
  }

  /** Lifts held pointers, then closes once the bytes left this process. Idempotent. */
  close(): Promise<void> {
    return (this.closing ??= this.releaseAndClose());
  }

  private async releaseAndClose(): Promise<void> {
    if (!this.closed) {
      this.releaseHeld();
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, CLOSE_FLUSH_MS);
        this.socket.end(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    this.socket.destroy();
  }
}
