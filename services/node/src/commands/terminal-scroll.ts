import {
  type TerminalScrollDirection,
  type TerminalScrollResult,
  validateTerminalScrollParams,
} from '@farmslot/protocol';

type RunTmux = (args: string[], input?: string) => Promise<string>;

const NOT_IN_MODE_RE = /not in a mode/i;
const PANE_ID_RE = /^%\d+$/u;

function errorText(error: unknown): string {
  const parts: string[] = [];
  if (error instanceof Error) parts.push(error.message);
  if (error && typeof error === 'object' && 'stderr' in error) {
    const stderr = (error as { stderr?: unknown }).stderr;
    if (typeof stderr === 'string') parts.push(stderr);
    else if (Buffer.isBuffer(stderr)) parts.push(stderr.toString('utf8'));
  }
  return parts.join('\n');
}

function validatePaneTarget(pane: unknown): string {
  if (typeof pane !== 'string') throw new Error('session must be a non-empty string');
  const trimmed = pane.trim();
  if (!trimmed || /[\0\r\n]/u.test(trimmed)) {
    throw new Error('session must be a valid tmux pane target');
  }
  return trimmed;
}

/**
 * Serializes native tmux copy-mode scrolling per resolved `pane_id` (`copy-mode -e` + `send-keys -X -N`).
 *
 * Safety invariant: NEVER inject raw bytes or escape sequences into the pane's foreground app.
 * - Resolves the caller's target (session/window/pane alias or `%id`) to a stable `#{pane_id}`
 *   first and serializes all mode probes and scroll commands on that pinned `pane_id`.
 * - `up`: enters `copy-mode -e` when `#{pane_in_mode} !== '1'`, then runs
 *   `send-keys -t <pane_id> -X -N <lines> scroll-up`.
 * - `down`: returns immediately as a no-op when `#{pane_in_mode} !== '1'`; otherwise runs
 *   `send-keys -t <pane_id> -X -N <lines> scroll-down` (auto-exiting copy-mode at the bottom
 *   because copy-mode was entered with `-e`).
 */
export function createTerminalScroller(run: RunTmux) {
  const chains = new Map<string, Promise<unknown>>();

  async function resolveStablePaneId(target: string): Promise<string> {
    const paneId = (await run(['display-message', '-p', '-t', target, '#{pane_id}'])).trim();
    if (!PANE_ID_RE.test(paneId)) {
      throw new Error(`tmux target ${target} did not resolve to a stable pane ID`);
    }
    return paneId;
  }

  async function scrollNow(
    paneId: string,
    direction: TerminalScrollDirection,
    lines: number,
  ): Promise<TerminalScrollResult & { paneId: string }> {
    const inMode = (await run(['display-message', '-p', '-t', paneId, '#{pane_in_mode}'])).trim();
    if (direction === 'down') {
      if (inMode !== '1') return { scrolled: false, paneId };
      try {
        await run(['send-keys', '-t', paneId, '-X', '-N', String(lines), 'scroll-down']);
        return { scrolled: true, paneId };
      } catch (error) {
        // The operator may have exited copy-mode between display-message and send-keys -X.
        if (NOT_IN_MODE_RE.test(errorText(error))) return { scrolled: false, paneId };
        throw error;
      }
    }
    if (inMode !== '1') {
      await run(['copy-mode', '-e', '-t', paneId]);
    }
    await run(['send-keys', '-t', paneId, '-X', '-N', String(lines), 'scroll-up']);
    return { scrolled: true, paneId };
  }

  return async function scrollPane(
    rawTarget: string,
    rawDirection: unknown,
    rawLines: unknown,
  ): Promise<TerminalScrollResult & { paneId: string }> {
    const target = validatePaneTarget(rawTarget);
    const { direction, lines } = validateTerminalScrollParams(rawDirection, rawLines);
    const paneId = await resolveStablePaneId(target);
    const previous = chains.get(paneId) ?? Promise.resolve();
    const current = previous.then(() => scrollNow(paneId, direction, lines));
    const settled = current.catch(() => undefined);
    chains.set(paneId, settled);
    try {
      return await current;
    } finally {
      if (chains.get(paneId) === settled) chains.delete(paneId);
    }
  };
}
