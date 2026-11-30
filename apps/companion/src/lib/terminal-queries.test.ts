import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SILENCE_TERMINAL_QUERIES_JS,
  STRIP_CLIENT_TERMINAL_REPORTS_JS,
  stripClientTerminalReports,
} from './terminal-queries';

type Handler = (data?: unknown) => boolean;
type Identifier = { prefix?: string; intermediates?: string; final: string };

/** The part of xterm's parser API the silencer uses, recording what it registers. */
function fakeTerminal() {
  const id = ({ prefix = '', intermediates = '', final }: Identifier) =>
    `${prefix}${intermediates}${final}`;
  const csi = new Map<string, Handler>();
  const dcs = new Map<string, Handler>();
  const osc = new Map<number, Handler>();
  const term = {
    parser: {
      registerCsiHandler: (identifier: Identifier, handler: Handler) =>
        csi.set(id(identifier), handler),
      registerDcsHandler: (identifier: Identifier, handler: Handler) =>
        dcs.set(id(identifier), handler),
      registerOscHandler: (code: number, handler: Handler) => osc.set(code, handler),
    },
  };
  return { csi, dcs, osc, term };
}

test('the terminal view claims every query and client mouse/focus DECSET while preserving normal modes and colors', () => {
  const { csi, dcs, osc, term } = fakeTerminal();
  const silence = new Function(
    'term',
    `${SILENCE_TERMINAL_QUERIES_JS}\nsilenceTerminalQueries(term);`,
  ) as (target: typeof term) => void;
  silence(term);

  // xterm 6 answers device attributes (c, >c), status and cursor reports (n, ?n), mode requests
  // ($p, ?$p) and setting requests (DCS $q). A handler returning true leaves them unanswered.
  assert.deepEqual([...csi.keys()].sort(), ['$p', '>c', '?$p', '?h', '?n', 'c', 'n']);
  for (const [key, handler] of csi.entries()) {
    if (key === '?h') continue;
    assert.equal(handler(), true);
  }
  const decset = csi.get('?h');
  assert.ok(decset);
  // Client mouse/focus tracking modes from tmux attach are blocked.
  for (const mode of [1000, 1002, 1003, 1004, 1005, 1006, 1015, 1016]) {
    assert.equal(decset([mode]), true, `DECSET ?${mode}h should be blocked`);
  }
  assert.equal(decset([1000, 1006]), true, 'combined mouse DECSET should be blocked');
  assert.equal(decset([[1006]]), true, 'subparam array DECSET should be blocked');
  // Display/editing modes (alt-screen, cursor, bracketed paste, mixed sequences) pass through.
  assert.equal(decset([1049]), false, 'alt-screen must pass through');
  assert.equal(decset([25]), false, 'cursor visibility must pass through');
  assert.equal(decset([2004]), false, 'bracketed paste must pass through');
  assert.equal(decset([1049, 1000]), false, 'mixed alt-screen + mouse must not block alt-screen');
  assert.equal(decset([]), false);

  assert.equal(dcs.get('$q')?.(), true);
  for (const code of [4, 10, 11, 12]) assert.equal(osc.get(code)?.('?'), true, `OSC ${code} query`);
  assert.equal(osc.get(4)?.('1;?'), true);
  assert.equal(osc.get(11)?.('#000000'), false, 'a color setting still applies');
});

test('stripClientTerminalReports removes SGR/X10/URXVT mouse and focus reports while preserving keyboard input', () => {
  const webStrip = new Function(
    'data',
    `${STRIP_CLIENT_TERMINAL_REPORTS_JS}\nreturn stripClientTerminalReports(data);`,
  ) as (data: string) => string;

  const cases: Array<[string, string]> = [
    ['\x1b[O\x1b[I\x1b[<0;29;35M\x1b[<0;29;35mprogress report', 'progress report'],
    ['\x1b[<64;54;23M\x1b[<64;54;24M\x1b[<65;55;25M\x1b[I\x1b[<0;35;40M', ''],
    ['\x1b[0;29;35M\x1b[M !#hello', 'hello'],
    ['\x1b[200~\x1b[Mfoo\x1b[201~', '\x1b[200~\x1b[Mfoo\x1b[201~'],
    [
      '\x1b[A\x1b[B\x1b[C\x1b[D\x1b[1;5C\x1b[Z\r\x03\x7f',
      '\x1b[A\x1b[B\x1b[C\x1b[D\x1b[1;5C\x1b[Z\r\x03\x7f',
    ],
    ['plain text', 'plain text'],
    ['', ''],
  ];
  for (const [input, expected] of cases) {
    assert.equal(stripClientTerminalReports(input), expected);
    assert.equal(webStrip(input), expected);
  }
});
