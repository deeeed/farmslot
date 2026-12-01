import {
  clampTerminalScrollLines,
  Methods,
  type SlotAgentTargetParams,
  TERMINAL_SCROLL_MAX_LINES,
  type TerminalScrollDirection,
  type TmuxWorkerRef,
} from '@farmslot/protocol';

export interface TerminalRemoteScrollEvent {
  direction: TerminalScrollDirection;
  lines: number;
}

export interface TerminalScrollTarget {
  worker?: TmuxWorkerRef | null;
  slotTarget?: SlotAgentTargetParams | null;
}

export interface TerminalScrollClient {
  request<T = unknown>(
    method: typeof Methods.TERMINAL_WORKER_SCROLL | typeof Methods.TERMINAL_SCROLL,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T>;
}

export interface TerminalRemoteScrollQueue {
  enqueue(event: TerminalRemoteScrollEvent): void;
  dispose(): void;
}

export const TOUCH_SCROLL_LINE_MULTIPLIER = 1.35;
export const WEBVIEW_REMOTE_SCROLL_MAX_LINES = 25;

const UNSUPPORTED_SCROLL_CODES = new Set([
  'UNKNOWN_METHOD',
  'UNSUPPORTED_OPERATION',
  'METHOD_NOT_FOUND',
]);
const UNSUPPORTED_SCROLL_MESSAGE_RE =
  /unknown method|method not found|unsupported_operation|does not support native tmux\.scroll/i;

/**
 * Converts a touch/wheel pixel delta (`deltaY = touchStartY - nextY`) into a whole-row scroll
 * event and updated sub-row remainder.
 *
 * Sign convention (natural iOS/Android scrolling):
 * - Dragging finger DOWN (`nextY > prevY`) => `deltaY < 0` => `direction: 'up'` (older history).
 * - Dragging finger UP (`nextY < prevY`) => `deltaY > 0` => `direction: 'down'` (newer output).
 */
export function touchDeltaToRemoteScroll(
  deltaY: number,
  lineHeight: number,
  remainderRows = 0,
  multiplier = TOUCH_SCROLL_LINE_MULTIPLIER,
): { event: TerminalRemoteScrollEvent | null; remainderRows: number } {
  const safeLineHeight = lineHeight > 0 ? lineHeight : 14;
  const rawRows = (deltaY / safeLineHeight) * multiplier + remainderRows;
  const wholeRows = rawRows > 0 ? Math.floor(rawRows) : Math.ceil(rawRows);
  const nextRemainder = rawRows - wholeRows;
  if (wholeRows === 0) return { event: null, remainderRows: nextRemainder };
  return {
    event: {
      direction: wholeRows < 0 ? 'up' : 'down',
      lines: Math.min(WEBVIEW_REMOTE_SCROLL_MAX_LINES, Math.abs(wholeRows)),
    },
    remainderRows: nextRemainder,
  };
}

/** True when an older gateway or node does not support native tmux scroll RPCs. */
export function isUnsupportedTerminalScrollError(error: unknown): boolean {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && UNSUPPORTED_SCROLL_CODES.has(code)) return true;
  }
  const message = error instanceof Error ? error.message : String(error ?? '');
  return UNSUPPORTED_SCROLL_MESSAGE_RE.test(message);
}

/** Sends a native tmux scroll RPC for either a worker-ref or slot/workspace terminal. */
export async function sendTerminalScrollRequest(
  client: TerminalScrollClient,
  target: TerminalScrollTarget,
  event: TerminalRemoteScrollEvent,
): Promise<void> {
  const lines = clampTerminalScrollLines(event.lines);
  if (target.worker) {
    await client.request(
      Methods.TERMINAL_WORKER_SCROLL,
      { worker: target.worker, direction: event.direction, lines },
      5_000,
    );
    return;
  }
  if (target.slotTarget) {
    await client.request(
      Methods.TERMINAL_SCROLL,
      { ...target.slotTarget, direction: event.direction, lines },
      5_000,
    );
  }
}

/**
 * Coalesces remote scroll events to at most one in-flight RPC per terminal.
 *
 * Deltas arriving while a scroll RPC is in flight accumulate as a bounded signed line offset
 * (negative = up, positive = down) so fast flings feel crisp and never pile up stale RPCs.
 * Against older gateways/nodes returning `UNKNOWN_METHOD` / `UNSUPPORTED_OPERATION`, the queue
 * silently disables itself for the remainder of the session.
 */
export function createTerminalRemoteScrollQueue(
  send: (event: TerminalRemoteScrollEvent) => Promise<void>,
  options: { onError?: (error: unknown) => void } = {},
): TerminalRemoteScrollQueue {
  let inFlight = false;
  let pendingSignedRows = 0;
  let disposed = false;
  let unsupported = false;

  const drain = async (): Promise<void> => {
    if (inFlight || disposed || unsupported) return;
    inFlight = true;
    try {
      while (!disposed && !unsupported && pendingSignedRows !== 0) {
        const batch = pendingSignedRows;
        pendingSignedRows = 0;
        const direction: TerminalScrollDirection = batch < 0 ? 'up' : 'down';
        const lines = clampTerminalScrollLines(Math.abs(batch));
        try {
          await send({ direction, lines });
        } catch (error) {
          if (disposed) break;
          if (isUnsupportedTerminalScrollError(error)) {
            unsupported = true;
            pendingSignedRows = 0;
            break;
          }
          options.onError?.(error);
        }
      }
    } finally {
      inFlight = false;
    }
  };

  return {
    enqueue(event: TerminalRemoteScrollEvent) {
      if (disposed || unsupported) return;
      if (!Number.isFinite(event.lines) || event.lines < 1) return;
      const magnitude = Math.max(1, Math.round(event.lines));
      const signedDelta = event.direction === 'up' ? -magnitude : magnitude;
      pendingSignedRows = Math.max(
        -TERMINAL_SCROLL_MAX_LINES,
        Math.min(TERMINAL_SCROLL_MAX_LINES, pendingSignedRows + signedDelta),
      );
      if (pendingSignedRows !== 0 && !inFlight) {
        void drain();
      }
    },
    dispose() {
      disposed = true;
      pendingSignedRows = 0;
    },
  };
}
