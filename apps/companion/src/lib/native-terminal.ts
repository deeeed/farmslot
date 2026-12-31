import { clampTerminalScrollLines } from '@farmslot/protocol';

import type { TerminalRemoteScrollEvent } from './terminal-scroll';

export type TerminalEngine = 'native' | 'web';

/** The web terminal unless the person opted in, this build has the module, and it has not failed. */
export function chooseTerminalEngine(
  enabled: boolean,
  available: () => boolean,
  failed: boolean,
): TerminalEngine {
  return enabled && !failed && available() ? 'native' : 'web';
}

/**
 * Clears the terminal and shows `text`. Like xterm's `clear()`, it keeps the modes the tmux client
 * already set, such as the alternate screen, because tmux does not send them again.
 */
export function terminalResetOutput(text: string): string {
  return `\x1b[m\x1b[H\x1b[2J\x1b[3J${text.replace(/\r?\n/g, '\r\n')}`;
}

/** Tab and CR are text; any other control, such as Ctrl+C, would act on the program. */
function isUnsafeControl(char: string): boolean {
  const code = char.charCodeAt(0);
  return (code < 0x20 && char !== '\t' && char !== '\r') || (code >= 0x7f && code <= 0x9f);
}

/** A paste as xterm sends it, Enter as CR and bracketed when asked to, minus control characters. */
export function terminalPasteInput(text: string, bracketed: boolean): string {
  const body = Array.from(text.replace(/\r?\n/g, '\r').replaceAll('\x1b', '\u241b'))
    .filter((char) => !isUnsafeControl(char))
    .join('');
  return bracketed ? `\x1b[200~${body}\x1b[201~` : body;
}

/** Negative rows are older output. */
export function remoteScrollEvent(rows: number): TerminalRemoteScrollEvent | null {
  if (!Number.isFinite(rows) || Math.abs(rows) < 1) return null;
  return {
    direction: rows < 0 ? 'up' : 'down',
    lines: clampTerminalScrollLines(Math.abs(rows)),
  };
}
