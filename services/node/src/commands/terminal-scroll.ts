import {
  type TerminalScrollDirection,
  type TerminalScrollResult,
  validateTerminalScrollParams,
} from '@farmslot/protocol';

type RunTmux = (args: string[], input?: string) => Promise<string>;

const NOT_IN_MODE_RE = /not in a mode/i;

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
 * Serializes native tmux copy-mode scrolling per pane (`copy-mode -e` + `send-keys -X -N`).
 *
 * Safety invariant: NEVER inject raw bytes or escape sequences into the pane's foreground app.
 * - `up`: enters `copy-mode -e` when `#{pane_in_mode} !== '1'`, then runs
 *   `send-keys -t <pane> -X -N <lines> scroll-up`.
 * - `down`: returns immediately as a no-op when `#{pane_in_mode} !== '1'`; otherwise runs
 *   `send-keys -t <pane> -X -N <lines> scroll-down` (auto-exiting copy-mode at the bottom
 *   because copy-mode was entered with `-e`).
 */
export function createTerminalScroller(run: RunTmux) {
  const chains = new Map<string, Promise<unknown>>();

  async function scrollNow(
    pane: string,
    direction: TerminalScrollDirection,
    lines: number,
  ): Promise<TerminalScrollResult> {
    const inMode = (await run(['display-message', '-p', '-t', pane, '#{pane_in_mode}'])).trim();
    if (direction === 'down') {
      if (inMode !== '1') return { scrolled: false };
      try {
        await run(['send-keys', '-t', pane, '-X', '-N', String(lines), 'scroll-down']);
        return { scrolled: true };
      } catch (error) {
        // The operator may have exited copy-mode between display-message and send-keys -X.
        if (NOT_IN_MODE_RE.test(errorText(error))) return { scrolled: false };
        throw error;
      }
    }
    if (inMode !== '1') {
      await run(['copy-mode', '-e', '-t', pane]);
    }
    await run(['send-keys', '-t', pane, '-X', '-N', String(lines), 'scroll-up']);
    return { scrolled: true };
  }

  return async function scrollPane(
    rawPane: string,
    rawDirection: unknown,
    rawLines: unknown,
  ): Promise<TerminalScrollResult> {
    const pane = validatePaneTarget(rawPane);
    const { direction, lines } = validateTerminalScrollParams(rawDirection, rawLines);
    const previous = chains.get(pane) ?? Promise.resolve();
    const current = previous.then(() => scrollNow(pane, direction, lines));
    const settled = current.catch(() => undefined);
    chains.set(pane, settled);
    try {
      return await current;
    } finally {
      if (chains.get(pane) === settled) chains.delete(pane);
    }
  };
}
