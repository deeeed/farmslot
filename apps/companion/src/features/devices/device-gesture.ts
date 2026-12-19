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

/**
 * One finger, sent in order with one request in flight. Moves that wait collapse into the latest
 * one. A refusal ends the gesture: what follows is ignored until the next `down`.
 */
export class DeviceGesture {
  private queue: DeviceInputPacket[] = [];
  private sending = false;
  private last: Point | null = null;

  constructor(
    private readonly send: (packet: DeviceInputPacket) => Promise<unknown>,
    private readonly onRefused: (error: unknown) => void,
  ) {}

  down(painted: PaintedFrame, point: Point | null): void {
    // A touch that starts on a letterbox bar is not on the device.
    if (!point) return;
    this.cancel(painted);
    this.last = point;
    this.push(painted, 'down');
  }

  /** Outside the video the finger stays where it left it. */
  move(painted: PaintedFrame, point: Point | null): void {
    if (!this.last || !point) return;
    this.last = point;
    this.push(painted, 'move');
  }

  up(painted: PaintedFrame, point: Point | null): void {
    this.finish(painted, 'up', point);
  }

  cancel(painted: PaintedFrame): void {
    this.finish(painted, 'cancel', null);
  }

  private finish(painted: PaintedFrame, phase: 'up' | 'cancel', point: Point | null): void {
    if (!this.last) return;
    this.last = point ?? this.last;
    this.push(painted, phase);
    this.last = null;
  }

  private push(painted: PaintedFrame, phase: DeviceTouchPhase): void {
    if (!this.last) return;
    const packet = inputPacket(painted, { type: 'touch', phase, pointerId: 0, ...this.last });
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
        this.onRefused(error);
      }
    }
    this.sending = false;
  }
}
