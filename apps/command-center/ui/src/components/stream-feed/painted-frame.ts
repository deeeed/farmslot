// Which capture and geometry the operator is looking at right now (ADR-081 §4.3).
// Input is bound to the last PAINTED frame, never to the newest received one.
import type { StreamBinaryFrame } from './binary-codec.js';

export interface PaintedFrame {
  captureGeneration: number;
  geometryGeneration: number;
  geometryTrusted: boolean;
  width: number;
  height: number;
}

/** More undrawn frames than this were dropped by the decoder and will never paint. */
const MAX_PENDING = 64;

export class PaintedFrameTracker {
  current: PaintedFrame | null = null;
  paintedAt = 0;
  private readonly pending = new Map<number, Omit<PaintedFrame, 'width' | 'height'>>();

  received(frame: StreamBinaryFrame): void {
    this.pending.delete(frame.timestampUs);
    this.pending.set(frame.timestampUs, {
      captureGeneration: frame.captureGen,
      geometryGeneration: frame.geomGen,
      geometryTrusted: frame.geometryTrusted,
    });
    if (this.pending.size > MAX_PENDING) {
      const [oldest] = this.pending.keys();
      if (oldest !== undefined) this.pending.delete(oldest);
    }
  }

  /** Returns true when the painted picture changed capture, geometry, trust or size. */
  painted(timestampUs: number, width: number, height: number, now: number): boolean {
    const meta = this.pending.get(timestampUs);
    if (meta) {
      for (const key of this.pending.keys()) {
        this.pending.delete(key);
        if (key === timestampUs) break;
      }
    }
    this.paintedAt = now;
    const before = this.current;
    // Unknown provenance is untrusted: nothing may be injected against it.
    const next: PaintedFrame = {
      captureGeneration: meta?.captureGeneration ?? before?.captureGeneration ?? 0,
      geometryGeneration: meta?.geometryGeneration ?? before?.geometryGeneration ?? 0,
      geometryTrusted: meta?.geometryTrusted ?? false,
      width,
      height,
    };
    this.current = next;
    return (
      !before ||
      before.captureGeneration !== next.captureGeneration ||
      before.geometryGeneration !== next.geometryGeneration ||
      before.geometryTrusted !== next.geometryTrusted ||
      before.width !== width ||
      before.height !== height
    );
  }

  /** Returns true when there was a painted frame to forget. */
  reset(): boolean {
    this.pending.clear();
    const had = this.current !== null;
    this.current = null;
    this.paintedAt = 0;
    return had;
  }
}
