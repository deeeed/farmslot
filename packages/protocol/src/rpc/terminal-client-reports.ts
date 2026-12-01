/**
 * Terminal-emulator protocol replies and client-tracking reports emitted automatically by xterm.js
 * (or another attached client) in response to `tmux attach` queries/modes.
 *
 * When input is injected directly into a tmux pane (`tmux.send` / `send-keys`) instead of written
 * to the attached tmux client PTY, these sequences bypass tmux's client parser and land verbatim in
 * the foreground application (Claude Code, Codex, zsh). Strip them at the pane-injection boundary
 * while preserving genuine user keystrokes and bracketed-paste payloads intact.
 */
const CLIENT_TERMINAL_REPORT_PATTERN = [
  // Primary DA1 (\x1b[?1;2c) and Secondary DA2 (\x1b[>0;276;0c)
  '\\x1b\\[[?>][0-9;]*c',
  // Tertiary DA3 (\x1bP!|...\x1b\\), XTVERSION (\x1bP>|...\x1b\\), DECRQSS (\x1bP1$r...\x1b\\)
  '\\x1bP(?:!\\|[0-9A-Fa-f]*|>\\|[^\\x07\\x1b]*|[01]\\$r[^\\x07\\x1b]*)(?:\\x1b\\\\|\\x07)',
  // DECRPM mode report (\x1b[?1004;2$y)
  '\\x1b\\[\\??\\d+;\\d+\\$y',
  // CPR cursor position report (\x1b[24;1R, \x1b[?1;2R) and DSR device status report (\x1b[0n)
  '\\x1b\\[(\\??)(\\d+);(\\d+)R',
  '\\x1b\\[\\??\\d+n',
  // OSC 4/10/11/12 color query replies (\x1b]10;rgb:...\x1b\\ or BEL)
  '\\x1b\\](?:4;\\d+|1[012]);[^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)',
  // DEC 1004 focus-in / focus-out (\x1b[I, \x1b[O)
  '\\x1b\\[[IO]',
  // Mouse reports: SGR 1006/1016 (\x1b[<35;95;14M/m), URXVT 1015 (\x1b[0;29;35M), X10 (\x1b[Mabc)
  '\\x1b\\[<\\d+;\\d+;\\d+[Mm]',
  '\\x1b\\[\\d+;\\d+;\\d+M',
  '\\x1b\\[M[\\x20-\\xff]{3}',
].join('|');

const CLIENT_TERMINAL_REPORT_RE = new RegExp(CLIENT_TERMINAL_REPORT_PATTERN, 'g');
const BRACKETED_PASTE_START = '\x1b[200~';
const BRACKETED_PASTE_END = '\x1b[201~';

function stripSegment(segment: string): string {
  return segment.replace(
    CLIENT_TERMINAL_REPORT_RE,
    (match, cprPrefix?: string, cprRow?: string, cprCol?: string) => {
      // Preserve xterm modified F3 keystrokes (CSI 1;<modifier>R where modifier is 2..16).
      if (cprRow !== undefined && cprCol !== undefined && cprPrefix === '' && cprRow === '1') {
        const modifier = Number(cprCol);
        if (modifier >= 2 && modifier <= 16) return match;
      }
      return '';
    },
  );
}

/**
 * Strips terminal-client protocol replies and mouse/focus tracking reports from raw terminal input
 * while preserving user keystrokes and bracketed-paste bodies (`\x1b[200~...\x1b[201~`) verbatim.
 */
export function stripClientTerminalReports(data: string): string {
  if (!data || !data.includes('\x1b')) return data;
  if (!data.includes(BRACKETED_PASTE_START)) {
    return stripSegment(data);
  }
  let result = '';
  let cursor = 0;
  while (cursor < data.length) {
    const start = data.indexOf(BRACKETED_PASTE_START, cursor);
    if (start === -1) {
      result += stripSegment(data.slice(cursor));
      break;
    }
    if (start > cursor) {
      result += stripSegment(data.slice(cursor, start));
    }
    const end = data.indexOf(BRACKETED_PASTE_END, start + BRACKETED_PASTE_START.length);
    if (end === -1) {
      // Unclosed bracketed paste (split across chunks): keep the remainder untouched.
      result += data.slice(start);
      break;
    }
    const afterEnd = end + BRACKETED_PASTE_END.length;
    result += data.slice(start, afterEnd);
    cursor = afterEnd;
  }
  return result;
}
