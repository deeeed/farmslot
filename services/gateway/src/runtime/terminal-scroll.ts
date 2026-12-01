import {
  type ExecResult,
  type TerminalScrollDirection,
  type TerminalScrollResult,
  validateTerminalScrollParams,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { shellQuote, tmuxShellScript } from '../core/tmux.js';

export type TerminalScrollOutcome = TerminalScrollResult & { paneId?: string };

const UNKNOWN_NODE_METHOD_RE = /unknown (?:method|command)/i;
const PANE_ID_RE = /^%\d+$/u;
const scrollChains = new Map<string, Promise<unknown>>();
const scrolledPanesByScope = new Map<string, Set<string>>();

/**
 * Tracks panes scrolled into copy-mode per scope (e.g. `slot:<slotId>`, `workspace:<runId>`,
 * `worker:<key>`) keyed by stable `%N` pane ID (or target fallback) so non-scrolled terminals
 * pay zero probe overhead on direct PTY input while scrolled panes match across target aliases.
 */
export function markTerminalScrolled(scope: string, paneId: string): void {
  let panes = scrolledPanesByScope.get(scope);
  if (!panes) {
    panes = new Set<string>();
    scrolledPanesByScope.set(scope, panes);
  }
  panes.add(paneId);
}

export function clearTerminalScrolled(scope: string, paneId: string): void {
  const panes = scrolledPanesByScope.get(scope);
  if (!panes) return;
  panes.delete(paneId);
  if (panes.size === 0) scrolledPanesByScope.delete(scope);
}

export function clearTerminalScrolledScope(scope: string): void {
  scrolledPanesByScope.delete(scope);
}

export function hasScrolledPanes(scope: string): boolean {
  const panes = scrolledPanesByScope.get(scope);
  return panes !== undefined && panes.size > 0;
}

export function consumeTerminalScrolled(scope: string, paneId: string): boolean {
  const panes = scrolledPanesByScope.get(scope);
  if (!panes) return false;
  const removed = panes.delete(paneId);
  if (panes.size === 0) scrolledPanesByScope.delete(scope);
  return removed;
}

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
 * - Resolves and pins `#{pane_id}` once before probing or mutating pane mode.
 * - Checks `#{pane_in_mode}` on that pinned `pane_id`.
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
  const resolvePane = [
    `pane_id="$("$TMUX_BIN" display-message -p -t ${quotedTarget} '#{pane_id}')" || exit $?`,
    'case "$pane_id" in %[0-9]*) ;; *) echo "tmux target did not resolve to a stable pane ID" >&2; exit 1 ;; esac',
    'mode="$("$TMUX_BIN" display-message -p -t "$pane_id" \'#{pane_in_mode}\')" || exit $?',
  ];
  if (direction === 'down') {
    return tmuxShellScript([
      ...resolvePane,
      'if [ "$mode" != "1" ]; then printf "noop\\t%s\\n" "$pane_id"; exit 0; fi',
      `err="$("$TMUX_BIN" send-keys -t "$pane_id" -X -N ${lines} scroll-down 2>&1)" || {`,
      '  case "$err" in *[Nn]"ot in a mode"*) printf "noop\\t%s\\n" "$pane_id"; exit 0 ;; esac',
      '  printf "%s\\n" "$err" >&2',
      '  exit 1',
      '}',
      'printf "scrolled\\t%s\\n" "$pane_id"',
    ]);
  }
  return tmuxShellScript([
    ...resolvePane,
    'if [ "$mode" != "1" ]; then "$TMUX_BIN" copy-mode -e -t "$pane_id" || exit $?; fi',
    `"$TMUX_BIN" send-keys -t "$pane_id" -X -N ${lines} scroll-up || exit $?`,
    'printf "scrolled\\t%s\\n" "$pane_id"',
  ]);
}

/** Resolves a tmux target alias to its stable `%N` pane ID on local/SSH hosts. */
export function tmuxResolvePaneIdShellCommand(target: string): string {
  const quotedTarget = shellQuote(target);
  return tmuxShellScript([
    `pane_id="$("$TMUX_BIN" display-message -p -t ${quotedTarget} '#{pane_id}')" || exit $?`,
    'printf "%s\\n" "$pane_id"',
  ]);
}

export function parseResolvedPaneId(result: ExecResult, fallbackTarget: string): string {
  if (result.exitCode !== 0) {
    throw new Error(
      `tmux resolve pane for ${fallbackTarget} failed: ${result.stderr?.trim() || result.stdout?.trim() || `exit ${result.exitCode}`}`,
    );
  }
  const trimmed = result.stdout.trim();
  return PANE_ID_RE.test(trimmed) ? trimmed : fallbackTarget;
}

/**
 * Safe shell script to exit copy-mode (`send-keys -X cancel`) on `target` if active, ignoring
 * benign `not in a mode` races. Wrapped in a subshell so benign early returns never terminate
 * subsequent commands in a composed shell script (e.g. sequenced `terminal.input`), while real
 * failures still abort the outer script.
 */
export function tmuxExitCopyModeShellCommand(target: string): string {
  const quotedTarget = shellQuote(target);
  return tmuxShellScript([
    '(',
    `  pane_id="$("$TMUX_BIN" display-message -p -t ${quotedTarget} '#{pane_id}')" || exit $?`,
    '  case "$pane_id" in %[0-9]*) ;; *) exit 0 ;; esac',
    '  mode="$("$TMUX_BIN" display-message -p -t "$pane_id" \'#{pane_in_mode}\')" || exit $?',
    '  if [ "$mode" = "1" ]; then',
    '    if ! err="$("$TMUX_BIN" send-keys -t "$pane_id" -X cancel 2>&1)"; then',
    '      case "$err" in *[Nn]"ot in a mode"*) ;; *) printf "%s\\n" "$err" >&2; exit 1 ;; esac',
    '    fi',
    '  fi',
    ') || exit $?',
  ]);
}

export function assertTmuxExitCopyModeResult(result: ExecResult, target: string): void {
  if (result.exitCode !== 0) {
    throw new Error(
      `tmux exit copy-mode on ${target} failed: ${result.stderr?.trim() || result.stdout?.trim() || `exit ${result.exitCode}`}`,
    );
  }
}

export function parseTmuxScrollShellResult(
  result: ExecResult,
  target: string,
): TerminalScrollOutcome {
  if (result.exitCode !== 0) {
    throw new Error(
      `tmux scroll on ${target} failed: ${result.stderr?.trim() || result.stdout?.trim() || `exit ${result.exitCode}`}`,
    );
  }
  const [status, rawPaneId] = result.stdout.trim().split('\t');
  const paneId = rawPaneId && PANE_ID_RE.test(rawPaneId) ? rawPaneId : undefined;
  return {
    scrolled: status === 'scrolled',
    ...(paneId ? { paneId } : {}),
  };
}
