import type { IBufferCell, IBufferLine, ILink, ILinkProvider } from '@xterm/xterm';

import { splitFilePathPosition } from '../../utils/t3/fileLinks.js';
import type { ChatOpenFileDetail } from '../chat/chat-open-events.js';

/** A path with a folder, or a file name with a line, but not a part of a web address. */
const FILE_PATH =
  /(?<![\w:/.~@+-])(?:(?:~|\.{1,2})?\/)?(?:[\w@+.-]+\/)+[\w@+.-]*\.[A-Za-z]\w*(?::\d+(?::\d+)?)?|(?<![\w:/.~@+-])[\w@+.-]+\.[A-Za-z]\w*:\d+(?::\d+)?/g;

/** The file paths a line of terminal text names, and where in it they are. */
export function terminalFilePaths(text: string): { text: string; index: number }[] {
  return [...text.matchAll(FILE_PATH)].map((match) => ({ text: match[0], index: match.index }));
}

/** The part of a terminal its links are read from. */
interface LinkedTerminal {
  buffer: {
    active: {
      getLine(row: number):
        | (Pick<IBufferLine, 'isWrapped' | 'length'> & {
            getCell(column: number): Pick<IBufferCell, 'getChars' | 'getWidth'> | undefined;
          })
        | undefined;
    };
  };
  options: { altClickMovesCursor?: boolean };
}

/** A line longer than this many rows is read in part, and a path cut there is no link. */
const MAX_WRAPPED_ROWS = 20;

/** The text of the line a row belongs to, with the cell of each character: a long line wraps. */
function lineText(
  terminal: LinkedTerminal,
  row: number,
): { text: string; cells: { x: number; y: number }[]; cutBefore: boolean; cutAfter: boolean } {
  const buffer = terminal.buffer.active;
  let first = row;
  while (first > row - MAX_WRAPPED_ROWS && buffer.getLine(first)?.isWrapped) first--;
  let text = '';
  const cells: { x: number; y: number }[] = [];
  const last = row + MAX_WRAPPED_ROWS;
  for (let at = first; at < last; at++) {
    const line = buffer.getLine(at);
    if (!line || (at > first && !line.isWrapped)) break;
    for (let column = 0; column < line.length; column++) {
      const cell = line.getCell(column);
      // A wide character takes two cells; the second one is empty.
      if (!cell || cell.getWidth() === 0) continue;
      const chars = cell.getChars() || ' ';
      for (let part = 0; part < chars.length; part++) cells.push({ x: column + 1, y: at + 1 });
      text += chars;
    }
  }
  return {
    text,
    cells,
    cutBefore: buffer.getLine(first)?.isWrapped ?? false,
    cutAfter: buffer.getLine(last)?.isWrapped ?? false,
  };
}

/**
 * File paths in the terminal ask the view around it to open them, as the paths in a chat do. Only
 * a view with somewhere to open them enables it.
 */
export function terminalFileLinks(
  terminal: LinkedTerminal,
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
      const { text, cells, cutBefore, cutAfter } = lineText(terminal, row - 1);
      const links = terminalFilePaths(text).flatMap((found): ILink[] => {
        const start = cells[found.index];
        const after = found.index + found.text.length;
        const end = cells[after - 1];
        // Its word goes on in the part that was not read.
        if (cutBefore && !/\s/.test(text.slice(0, found.index))) return [];
        if (cutAfter && !/\s/.test(text.slice(after))) return [];
        if (!start || !end || row < start.y || row > end.y) return [];
        return [
          {
            text: found.text,
            range: { start, end },
            activate: open,
            // Alt+click elsewhere sends arrow keys to move the shell's cursor.
            hover: () => (terminal.options.altClickMovesCursor = false),
            leave: () => (terminal.options.altClickMovesCursor = true),
          },
        ];
      });
      callback(links.length ? links : undefined);
    },
  };
}
