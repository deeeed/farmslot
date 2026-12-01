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

export interface TerminalOutputFilter {
  filter(chunk: string): string;
  reset(): void;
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
const MAX_OSC_DYNAMIC_COLOR_CODE = 12;
const MAX_CARRY_BYTES = 4096;

// Matches complete 7-bit (\x1b[, \x1b]) and 8-bit C1 (\x9b, \x9d) DECSET and OSC 4/10/11/12
// sequences (terminated by BEL \x07, 7-bit ST \x1b\\, or C1 ST \x9c; stopping at CAN \x18 / SUB \x1a)
// in exact stream order.
const STREAM_FILTER_RE = new RegExp(
  '(\\x1b\\[|\\x9b)\\?([0-9;:]*)h|(\\x1b\\]|\\x9d)(4|1[012]);([^\\x07\\x18\\x1a\\x1b\\x9c]*)(\\x07|\\x1b\\\\|\\x9c)',
  'g',
);

// Trailing incomplete prefix of 7-bit or C1 DECSET / OSC 4/10/11/12 split across stream chunks.
const TRAILING_PARTIAL_SEQ_RE = new RegExp(
  '(?:\\x1b(?:\\[(?:\\?[0-9;:]*)?|\\](?:(?:4|1[012]?)(?:;[^\\x07\\x18\\x1a\\x1b\\x9c]*\\x1b?)?)?)?|\\x9b(?:\\?[0-9;:]*)?|\\x9d(?:(?:4|1[012]?)(?:;[^\\x07\\x18\\x1a\\x1b\\x9c]*\\x1b?)?)?)$',
);

// Strips C0/DEL control bytes other than TAB (\x09), LF (\x0a), and CR (\x0d) from clipboard text
// so pasted payloads cannot execute Ctrl+C / Ctrl+U / ESC sequences in the remote terminal.
const UNSAFE_PASTE_CONTROL_RE = new RegExp('[\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f]', 'g');

function rewriteDecsetInStream(introducer: string, rawParams: string, match: string): string {
  if (!rawParams) return match;
  const tokens = rawParams.split(';');
  const kept: string[] = [];
  let blockedAny = false;
  for (const token of tokens) {
    // Subparameters (`mode:sub1:sub2`) remain attached to their parent mode token.
    const colon = token.indexOf(':');
    const modeRaw = colon === -1 ? token : token.slice(0, colon);
    const mode = modeRaw ? Number(modeRaw) : Number.NaN;
    if (Number.isInteger(mode) && CLIENT_TRACKING_MODES.has(mode)) {
      blockedAny = true;
    } else {
      kept.push(token);
    }
  }
  if (!blockedAny) return match;
  return kept.length > 0 ? `${introducer}?${kept.join(';')}h` : '';
}

function rewriteOscColorInStream(
  introducer: string,
  code: number,
  data: string,
  terminator: string,
  match: string,
): string {
  if (!data.includes('?')) return match;
  const parts = data.split(';');
  if (code === 4) {
    const kept: string[] = [];
    for (let index = 0; index + 1 < parts.length; index += 2) {
      const slot = parts[index]!;
      const spec = parts[index + 1]!;
      if (spec !== '?') kept.push(slot, spec);
    }
    return kept.length > 0 ? `${introducer}4;${kept.join(';')}${terminator}` : '';
  }
  let rewritten = '';
  for (let offset = 0; offset < parts.length; offset++) {
    const targetCode = code + offset;
    if (targetCode > MAX_OSC_DYNAMIC_COLOR_CODE) break;
    const spec = parts[offset]!;
    if (spec && spec !== '?') rewritten += `${introducer}${targetCode};${spec}${terminator}`;
  }
  return rewritten;
}

/**
 * Pre-filters PTY output chunks in exact stream order BEFORE `terminal.write(...)` so:
 * - Mixed DECSET sequences (e.g. `\x1b[?1049;1000h` or C1 `\x9b?1049;1000h`) strip blocked
 *   tracking modes on pane-directed terminals while keeping allowed display modes (and their
 *   `:` subparameters) at the exact byte offset in the stream.
 * - Mixed OSC 4/10/11/12 color queries (7-bit `\x1b]` or C1 `\x9d`, terminated by BEL `\x07`,
 *   7-bit ST `\x1b\\`, or C1 ST `\x9c`) strip `?` queries while preserving color setters in
 *   stream order, capping chained dynamic color slots at OSC 12.
 * - Sequences split across WebSocket/PTY chunk boundaries are carried into the next chunk.
 */
export function createTerminalOutputFilter(
  isPaneDirectedInput: () => boolean,
): TerminalOutputFilter {
  let carry = '';
  return {
    filter(chunk: string): string {
      const combined = carry ? carry + chunk : chunk;
      carry = '';
      if (
        !combined ||
        (!combined.includes('\x1b') && !combined.includes('\x9b') && !combined.includes('\x9d'))
      ) {
        return combined;
      }

      let processable = combined;
      const partial = TRAILING_PARTIAL_SEQ_RE.exec(combined);
      if (partial && partial[0].length > 0 && partial[0].length <= MAX_CARRY_BYTES) {
        carry = partial[0];
        processable = combined.slice(0, partial.index);
      }
      if (!processable) return '';

      const paneDirected = isPaneDirectedInput();
      return processable.replace(
        STREAM_FILTER_RE,
        (
          match,
          csiIntroducer?: string,
          decsetParams?: string,
          oscIntroducer?: string,
          oscCodeRaw?: string,
          oscData?: string,
          oscTerminator?: string,
        ) => {
          if (csiIntroducer !== undefined && decsetParams !== undefined) {
            return paneDirected ? rewriteDecsetInStream(csiIntroducer, decsetParams, match) : match;
          }
          if (
            oscIntroducer !== undefined &&
            oscCodeRaw !== undefined &&
            oscData !== undefined &&
            oscTerminator !== undefined
          ) {
            return rewriteOscColorInStream(
              oscIntroducer,
              Number(oscCodeRaw),
              oscData,
              oscTerminator,
              match,
            );
          }
          return match;
        },
      );
    },
    reset(): void {
      carry = '';
    },
  };
}

/**
 * Silences automatic terminal-capability query responses (DA1/DA2/DA3, DSR/CPR, DECRQM,
 * XTVERSION, DECRQSS, OSC 4/10/11/12) inside xterm's parser as defense-in-depth alongside
 * `createTerminalOutputFilter`, without re-emitting sequences out of stream order.
 */
export function installTerminalQuerySilencer(
  terminal: TerminalQueryParserTarget,
  isPaneDirectedInput: () => boolean,
): void {
  const handled = () => true;
  for (const id of SILENCED_CSI_QUERIES) {
    terminal.parser.registerCsiHandler(id, handled);
  }
  // Backup DECSET guard for direct `terminal.write()` calls: in xterm's CSI params, an array
  // element holds subparameters of the preceding main parameter rather than a standalone mode.
  terminal.parser.registerCsiHandler({ prefix: '?', final: 'h' }, (params) => {
    if (!isPaneDirectedInput() || params.length === 0) return false;
    let sawMode = false;
    let lastModeBlocked = false;
    for (const param of params) {
      if (Array.isArray(param)) {
        if (!sawMode || !lastModeBlocked) return false;
        continue;
      }
      sawMode = true;
      lastModeBlocked = CLIENT_TRACKING_MODES.has(param);
      if (!lastModeBlocked) return false;
    }
    return sawMode;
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

/** Strips unsafe control characters from clipboard text before pasting into a terminal. */
export function sanitizeClipboardPasteText(text: string): string {
  if (!text) return '';
  return text.replace(UNSAFE_PASTE_CONTROL_RE, '');
}

/**
 * Completes an async Cmd+V text read only if the originating terminal subscription is still
 * active after `readText()` resolves, preventing a slow clipboard read from pasting into a
 * replacement worker or slot.
 */
export async function deliverSanitizedCommandPaste(options: {
  readText: () => Promise<string>;
  isStillCurrent: () => boolean;
  pasteToTerminal?: (text: string) => void;
  sendRaw: (text: string) => void;
}): Promise<boolean> {
  const text = await options.readText();
  if (!options.isStillCurrent()) return false;
  const sanitized = sanitizeClipboardPasteText(text);
  if (!sanitized) return false;
  if (options.pasteToTerminal) options.pasteToTerminal(sanitized);
  else options.sendRaw(sanitized);
  return true;
}
