export const DEFAULT_MAX_COALESCED_INPUT_BYTES = 1024;
const BRACKETED_PASTE_START = '\x1b[200~';
const BRACKETED_PASTE_END = '\x1b[201~';

const utf8Encoder = new TextEncoder();

function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

function hasBracketedPasteMarker(text: string): boolean {
  return text.includes(BRACKETED_PASTE_START) || text.includes(BRACKETED_PASTE_END);
}

export interface TerminalInputCoalescerOptions {
  /** Guard evaluated immediately before each RPC dispatch; returning false disposes pending input. */
  canSend: () => boolean;
  /** Sends one terminal input batch and resolves when the RPC settles. */
  send: (batch: string) => Promise<unknown>;
  /** Surfaces RPC errors for non-disposed sends. */
  onError: (error: unknown) => void;
  /** Max UTF-8 bytes per coalesced batch (keeps interactive bursts on the direct node-link path). */
  maxCoalescedBytes?: number;
}

export interface TerminalInputCoalescer {
  enqueue(data: string): void;
  dispose(): void;
  readonly isInFlight: boolean;
  readonly pendingCount: number;
}

/**
 * Zero-delay in-flight terminal input coalescer:
 * - Idle keystrokes dispatch synchronously on the same tick (0ms delay).
 * - Characters arriving while an RPC is already in flight coalesce into one pending buffer
 *   bounded by `maxCoalescedBytes` (preserving oversized pastes intact as standalone chunks)
 *   and flush immediately when the in-flight RPC settles.
 * - `dispose()` drops unsent buffered input so keystrokes never spill across target, worker,
 *   subscription, or disconnect boundaries.
 */
export function createTerminalInputCoalescer(
  options: TerminalInputCoalescerOptions,
): TerminalInputCoalescer {
  const maxBytes = options.maxCoalescedBytes ?? DEFAULT_MAX_COALESCED_INPUT_BYTES;
  const pending: string[] = [];
  let inFlight = false;
  let disposed = false;

  const dispose = (): void => {
    disposed = true;
    pending.length = 0;
  };

  const dispatchNext = (batch: string): void => {
    if (disposed || !batch) return;
    if (!options.canSend()) {
      dispose();
      return;
    }
    inFlight = true;
    options
      .send(batch)
      .catch((error: unknown) => {
        if (!disposed) options.onError(error);
      })
      .finally(() => {
        inFlight = false;
        if (disposed) return;
        const next = pending.shift();
        if (next !== undefined) dispatchNext(next);
      });
  };

  return {
    enqueue(data: string): void {
      if (disposed || !data) return;
      if (!inFlight) {
        dispatchNext(data);
        return;
      }
      const lastIdx = pending.length - 1;
      const last = lastIdx >= 0 ? pending[lastIdx]! : undefined;
      if (
        last !== undefined &&
        !hasBracketedPasteMarker(last) &&
        !hasBracketedPasteMarker(data) &&
        utf8ByteLength(last) + utf8ByteLength(data) <= maxBytes
      ) {
        pending[lastIdx] = last + data;
      } else {
        pending.push(data);
      }
    },
    dispose,
    get isInFlight(): boolean {
      return inFlight;
    },
    get pendingCount(): number {
      return pending.length;
    },
  };
}
