import { stripClientTerminalReports } from '@farmslot/protocol';

export interface TerminalQueryParserTarget {
  parser: {
    registerCsiHandler(
      id: { prefix?: string; intermediates?: string; final: string },
      callback: (params: (number | number[])[]) => boolean | Promise<boolean>,
    ): unknown;
    registerDcsHandler(
      id: { prefix?: string; intermediates?: string; final: string },
      callback: (data: string, param: (number | number[])[]) => boolean | Promise<boolean>,
    ): unknown;
    registerOscHandler(
      ident: number,
      callback: (data: string) => boolean | Promise<boolean>,
    ): unknown;
  };
}

/**
 * DEC private modes that make xterm.js emit mouse or focus tracking reports into `onData`.
 * When raw input is delivered directly into a tmux pane (`tmux.send`) instead of the attached
 * tmux client PTY, these reports bypass tmux's client parser and flood the gateway + pane.
 */
const CLIENT_TRACKING_MODES = new Set([1000, 1002, 1003, 1004, 1005, 1006, 1015, 1016]);

/** Disables any mouse or focus tracking modes already active on a reused xterm instance. */
export const DISABLE_CLIENT_TRACKING_MODES_SEQ =
  '\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1004l\x1b[?1005l\x1b[?1006l\x1b[?1015l\x1b[?1016l';

const SILENCED_CSI_QUERIES: ReadonlyArray<{
  prefix?: string;
  intermediates?: string;
  final: string;
}> = [
  // DA1 (\x1b[c), DA2 (\x1b[>c), DA3 (\x1b[=c)
  { final: 'c' },
  { prefix: '>', final: 'c' },
  { prefix: '=', final: 'c' },
  // DSR / CPR (\x1b[5n, \x1b[6n, \x1b[?6n)
  { final: 'n' },
  { prefix: '?', final: 'n' },
  // DECRQM (\x1b[Ps$p, \x1b[?Ps$p)
  { intermediates: '$', final: 'p' },
  { prefix: '?', intermediates: '$', final: 'p' },
  // XTVERSION (\x1b[>q)
  { prefix: '>', final: 'q' },
];

const SILENCED_OSC_COLOR_QUERIES = [4, 10, 11, 12] as const;

/**
 * Silences automatic terminal-capability query responses (DA1/DA2/DA3, DSR/CPR, DECRQM,
 * XTVERSION, DECRQSS, OSC 4/10/11/12) that tmux emits on attach. Replies arriving over a slow
 * relay or pane-directed writer (`tmux.send`) leak verbatim into the foreground prompt, while
 * tmux falls back cleanly to `TERM=xterm-256color` when left unanswered.
 *
 * When `isPaneDirectedInput()` returns true, also blocks client-tracking DECSET modes
 * (`?1000/?1002/?1003/?1004/?1005/?1006/?1015/?1016`) so mousemove/focus never storms RPCs.
 */
export function installTerminalQuerySilencer(
  terminal: TerminalQueryParserTarget,
  isPaneDirectedInput: () => boolean,
): void {
  const handled = () => true;
  for (const id of SILENCED_CSI_QUERIES) {
    terminal.parser.registerCsiHandler(id, handled);
  }
  terminal.parser.registerCsiHandler({ prefix: '?', final: 'h' }, (params) => {
    if (!isPaneDirectedInput() || params.length === 0) return false;
    for (const param of params) {
      const code = Array.isArray(param) ? param[0] : param;
      if (code === undefined || !CLIENT_TRACKING_MODES.has(code)) return false;
    }
    return true;
  });
  terminal.parser.registerDcsHandler({ intermediates: '$', final: 'q' }, handled);
  for (const code of SILENCED_OSC_COLOR_QUERIES) {
    terminal.parser.registerOscHandler(code, (data) => data.includes('?'));
  }
}

/**
 * Filters outgoing xterm `onData` payloads for pane-directed terminals (`tmux.send`) before
 * firing an RPC, preventing mousemove/focus/query storms while leaving direct PTYs untouched.
 */
export function filterOutgoingTerminalInput(data: string, paneDirectedInput: boolean): string {
  return paneDirectedInput ? stripClientTerminalReports(data) : data;
}
