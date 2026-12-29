/** Long enough for a phone to change networks or come back from another app. */
const HOLD_MS = 5 * 60_000;
/** Each held source keeps one bounded journal; the oldest goes first past this many. */
const MAX_HELD = 16;

/**
 * Conversation sources whose last viewer left or lost its connection. The gateway's journal goes with
 * its source, so without a hold a phone that is the only viewer could never resume from its cursor.
 */
export class SourceHolds<S> {
  private readonly held = new Map<S, ReturnType<typeof setTimeout>>();

  constructor(private readonly release: (source: S) => void) {}

  has(source: S): boolean {
    return this.held.has(source);
  }

  hold(source: S): void {
    this.drop(source);
    const timer = setTimeout(() => this.expire(source), HOLD_MS);
    timer.unref();
    this.held.set(source, timer);
    const [oldest] = this.held.keys();
    if (this.held.size > MAX_HELD && oldest) this.expire(oldest);
  }

  drop(source: S | undefined): void {
    if (!source) return;
    clearTimeout(this.held.get(source));
    this.held.delete(source);
  }

  private expire(source: S): void {
    this.drop(source);
    this.release(source);
  }
}
