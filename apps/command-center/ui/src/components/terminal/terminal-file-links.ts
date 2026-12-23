import type { ILink, ILinkProvider, Terminal } from '@xterm/xterm';

import { splitFilePathPosition } from '../../utils/t3/fileLinks.js';
import type { ChatOpenFileDetail } from '../chat/chat-open-events.js';

/** A path with a folder, or a file name with a line, but not a part of a web address. */
const FILE_PATH =
  /(?<![\w:/.~@+-])(?:(?:~|\.{1,2})?\/)?(?:[\w@+.-]+\/)+[\w@+.-]*\.[A-Za-z]\w*(?::\d+(?::\d+)?)?|(?<![\w:/.~@+-])[\w@+.-]+\.[A-Za-z]\w*:\d+(?::\d+)?/g;

/** The file paths a line of terminal text names, and where in it they are. */
export function terminalFilePaths(text: string): { text: string; index: number }[] {
  return [...text.matchAll(FILE_PATH)].map((match) => ({ text: match[0], index: match.index }));
}

/** The text of a terminal row, and the column of each of its characters: some take two. */
function rowText(terminal: Terminal, row: number): { text: string; columns: number[] } {
  const line = terminal.buffer.active.getLine(row);
  let text = '';
  const columns: number[] = [];
  for (let column = 0; line && column < line.length; column++) {
    const cell = line.getCell(column);
    if (!cell || cell.getWidth() === 0) continue;
    const chars = cell.getChars() || ' ';
    for (let at = 0; at < chars.length; at++) columns.push(column);
    text += chars;
  }
  return { text, columns };
}

/**
 * File paths in the terminal ask the view around it to open them, as the paths in a chat do. Only
 * a view with somewhere to open them enables it.
 */
export function terminalFileLinks(
  terminal: Terminal,
  target: EventTarget,
  enabled: () => boolean,
): ILinkProvider {
  const open = (event: MouseEvent, text: string) => {
    const { path, line, column } = splitFilePathPosition(text);
    target.dispatchEvent(
      new CustomEvent<ChatOpenFileDetail>('chat-open-file', {
        detail: {
          path,
          ...(line ? { line } : {}),
          ...(column ? { column } : {}),
          ...(event.altKey ? { otherPane: true } : {}),
        },
        bubbles: true,
        composed: true,
        cancelable: true,
      }),
    );
  };
  return {
    provideLinks(row, callback) {
      if (!enabled()) return callback(undefined);
      const { text, columns } = rowText(terminal, row - 1);
      const links = terminalFilePaths(text).map((found): ILink => {
        const start = columns[found.index] ?? 0;
        const end = columns[found.index + found.text.length - 1] ?? start;
        return {
          text: found.text,
          range: { start: { x: start + 1, y: row }, end: { x: end + 1, y: row } },
          activate: open,
          // Alt+click elsewhere sends arrow keys to move the shell's cursor.
          hover: () => (terminal.options.altClickMovesCursor = false),
          leave: () => (terminal.options.altClickMovesCursor = true),
        };
      });
      callback(links.length ? links : undefined);
    },
  };
}
