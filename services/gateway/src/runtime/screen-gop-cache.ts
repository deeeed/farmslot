// screen-gop-cache.ts — Late-join bootstrap for sources that cannot emit an on-demand IDR
// (ADR-081 §3.3 passive Android, legacy v1 nodes). Holds the latest keyframe plus every delta
// that references it, so a late viewer replays one self-contained, decodable chain instead of
// waiting for the next periodic keyframe. A stale IDR is never paired with unrelated deltas:
// the chain resets on every keyframe and is discarded on any capture/geometry generation change
// or when it outgrows its byte budget.

import type { ScreenFrame } from './screen-subscribers.js';

export const GOP_CACHE_MAX_BYTES = 4 * 1024 * 1024;

export class GopCache {
  private frames: ScreenFrame[] = [];
  private bytes = 0;

  constructor(private readonly maxBytes = GOP_CACHE_MAX_BYTES) {}

  push(frame: ScreenFrame): void {
    if (frame.keyFrame) {
      this.frames = [frame];
      this.bytes = frame.payload.length;
      return;
    }
    const head = this.frames[0];
    if (!head) return;
    const sameChain = head.captureGen === frame.captureGen && head.geomGen === frame.geomGen;
    if (!sameChain || this.bytes + frame.payload.length > this.maxBytes) {
      this.clear();
      return;
    }
    this.frames.push(frame);
    this.bytes += frame.payload.length;
  }

  /** The cached chain, keyframe first, each marked as catch-up for the browser decoder. */
  replay(): ScreenFrame[] {
    return this.frames.map((frame) => ({ ...frame, catchUp: true }));
  }

  clear(): void {
    this.frames = [];
    this.bytes = 0;
  }
}
