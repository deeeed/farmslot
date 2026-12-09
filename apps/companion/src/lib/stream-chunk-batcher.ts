/**
 * Frame-paced string chunk coalescer for streaming terminal and script output.
 * Accumulates rapid WebSocket chunks into a single callback per `windowMs`
 * without dropping order, and flushes synchronously before barriers (reset/inspect/complete).
 */
export class TextChunkBatcher {
  private buffer = '';
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastFlushAt = 0;

  constructor(
    private readonly onFlush: (text: string) => void,
    private readonly windowMs: number,
    private readonly leadingEdge = false,
  ) {}

  push(chunk: string): void {
    if (!chunk) return;
    if (
      this.leadingEdge &&
      this.timer === null &&
      !this.buffer &&
      Date.now() - this.lastFlushAt >= this.windowMs
    ) {
      this.lastFlushAt = Date.now();
      this.onFlush(chunk);
      return;
    }
    this.buffer += chunk;
    if (this.timer === null) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.flush();
      }, this.windowMs);
    }
  }

  flush(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.buffer) return;
    const text = this.buffer;
    this.buffer = '';
    this.lastFlushAt = Date.now();
    this.onFlush(text);
  }

  clear(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.buffer = '';
  }
}
