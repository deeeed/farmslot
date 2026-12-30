import type { DeviceInputEvent, DeviceInputParams, DeviceTouchPhase } from '@farmslot/protocol';

import type { PaintedFrame } from './device-player-html';

export type DeviceInputPacket = Pick<
  DeviceInputParams,
  'captureGeneration' | 'geometryGeneration' | 'event'
>;

export interface Point {
  u: number;
  v: number;
}

/** Every packet names the frame the operator was looking at; the gateway refuses a stale one. */
export function inputPacket(painted: PaintedFrame, event: DeviceInputEvent): DeviceInputPacket {
  return {
    captureGeneration: painted.captureGen,
    geometryGeneration: painted.geomGen,
    event,
  };
}

const samePicture = (a: PaintedFrame, b: PaintedFrame) =>
  a.captureGen === b.captureGen &&
  a.geomGen === b.geomGen &&
  a.geometryTrusted === b.geometryTrusted &&
  a.width === b.width &&
  a.height === b.height;

/**
 * One finger on one picture, sent in order with one request in flight. Moves that wait collapse
 * into the latest one. A refusal or a new picture ends the gesture: what follows is ignored until
 * the next `down`.
 */
export class DeviceGesture {
  private queue: DeviceInputPacket[] = [];
  private sending = false;
  private last: Point | null = null;
  /** The picture the finger came down on. Every packet of the gesture names it. */
  private touched: PaintedFrame | null = null;

  constructor(
    private readonly send: (packet: DeviceInputPacket) => Promise<unknown>,
    private readonly onRefused: (error: unknown) => void,
  ) {}

  down(painted: PaintedFrame, point: Point | null): void {
    // A touch that starts on a letterbox bar is not on the device.
    if (!point) return;
    this.cancel();
    this.last = point;
    this.touched = painted;
    this.push('down');
  }

  /** Outside the video the finger stays where it left it. */
  move(painted: PaintedFrame, point: Point | null): void {
    if (!this.follows(painted) || !point) return;
    this.last = point;
    this.push('move');
  }

  up(painted: PaintedFrame, point: Point | null): void {
    if (this.follows(painted)) this.finish('up', point);
  }

  /** The finger lifts from the picture it touched, whatever is on screen by now. */
  cancel(): void {
    this.finish('cancel', null);
  }

  /** React can skip the render between two pictures, so the gesture checks for itself. */
  private follows(painted: PaintedFrame): boolean {
    if (this.touched && !samePicture(this.touched, painted)) this.cancel();
    return this.touched !== null;
  }

  private finish(phase: 'up' | 'cancel', point: Point | null): void {
    if (!this.last) return;
    this.last = point ?? this.last;
    this.push(phase);
    this.last = null;
    this.touched = null;
  }

  private push(phase: DeviceTouchPhase): void {
    if (!this.last || !this.touched) return;
    const packet = inputPacket(this.touched, { type: 'touch', phase, pointerId: 0, ...this.last });
    const waiting = this.queue.at(-1)?.event;
    if (phase === 'move' && waiting?.type === 'touch' && waiting.phase === 'move') this.queue.pop();
    this.queue.push(packet);
    if (!this.sending) void this.drain();
  }

  private async drain(): Promise<void> {
    this.sending = true;
    for (let next = this.queue.shift(); next; next = this.queue.shift()) {
      try {
        await this.send(next);
      } catch (error) {
        this.queue = [];
        this.last = null;
        this.touched = null;
        this.onRefused(error);
      }
    }
    this.sending = false;
  }
}
