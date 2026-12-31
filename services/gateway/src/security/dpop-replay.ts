// What makes a proof fresh and single-use (ADR-087). All in memory: one gateway runs per home, and
// a restart changes the nonce key, which refuses every earlier proof.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const DPOP_NONCE_LIFETIME_MS = 120_000;
/** Longer than any nonce, so a proof is forgotten only after its nonce was refused. */
export const DPOP_REPLAY_LIFETIME_MS = 130_000;
export const MAX_DPOP_REPLAY_ENTRIES = 10_000;
export const MAX_DPOP_REPLAY_ENTRIES_PER_KEY = 600;

const TIME_BYTES = 8;
const NONCE = /^[A-Za-z0-9_-]{54}$/u;

/** Milliseconds that never go back when the wall clock is set. */
export type MonotonicClock = () => number;

export const monotonicNow: MonotonicClock = () => performance.now();

/** An issue time and its HMAC. Nothing is stored per nonce. */
export class DpopNonces {
  private readonly key = randomBytes(32);

  constructor(private readonly now: MonotonicClock = monotonicNow) {}

  issue(): string {
    const time = Buffer.alloc(TIME_BYTES);
    time.writeDoubleBE(this.now());
    return Buffer.concat([time, this.mac(time)]).toString('base64url');
  }

  accepts(nonce: string): boolean {
    if (!NONCE.test(nonce)) return false;
    const bytes = Buffer.from(nonce, 'base64url');
    const time = bytes.subarray(0, TIME_BYTES);
    if (!timingSafeEqual(bytes.subarray(TIME_BYTES), this.mac(time))) return false;
    const age = this.now() - time.readDoubleBE();
    return age >= 0 && age < DPOP_NONCE_LIFETIME_MS;
  }

  private mac(time: Buffer): Buffer {
    return createHmac('sha256', this.key).update(time).digest();
  }
}

export type DpopSpend = 'accepted' | 'replayed' | 'full';

/**
 * Proofs already used. Every entry lives equally long, so the map's insertion order is its expiry
 * order. A live entry is never evicted to make room: that would let its proof in again.
 */
export class DpopReplayCache {
  private readonly entries = new Map<string, { jkt: string; expiresAt: number }>();
  private readonly perKey = new Map<string, number>();

  constructor(private readonly now: MonotonicClock = monotonicNow) {}

  get size(): number {
    return this.entries.size;
  }

  spend(jkt: string, jti: string): DpopSpend {
    this.expire();
    const id = `${jkt}.${jti}`;
    if (this.entries.has(id)) return 'replayed';
    const held = this.perKey.get(jkt) ?? 0;
    if (this.entries.size >= MAX_DPOP_REPLAY_ENTRIES || held >= MAX_DPOP_REPLAY_ENTRIES_PER_KEY)
      return 'full';
    this.entries.set(id, { jkt, expiresAt: this.now() + DPOP_REPLAY_LIFETIME_MS });
    this.perKey.set(jkt, held + 1);
    return 'accepted';
  }

  private expire(): void {
    const now = this.now();
    for (const [id, { jkt, expiresAt }] of this.entries) {
      if (expiresAt > now) return;
      this.entries.delete(id);
      const left = (this.perKey.get(jkt) ?? 1) - 1;
      if (left > 0) this.perKey.set(jkt, left);
      else this.perKey.delete(jkt);
    }
  }
}
