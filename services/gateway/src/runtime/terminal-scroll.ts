import {
  type ExecResult,
  type TerminalScrollDirection,
  type TerminalScrollResult,
  validateTerminalScrollParams,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { shellQuote, tmuxShellScript } from '../core/tmux.js';

const UNKNOWN_NODE_METHOD_RE = /unknown (?:method|command)/i;
const scrollChains = new Map<string, Promise<unknown>>();

/** Validates terminal scroll params and throws `INVALID_PARAMS` on malformed inputs. */
export function parseTerminalScrollRequest(params: { direction?: unknown; lines?: unknown }): {
  direction: TerminalScrollDirection;
  lines: number;
} {
  try {
    return validateTerminalScrollParams(params.direction, params.lines);
  } catch (error) {
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      error instanceof Error ? error.message : String(error),
    );
  }
}

/** Older nodes that predate `tmux.scroll` reject it with `Unknown method: tmux.scroll`. */
export function isUnknownNodeMethodError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return UNKNOWN_NODE_METHOD_RE.test(message);
}

/** Serializes scroll operations per target key so `#{pane_in_mode}` probes never race. */
export async function runScrollInOrder<T>(key: string, action: () => Promise<T>): Promise<T> {
  const previous = scrollChains.get(key) ?? Promise.resolve();
  const current = previous.then(action);
  const settled = current.catch(() => undefined);
  scrollChains.set(key, settled);
  try {
    return await current;
  } finally {
    if (scrollChains.get(key) === settled) scrollChains.delete(key);
  }
}

/**
 * Safe shell script for local/SSH tmux scroll fallback.
 *
 * Uses the exact same safety invariant as `services/node`'s `tmux.scroll`:
 * - Checks `#{pane_in_mode}` first.
 * - `up`: enters `copy-mode -e` when not in mode, then runs `send-keys -X -N <lines> scroll-up`.
 * - `down`: returns immediately (no-op) when not in mode; otherwise runs
 *   `send-keys -X -N <lines> scroll-down` (auto-exiting copy-mode at the bottom).
 */
export function tmuxScrollShellCommand(
  target: string,
  direction: TerminalScrollDirection,
  lines: number,
): string {
  const quotedTarget = shellQuote(target);
  if (direction === 'down') {
    return tmuxShellScript([
      `mode="$("$TMUX_BIN" display-message -p -t ${quotedTarget} '#{pane_in_mode}')" || exit $?`,
      'if [ "$mode" != "1" ]; then printf "noop\\n"; exit 0; fi',
      `err="$("$TMUX_BIN" send-keys -t ${quotedTarget} -X -N ${lines} scroll-down 2>&1)" || {`,
      '  case "$err" in *[Nn]"ot in a mode"*) printf "noop\\n"; exit 0 ;; esac',
      '  printf "%s\\n" "$err" >&2',
      '  exit 1',
      '}',
      'printf "scrolled\\n"',
    ]);
  }
  return tmuxShellScript([
    `mode="$("$TMUX_BIN" display-message -p -t ${quotedTarget} '#{pane_in_mode}')" || exit $?`,
    `if [ "$mode" != "1" ]; then "$TMUX_BIN" copy-mode -e -t ${quotedTarget} || exit $?; fi`,
    `"$TMUX_BIN" send-keys -t ${quotedTarget} -X -N ${lines} scroll-up || exit $?`,
    'printf "scrolled\\n"',
  ]);
}

export function parseTmuxScrollShellResult(
  result: ExecResult,
  target: string,
): TerminalScrollResult {
  if (result.exitCode !== 0) {
    throw new Error(
      `tmux scroll on ${target} failed: ${result.stderr?.trim() || result.stdout?.trim() || `exit ${result.exitCode}`}`,
    );
  }
  return { scrolled: result.stdout.trim() === 'scrolled' };
}
