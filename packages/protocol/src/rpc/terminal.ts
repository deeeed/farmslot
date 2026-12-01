import type { AgentRole } from '../contracts/index.js';

import type { TmuxWorkerRef } from './tmux.js';

export interface SlotAgentTargetParams {
  /** Empty with runId selects that run’s allocated review-worktree shell. */
  slotId: string;
  runId?: string;
  role?: AgentRole;
  contextId?: string;
  target?: string;
  // Skip active-run / agent-context resolution and route to the bare tmux session.
  // Lives on the base type so subscribe + input + resize + reinit + snapshot + send +
  // tmux all share one routing flag — postmortem callers must keep input/resize aligned
  // with whichever target subscribe attached to, otherwise keystrokes miss the bare PTY.
  bareSession?: boolean;
}

export interface TerminalSubscribeParams extends SlotAgentTargetParams {
  interactive?: boolean;
  cols?: number;
  rows?: number;
}

export interface TerminalSendParams extends SlotAgentTargetParams {
  /** Retry-stable identity for an authenticated PR-completion instruction. */
  operatorMessageId?: string;
  text: string;
  enter?: boolean;
}

export interface TerminalSnapshotParams extends SlotAgentTargetParams {
  lines?: number;
}

/**
 * Numbers one input batch within a client's stream for a pane. A gateway that advertises
 * `terminalInputSequence` writes each number once, so a batch resent after a lost reply is
 * acknowledged without being typed again.
 */
export interface TerminalInputSequence {
  /** Random per client input queue; a new queue starts a new stream. 1-64 of `A-Za-z0-9_-`. */
  stream: string;
  /** Increases by one per batch in the stream. */
  n: number;
}

export interface TerminalInputParams extends SlotAgentTargetParams {
  data: string; // raw keystroke data from xterm.js onData
  seq?: TerminalInputSequence;
}

export type TerminalScrollDirection = 'up' | 'down';

export const TERMINAL_SCROLL_MIN_LINES = 1;
export const TERMINAL_SCROLL_MAX_LINES = 50;

export interface TerminalScrollParams extends Omit<SlotAgentTargetParams, 'slotId'> {
  /** Empty or omitted with runId selects that run’s allocated review-worktree shell. */
  slotId?: string;
  direction: TerminalScrollDirection;
  lines: number;
}

export interface TerminalWorkerScrollParams {
  worker: TmuxWorkerRef;
  direction: TerminalScrollDirection;
  lines: number;
}

export interface TerminalScrollResult {
  scrolled: boolean;
}

/** Clamps a positive scroll line count into the protocol-bounded range (`1..50`). */
export function clampTerminalScrollLines(lines: number): number {
  if (!Number.isFinite(lines)) return TERMINAL_SCROLL_MIN_LINES;
  return Math.min(
    TERMINAL_SCROLL_MAX_LINES,
    Math.max(TERMINAL_SCROLL_MIN_LINES, Math.round(lines)),
  );
}

/** Validates native tmux scroll direction (`'up' | 'down'`) and bounded integer `lines` (`1..50`). */
export function validateTerminalScrollParams(
  direction: unknown,
  lines: unknown,
): { direction: TerminalScrollDirection; lines: number } {
  if (direction !== 'up' && direction !== 'down') {
    throw new Error("direction must be 'up' or 'down'");
  }
  if (
    typeof lines !== 'number' ||
    !Number.isSafeInteger(lines) ||
    lines < TERMINAL_SCROLL_MIN_LINES ||
    lines > TERMINAL_SCROLL_MAX_LINES
  ) {
    throw new Error(
      `lines must be an integer between ${TERMINAL_SCROLL_MIN_LINES} and ${TERMINAL_SCROLL_MAX_LINES}`,
    );
  }
  return { direction, lines };
}

export interface TerminalResizeParams extends SlotAgentTargetParams {
  cols: number;
  rows: number;
}

export interface TerminalReinitParams extends SlotAgentTargetParams {}
export interface TerminalSnapshotResult {
  slotId: string;
  role?: AgentRole;
  contextId?: string;
  lines: string[];
  timestamp: number;
}

export interface TerminalWorkerSubscribeParams {
  worker: TmuxWorkerRef;
  lines?: number;
  cols?: number;
  rows?: number;
}

/**
 * How raw terminal input reaches the remote tmux session:
 * - `'pty'`: written to the attached tmux client PTY (`writePty`), which consumes client protocol replies.
 * - `'pane'`: injected directly into the target tmux pane (`tmux.send`), so client protocol replies must not be sent.
 */
export type TerminalInputDelivery = 'pty' | 'pane';

/** Current gateways identify the adopted worker subscription on this connection. */
export type TerminalWorkerSubscribeResult =
  | { subscribed: true; workerSubscriptionSeq?: number; inputDelivery?: TerminalInputDelivery }
  | { subscribed: false };

export interface TerminalWorkerUnsubscribeParams {
  worker: TmuxWorkerRef;
}

export interface TerminalWorkerInputParams {
  worker: TmuxWorkerRef;
  data: string;
  seq?: TerminalInputSequence;
}

export interface TerminalWorkerResizeParams {
  worker: TmuxWorkerRef;
  cols: number;
  rows: number;
}

export interface TerminalWorkerSnapshotParams {
  worker: TmuxWorkerRef;
  lines?: number;
}

export interface TerminalWorkerSnapshotResult {
  worker: TmuxWorkerRef;
  lines: string[];
  timestamp: number;
}
