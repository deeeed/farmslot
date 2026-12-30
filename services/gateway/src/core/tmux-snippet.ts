// Shell text that runs tmux on a slot's machine, and where it runs.
import { readFileSync } from 'node:fs';

/**
 * Sets TMUX_BIN from PATH or the usual install locations, empty when tmux is
 * absent. The text lives verbatim in scripts/lib/tmux-bin.sh, so deploy-node.sh
 * finds the node user's tmux exactly as gateway commands do.
 */
const TMUX_BIN_LOOKUP = readFileSync(
  new URL('../../../../scripts/lib/tmux-bin.sh', import.meta.url),
  'utf8',
).trim();

/**
 * Where a command that may start the tmux server runs. The server keeps that directory for life,
 * and so does every `pipe-pane` command it forks: started in a checkout, it occupies that slot for
 * all the others. The session's own directory is its `-c`.
 */
export const TMUX_SERVER_CWD = '/';

export function tmuxShellSnippet(snippet: string): string {
  const trimmed = snippet.trim();
  return [
    TMUX_BIN_LOOKUP,
    '[ -n "$TMUX_BIN" ] || { echo "tmux not found" >&2; exit 127; }',
    `"$TMUX_BIN" ${trimmed}`,
  ].join('\n');
}

export function tmuxShellScript(lines: string[]): string {
  return [
    TMUX_BIN_LOOKUP,
    '[ -n "$TMUX_BIN" ] || { echo "tmux not found" >&2; exit 127; }',
    ...lines,
  ].join('\n');
}
