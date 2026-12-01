import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DISABLE_CLIENT_TRACKING_MODES_SEQ,
  filterOutgoingTerminalInput,
  installTerminalQuerySilencer,
  sanitizeClipboardPasteText,
  type TerminalQueryParserTarget,
} from './terminal-view-queries.js';

type CsiCallback = (params: (number | number[])[]) => boolean | Promise<boolean>;
type DcsCallback = (data: string, param: (number | number[])[]) => boolean | Promise<boolean>;
type OscCallback = (data: string) => boolean | Promise<boolean>;

function fakeTerminal() {
  const key = (id: { prefix?: string; intermediates?: string; final: string }) =>
    `${id.prefix ?? ''}${id.intermediates ?? ''}${id.final}`;
  const csi = new Map<string, CsiCallback>();
  const dcs = new Map<string, DcsCallback>();
  const osc = new Map<number, OscCallback>();
  const writes: string[] = [];
  const target: TerminalQueryParserTarget = {
    write: (data) => writes.push(data),
    parser: {
      registerCsiHandler: (id, cb) => csi.set(key(id), cb),
      registerDcsHandler: (id, cb) => dcs.set(key(id), cb),
      registerOscHandler: (code, cb) => osc.set(code, cb),
    },
  };
  return { csi, dcs, osc, writes, target };
}

test('installTerminalQuerySilencer silences terminal queries always and blocks mouse/focus DECSET only for pane-directed input', () => {
  let paneDirected = false;
  const { csi, dcs, osc, writes, target } = fakeTerminal();
  installTerminalQuerySilencer(target, () => paneDirected);

  assert.deepEqual([...csi.keys()].sort(), ['$p', '=c', '>c', '>q', '?$p', '?h', '?n', 'c', 'n']);
  for (const [id, handler] of csi.entries()) {
    if (id === '?h') continue;
    assert.equal(handler([]), true, `CSI ${id} query should be silenced`);
  }
  assert.equal(dcs.get('$q')?.('', []), true, 'DCS $q query should be silenced');
  for (const code of [4, 10, 11, 12]) {
    assert.equal(osc.get(code)?.('?'), true, `OSC ${code} query should be silenced`);
    assert.equal(osc.get(code)?.('rgb:1212/1212/1a1a'), false, `OSC ${code} color set passes`);
  }
  assert.equal(osc.get(4)?.('1;?'), true);
  assert.deepEqual(writes, []);

  // Mixed OSC 4 and OSC 10 payloads replay only the color setters and swallow all `?` queries.
  assert.equal(osc.get(4)?.('1;rgb:ff/00/00;2;?;3;#00ff00'), true);
  assert.equal(osc.get(10)?.('rgb:aa/bb/cc;?;rgb:11/22/33'), true);
  assert.deepEqual(writes, [
    '\x1b]4;1;rgb:ff/00/00;3;#00ff00\x07',
    '\x1b]10;rgb:aa/bb/cc\x07',
    '\x1b]12;rgb:11/22/33\x07',
  ]);
  writes.length = 0;

  const decset = csi.get('?h')!;
  // Direct writePty terminals keep mouse and focus reporting intact.
  for (const mode of [1000, 1002, 1003, 1004, 1005, 1006, 1015, 1016]) {
    assert.equal(decset([mode]), false, `direct PTY allows DECSET ?${mode}h`);
  }

  // Pane-directed (node-link) terminals block mouse/focus tracking modes while preserving display modes.
  paneDirected = true;
  for (const mode of [1000, 1002, 1003, 1004, 1005, 1006, 1015, 1016]) {
    assert.equal(decset([mode]), true, `pane-directed blocks DECSET ?${mode}h`);
  }
  assert.equal(decset([1000, 1006]), true);
  assert.equal(decset([[1006]]), true);
  assert.equal(decset([1049]), false, 'alt-screen must pass through');
  assert.equal(decset([25]), false, 'cursor visibility must pass through');
  assert.equal(decset([2004]), false, 'bracketed paste must pass through');
  assert.deepEqual(writes, []);

  // Mixed DECSET strips blocked tracking modes and replays only the allowed display/editing modes.
  assert.equal(decset([1049, 1000, 25, 1006]), true);
  assert.deepEqual(writes, ['\x1b[?1049;25h']);
  // The replayed non-tracking DECSET passes straight through without recursion.
  assert.equal(decset([1049, 25]), false);
  assert.equal(decset([]), false);
});

test('filterOutgoingTerminalInput drops client protocol reports on pane-directed terminals and preserves user keys', () => {
  const flood =
    '\x1b[?1;2c\x1b[>0;276;0c\x1b]10;rgb:e0e0/e0e0/e8e8\x1b\\\x1b[<35;95;14M\x1b[I\x1b[O';
  assert.equal(filterOutgoingTerminalInput(flood, true), '');
  assert.equal(filterOutgoingTerminalInput(flood, false), flood);
  assert.equal(
    filterOutgoingTerminalInput('\x1b[<35;95;14M\x15\x7f\x1b[A\x1b[Z\x1b[1;2Rok\r', true),
    '\x15\x7f\x1b[A\x1b[Z\x1b[1;2Rok\r',
  );
  assert.equal(
    filterOutgoingTerminalInput('\x1b[200~\x1b[<0;1;1M\x1b[201~', true),
    '\x1b[200~\x1b[<0;1;1M\x1b[201~',
  );
  assert.match(DISABLE_CLIENT_TRACKING_MODES_SEQ, /\?1004l/);
  assert.match(DISABLE_CLIENT_TRACKING_MODES_SEQ, /\?1006l/);
});

test('sanitizeClipboardPasteText strips unsafe control bytes while keeping text, tabs, and newlines', () => {
  assert.equal(
    sanitizeClipboardPasteText('hello\x00\x03\x15\x1b[201~world\x7f\tline1\r\nline2 café'),
    'hello[201~world\tline1\r\nline2 café',
  );
  assert.equal(sanitizeClipboardPasteText(''), '');
});
