// Asks the node once per untrusted picture why it refuses input there.
import type { DeviceControlSession } from '@farmslot/protocol';

import type { PaintedFrame } from '../stream-feed/painted-frame.js';

/**
 * The epoch is part of it: an install refuses input for its own reason while it runs, and then
 * hands the same session and picture on under a new epoch.
 */
export function untrustedPictureKey(
  session: Pick<DeviceControlSession, 'controlId'> & { target: { handoffEpoch: number } },
  frame: Pick<PaintedFrame, 'captureGeneration' | 'geometryGeneration'>,
): string {
  const { captureGeneration, geometryGeneration } = frame;
  return [
    session.controlId,
    session.target.handoffEpoch,
    captureGeneration,
    geometryGeneration,
  ].join(':');
}

/**
 * `picture` names the control session and the geometry asked about. An answer about any other picture is dropped: it must not touch a gesture on
 * the picture that replaced it, nor the session of another device.
 */
export class UntrustedReasonProbe {
  private picture: string | null = null;

  constructor(private readonly onRefused: (error: unknown) => void) {}

  /** The picture is trusted, or nobody here controls it. */
  clear(): void {
    this.picture = null;
  }

  ask(picture: string, send: () => Promise<unknown>): void {
    if (picture === this.picture) return;
    this.picture = picture;
    send().catch((error: unknown) => {
      if (this.picture === picture) this.onRefused(error);
    });
  }
}
