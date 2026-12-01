import {
  type ExecResult,
  type TerminalScrollDirection,
  type TerminalScrollResult,
  validateTerminalScrollParams,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { shellQuote, tmuxShellScript } from '../core/tmux.js';

export type TerminalScrollOutcome = TerminalScrollResult & { paneId?: string };

export interface ResolvedPaneState {
  paneId: string;
  /** Present when tracked pane IDs were probed; contains every tracked `%N` pane still in copy-mode. */
  inModePaneIds?: Set<string>;
}

const UNKNOWN_NODE_METHOD_RE = /unknown (?:method|command)/i;
const PANE_ID_RE = /^%\d+$/u;
const SCROLL_OUTPUT_MARKER = '__FS_TMUX_SCROLL__';
const PANE_OUTPUT_MARKER = '__FS_TMUX_PANE__';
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

export function getScrolledPaneIds(scope: string): string[] {
  const panes = scrolledPanesByScope.get(scope);
  if (!panes) return [];
  const ids: string[] = [];
  for (const key of panes) {
    if (PANE_ID_RE.test(key)) ids.push(key);
  }
  return ids;
}

export function consumeTerminalScrolled(scope: string, paneId: string): boolean {
  const panes = scrolledPanesByScope.get(scope);
  if (!panes) return false;
  const removed = panes.delete(paneId);
  if (panes.size === 0) scrolledPanesByScope.delete(scope);
  return removed;
}

/** Drops any tracked `%N` pane IDs that are no longer live in copy-mode on the host. */
export function reconcileScrolledPanes(
  scope: string,
  liveInModePaneIds: ReadonlySet<string>,
): void {
  const panes = scrolledPanesByScope.get(scope);
  if (!panes) return;
  for (const key of panes) {
    if (PANE_ID_RE.test(key) && !liveInModePaneIds.has(key)) {
      panes.delete(key);
    }
  }
  if (panes.size === 0) scrolledPanesByScope.delete(scope);
}

/** Argv for running a POSIX/zsh copy-mode helper on a remote host via SSH login zsh. */
export function remoteSshShellArgv(sshTarget: string, command: string): string[] {
  return [
    'ssh',
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=5',
    sshTarget,
    `zsh -lc ${shellQuote(command)}`,
  ];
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
      `if [ "$mode" != "1" ]; then printf "${SCROLL_OUTPUT_MARKER}\\tnoop\\t%s\\n" "$pane_id"; exit 0; fi`,
      `err="$("$TMUX_BIN" send-keys -t "$pane_id" -X -N ${lines} scroll-down 2>&1)" || {`,
      `  case "$err" in *[Nn]"ot in a mode"*) printf "${SCROLL_OUTPUT_MARKER}\\tnoop\\t%s\\n" "$pane_id"; exit 0 ;; esac`,
      '  printf "%s\\n" "$err" >&2',
      '  exit 1',
      '}',
      `printf "${SCROLL_OUTPUT_MARKER}\\tscrolled\\t%s\\n" "$pane_id"`,
    ]);
  }
  return tmuxShellScript([
    ...resolvePane,
    'if [ "$mode" != "1" ]; then "$TMUX_BIN" copy-mode -e -t "$pane_id" || exit $?; fi',
    `"$TMUX_BIN" send-keys -t "$pane_id" -X -N ${lines} scroll-up || exit $?`,
    `printf "${SCROLL_OUTPUT_MARKER}\\tscrolled\\t%s\\n" "$pane_id"`,
  ]);
}

/**
 * Resolves a tmux target alias to its stable `%N` pane ID and checks copy-mode status for ONLY
 * the caller's bounded `trackedPaneIds` (never enumerating all panes on the host). Output is
 * framed with `PANE_OUTPUT_MARKER` so login-shell banners from `.zprofile` are ignored.
 */
export function tmuxResolvePaneIdShellCommand(
  target: string,
  trackedPaneIds: readonly string[] = [],
): string {
  const quotedTarget = shellQuote(target);
  const validTracked = trackedPaneIds.filter((id) => PANE_ID_RE.test(id));
  if (validTracked.length === 0) {
    return tmuxShellScript([
      `pane_id="$("$TMUX_BIN" display-message -p -t ${quotedTarget} '#{pane_id}')" || exit $?`,
      `printf "${PANE_OUTPUT_MARKER}\\t%s\\n" "$pane_id"`,
    ]);
  }
  const quotedTracked = validTracked.map((id) => shellQuote(id)).join(' ');
  return tmuxShellScript([
    `pane_id="$("$TMUX_BIN" display-message -p -t ${quotedTarget} '#{pane_id}')" || exit $?`,
    'in_mode=""',
    `for pid in ${quotedTracked}; do`,
    '  pmode="$("$TMUX_BIN" display-message -p -t "$pid" \'#{pane_in_mode}\' 2>/dev/null || true)"',
    '  if [ "$pmode" = "1" ]; then in_mode="${in_mode}${in_mode:+ }${pid}"; fi',
    'done',
    `printf "${PANE_OUTPUT_MARKER}\\t%s\\t%s\\n" "$pane_id" "$in_mode"`,
  ]);
}

function findMarkedPayload(stdout: string, marker: string): string | undefined {
  const prefix = `${marker}\t`;
  const lines = stdout.split(/\r?\n/u);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    if (line.startsWith(prefix)) return line.slice(prefix.length);
  }
  return undefined;
}

export function parseResolvedPaneState(
  result: ExecResult,
  fallbackTarget: string,
): ResolvedPaneState {
  if (result.exitCode !== 0) {
    throw new Error(
      `tmux resolve pane for ${fallbackTarget} failed: ${result.stderr?.trim() || result.stdout?.trim() || `exit ${result.exitCode}`}`,
    );
  }
  const payload =
    findMarkedPayload(result.stdout, PANE_OUTPUT_MARKER) ?? result.stdout.replace(/[\r\n]+$/u, '');
  const tabIndex = payload.indexOf('\t');
  const rawPaneId = (tabIndex === -1 ? payload : payload.slice(0, tabIndex)).trim();
  const paneId = PANE_ID_RE.test(rawPaneId) ? rawPaneId : fallbackTarget;
  if (tabIndex === -1) return { paneId };
  const inModePaneIds = new Set<string>();
  for (const token of payload
    .slice(tabIndex + 1)
    .trim()
    .split(/\s+/u)) {
    if (PANE_ID_RE.test(token)) inModePaneIds.add(token);
  }
  return { paneId, inModePaneIds };
}

export function parseResolvedPaneId(result: ExecResult, fallbackTarget: string): string {
  return parseResolvedPaneState(result, fallbackTarget).paneId;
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
  const payload =
    findMarkedPayload(result.stdout, SCROLL_OUTPUT_MARKER) ??
    result.stdout.replace(/[\r\n]+$/u, '');
  const [status, rawPaneId] = payload.split('\t');
  const paneId = rawPaneId && PANE_ID_RE.test(rawPaneId.trim()) ? rawPaneId.trim() : undefined;
  return {
    scrolled: status?.trim() === 'scrolled',
    ...(paneId ? { paneId } : {}),
  };
}
