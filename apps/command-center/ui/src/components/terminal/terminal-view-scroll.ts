import {
  clampTerminalScrollLines,
  Methods,
  TERMINAL_SCROLL_MAX_LINES,
  type TerminalScrollDirection,
} from '@farmslot/protocol';

import {
  parseWorkerRef,
  type TerminalTargetIdentity,
  terminalTargetParams,
  terminalTargetStateFromIdentity,
} from './terminal-view-model.js';

export interface TerminalWheelBuffer {
  type?: 'normal' | 'alternate' | string;
  baseY: number;
  viewportY: number;
}

export interface TerminalWheelTarget {
  rows: number;
  buffer: { active: TerminalWheelBuffer };
}

export interface WheelLikeEvent {
  deltaY: number;
  deltaMode: number;
  ctrlKey?: boolean;
  metaKey?: boolean;
  preventDefault(): void;
  stopPropagation(): void;
}

export interface TerminalWheelScrollEvent {
  direction: TerminalScrollDirection;
  lines: number;
}

export interface BoundScrollTarget {
  method: typeof Methods.TERMINAL_WORKER_SCROLL | typeof Methods.TERMINAL_SCROLL;
  params: Record<string, unknown>;
}

export interface TerminalWheelScrollController {
  handleWheel(event: WheelLikeEvent): boolean;
  reset(): void;
  dispose(): void;
}

const DEFAULT_LINE_HEIGHT_PX = 16;
const DOM_DELTA_LINE = 1;
const DOM_DELTA_PAGE = 2;
const UNSUPPORTED_SCROLL_CODES = new Set([
  'UNKNOWN_METHOD',
  'UNSUPPORTED_OPERATION',
  'METHOD_NOT_FOUND',
]);
const UNSUPPORTED_SCROLL_MESSAGE_RE =
  /unknown method|method not found|unsupported_operation|does not support native tmux\.scroll/i;

/**
 * Resolves the scroll RPC method & target params strictly from the active terminal subscription,
 * returning `null` if no subscription is active or if the element's current target props have
 * already moved ahead of the active subscription (e.g. during the 50ms target-switch debounce).
 */
export function resolveBoundScrollTarget(options: {
  activeIdentity: TerminalTargetIdentity | null;
  activePostmortem: boolean;
  currentIdentity: TerminalTargetIdentity;
  currentPostmortem: boolean;
}): BoundScrollTarget | null {
  const { activeIdentity, activePostmortem, currentIdentity, currentPostmortem } = options;
  if (!activeIdentity) return null;
  if (
    activeIdentity.slotId !== currentIdentity.slotId ||
    activeIdentity.runId !== currentIdentity.runId ||
    activeIdentity.role !== currentIdentity.role ||
    activeIdentity.contextId !== currentIdentity.contextId ||
    activeIdentity.workerRefJson !== currentIdentity.workerRefJson ||
    activePostmortem !== currentPostmortem
  ) {
    return null;
  }
  const worker = parseWorkerRef(activeIdentity.workerRefJson);
  const state = terminalTargetStateFromIdentity(activeIdentity, {
    postmortem: activePostmortem,
    worker,
  });
  return {
    method: worker ? Methods.TERMINAL_WORKER_SCROLL : Methods.TERMINAL_SCROLL,
    params: terminalTargetParams(state) as Record<string, unknown>,
  };
}

/** True when xterm.js itself can scroll locally in the wheel event's direction. */
export function canTerminalScrollLocally(buffer: TerminalWheelBuffer, deltaY: number): boolean {
  if (buffer.type === 'alternate' || buffer.baseY <= 0) return false;
  if (deltaY < 0) return buffer.viewportY > 0;
  if (deltaY > 0) return buffer.viewportY < buffer.baseY;
  return false;
}

/** Converts a DOM wheel event into signed terminal rows (negative = up, positive = down). */
export function wheelEventToRows(
  event: Pick<WheelLikeEvent, 'deltaY' | 'deltaMode'>,
  options: { lineHeight: number; rows: number; remainderRows: number },
): { rows: number; remainderRows: number } {
  let rawRows: number;
  if (event.deltaMode === DOM_DELTA_LINE) {
    rawRows = event.deltaY + options.remainderRows;
  } else if (event.deltaMode === DOM_DELTA_PAGE) {
    rawRows = event.deltaY * Math.max(1, options.rows) + options.remainderRows;
  } else {
    const safeLineHeight = options.lineHeight > 0 ? options.lineHeight : DEFAULT_LINE_HEIGHT_PX;
    rawRows = event.deltaY / safeLineHeight + options.remainderRows;
  }
  const wholeRows = rawRows > 0 ? Math.floor(rawRows) : Math.ceil(rawRows);
  return { rows: wholeRows, remainderRows: rawRows - wholeRows };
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

/**
 * Intercepts wheel events on pane-directed terminals (`inputDelivery === 'pane'`) when xterm.js
 * cannot scroll locally (alternate screen or `baseY === 0`), preventing xterm from synthesizing
 * Up/Down arrow keys into the foreground app and forwarding coalesced native tmux scroll RPCs.
 *
 * When `isPaneDirectedInput()` is `false` (`inputDelivery === 'pty'`), wheel events pass through
 * untouched.
 */
export function createTerminalWheelScrollController(options: {
  isPaneDirectedInput: () => boolean;
  getTerminal: () => TerminalWheelTarget | undefined;
  getLineHeight?: () => number;
  canSend?: () => boolean;
  send: (event: TerminalWheelScrollEvent) => Promise<void>;
  onError?: (error: unknown) => void;
}): TerminalWheelScrollController {
  let remainderRows = 0;
  let pendingSignedRows = 0;
  let inFlight = false;
  let unsupported = false;
  let disposed = false;
  let generation = 0;

  const drain = async (): Promise<void> => {
    if (inFlight || disposed || unsupported) return;
    inFlight = true;
    const activeGen = generation;
    try {
      while (!disposed && !unsupported && generation === activeGen && pendingSignedRows !== 0) {
        const batch = pendingSignedRows;
        pendingSignedRows = 0;
        const direction: TerminalScrollDirection = batch < 0 ? 'up' : 'down';
        const lines = clampTerminalScrollLines(Math.abs(batch));
        try {
          await options.send({ direction, lines });
        } catch (error) {
          if (generation !== activeGen || disposed) break;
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
      if (!disposed && !unsupported && pendingSignedRows !== 0) {
        void drain();
      }
    }
  };

  return {
    handleWheel(event: WheelLikeEvent): boolean {
      if (disposed || !options.isPaneDirectedInput()) return false;
      if (event.ctrlKey || event.metaKey) {
        // Keep browser pinch/Ctrl+wheel zoom working (no preventDefault), but stop propagation
        // so xterm never translates modified wheel events into Up/Down arrow keys.
        event.stopPropagation();
        return false;
      }
      if (!Number.isFinite(event.deltaY) || event.deltaY === 0) return false;
      const terminal = options.getTerminal();
      if (!terminal) return false;
      if (canTerminalScrollLocally(terminal.buffer.active, event.deltaY)) return false;

      // Always prevent default & stop propagation so xterm never translates alternate-screen
      // wheel gestures into Up/Down arrow keys injected into the pane's foreground app.
      event.preventDefault();
      event.stopPropagation();

      if (unsupported || (options.canSend && !options.canSend())) return true;
      const converted = wheelEventToRows(event, {
        lineHeight: options.getLineHeight?.() ?? DEFAULT_LINE_HEIGHT_PX,
        rows: terminal.rows,
        remainderRows,
      });
      remainderRows = converted.remainderRows;
      if (converted.rows === 0) return true;

      pendingSignedRows = Math.max(
        -TERMINAL_SCROLL_MAX_LINES,
        Math.min(TERMINAL_SCROLL_MAX_LINES, pendingSignedRows + converted.rows),
      );
      if (pendingSignedRows !== 0 && !inFlight) {
        void drain();
      }
      return true;
    },
    reset(): void {
      generation++;
      remainderRows = 0;
      pendingSignedRows = 0;
      unsupported = false;
    },
    dispose(): void {
      generation++;
      disposed = true;
      remainderRows = 0;
      pendingSignedRows = 0;
    },
  };
}
