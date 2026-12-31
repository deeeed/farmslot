import { NODE_LINK_LIMITS } from '@farmslot/protocol';

const { streamBytes, streamWindowMinBytes } = NODE_LINK_LIMITS;
/** A round trip above twice the shortest one by this much means the bytes wait in a queue. */
const QUEUED_ROUND_TRIP_MS = 10;
/** Output may wait on the link this long at most: keys and heartbeats share the socket. */
const MAX_QUEUE_MS = 60;
/** The shortest round trip is measured again after this long: the route may have changed. */
const MIN_ROUND_TRIP_MAX_AGE_MS = 10_000;

interface SentFrame {
  offset: number;
  bytes: number;
  sentAt: number;
  /** Bytes acknowledged when the frame left. */
  delivered: number;
}

/**
 * How many unacknowledged bytes one stream may have on the link: twice the measured
 * bandwidth-delay product, but at most 60 ms of queue, within the negotiated bounds. A link that
 * keeps a sender waiting gets a larger window each round trip; one that only queues the bytes gets
 * a smaller one.
 */
export class NodeLinkStreamWindow {
  private readonly frames: SentFrame[] = [];
  private outstanding = 0;
  private delivered = 0;
  private blocked = false;
  private minRoundTrip = Infinity;
  private minRoundTripAt = 0;
  private adjustedAt = 0;
  private window: number;

  constructor(
    private readonly maxBytes: number = streamBytes,
    private readonly clock: () => number = () => performance.now(),
  ) {
    this.window = Math.min(streamBytes, maxBytes);
  }

  get bytes(): number {
    return this.window;
  }

  /** Whether a frame of this size may leave now. One frame may always be on the link. */
  admits(bytes: number): boolean {
    const admitted = this.outstanding === 0 || this.outstanding + bytes <= this.window;
    if (!admitted) this.blocked = true;
    return admitted;
  }

  sent(offset: number, bytes: number): void {
    this.outstanding += bytes;
    this.frames.push({ offset, bytes, sentAt: this.clock(), delivered: this.delivered });
  }

  /** Acknowledgments are cumulative. */
  acknowledged(offset: number): void {
    let last: SentFrame | undefined;
    while (this.frames[0] && this.frames[0].offset <= offset) {
      last = this.frames.shift()!;
      this.outstanding -= last.bytes;
      this.delivered += last.bytes;
    }
    if (last) this.adapt(last);
  }

  /** The receiver starts over from a snapshot: earlier frames no longer count. */
  reset(): void {
    this.frames.length = 0;
    this.outstanding = 0;
  }

  private adapt(frame: SentFrame): void {
    const now = this.clock();
    const roundTrip = Math.max(now - frame.sentAt, 0.1);
    if (roundTrip <= this.minRoundTrip || now - this.minRoundTripAt > MIN_ROUND_TRIP_MAX_AGE_MS) {
      this.minRoundTrip = roundTrip;
      this.minRoundTripAt = now;
    }
    if (now - this.adjustedAt < this.minRoundTrip) return;
    const rate = (this.delivered - frame.delivered) / roundTrip;
    const target = rate * (this.minRoundTrip + Math.min(this.minRoundTrip, MAX_QUEUE_MS));
    const queued =
      roundTrip - this.minRoundTrip >
      Math.min(this.minRoundTrip + QUEUED_ROUND_TRIP_MS, MAX_QUEUE_MS);
    if (this.blocked && !queued && target > this.window)
      this.window = Math.min(this.maxBytes, 2 * this.window, target);
    else if (queued && target < this.window)
      this.window = Math.max(streamWindowMinBytes, this.window / 2, target);
    else return;
    this.blocked = false;
    this.adjustedAt = now;
  }
}
