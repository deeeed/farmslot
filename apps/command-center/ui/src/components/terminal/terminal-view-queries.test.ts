import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createTerminalOutputFilter,
  deliverSanitizedCommandPaste,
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
  const target: TerminalQueryParserTarget = {
    parser: {
      registerCsiHandler: (id, cb) => csi.set(key(id), cb),
      registerDcsHandler: (id, cb) => dcs.set(key(id), cb),
      registerOscHandler: (code, cb) => osc.set(code, cb),
    },
  };
  return { csi, dcs, osc, target };
}

test('installTerminalQuerySilencer silences terminal queries and keeps DECSET subparameter arrays attached to their parent mode', () => {
  let paneDirected = false;
  const { csi, dcs, osc, target } = fakeTerminal();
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

  const decset = csi.get('?h')!;
  // Direct writePty terminals keep mouse and focus reporting intact.
  for (const mode of [1000, 1002, 1003, 1004, 1005, 1006, 1015, 1016]) {
    assert.equal(decset([mode]), false, `direct PTY allows DECSET ?${mode}h`);
  }

  // Pane-directed terminals block tracking modes including subparams attached to them.
  paneDirected = true;
  for (const mode of [1000, 1002, 1003, 1004, 1005, 1006, 1015, 1016]) {
    assert.equal(decset([mode]), true, `pane-directed blocks DECSET ?${mode}h`);
  }
  assert.equal(decset([1000, 1006]), true);
  assert.equal(decset([1000, [1], 1006]), true, 'subparams of a blocked mode stay attached');
  assert.equal(decset([[1006]]), false, 'orphan subparameter array without parent is not a mode');
  assert.equal(decset([1049]), false, 'alt-screen must pass through');
  assert.equal(decset([1049, [1]]), false, 'subparams of alt-screen stay attached');
  assert.equal(decset([25]), false, 'cursor visibility must pass through');
  assert.equal(decset([2004]), false, 'bracketed paste must pass through');
  assert.equal(decset([]), false);
});

test('createTerminalOutputFilter rewrites mixed DECSET and OSC 4/10/11/12 in exact stream order, caps OSC dynamic slots at 12, and handles split chunks', () => {
  let paneDirected = true;
  const output = createTerminalOutputFilter(() => paneDirected);

  // Mixed DECSET keeps alt-screen and cursor modes in stream order before body text and ?1049l.
  assert.equal(
    output.filter('\x1b[?1049;1000;25;1006hHello\x1b[?1049l'),
    '\x1b[?1049;25hHello\x1b[?1049l',
  );
  // Subparameters stay attached to their parent mode in stream filtering.
  assert.equal(output.filter('\x1b[?1049:1;1000:2;25hBody'), '\x1b[?1049:1;25hBody');
  // Pure tracking DECSET is completely removed.
  assert.equal(output.filter('A\x1b[?1000;1004;1006hB'), 'AB');

  // Direct PTY leaves DECSET untouched while still stripping OSC ? color queries in stream order.
  paneDirected = false;
  assert.equal(output.filter('\x1b[?1049;1000hHello'), '\x1b[?1049;1000hHello');
  assert.equal(
    output.filter('pre\x1b]4;1;rgb:ff/00/00;2;?;3;#00ff00\x07post'),
    'pre\x1b]4;1;rgb:ff/00/00;3;#00ff00\x07post',
  );
  // Chained OSC 10/11/12 keeps setters in order, drops `?`, and caps at OSC 12 (never emits 13+).
  assert.equal(
    output.filter('A\x1b]10;rgb:aa/bb/cc;?;rgb:11/22/33;rgb:99/99/99\x07B'),
    'A\x1b]10;rgb:aa/bb/cc\x07\x1b]12;rgb:11/22/33\x07B',
  );
  assert.equal(
    output.filter('\x1b]11;?;rgb:11/22/33;rgb:99/99/99\x1b\\'),
    '\x1b]12;rgb:11/22/33\x1b\\',
  );
  assert.equal(output.filter('\x1b]10;?\x07\x1b]11;?\x1b\\'), '');

  // C1 terminators (\x9c ST), C1 introducers (\x9b CSI, \x9d OSC), and CAN/SUB aborts (\x18/\x1a)
  // never stall subsequent prompt text.
  assert.equal(output.filter('\x1b]10;?\x9c$ '), '$ ');
  assert.equal(output.filter('\x9d10;?\x18$ '), '\x9d10;?\x18$ ');
  assert.equal(output.filter('\x1b]10;?\x1a$ '), '\x1b]10;?\x1a$ ');
  assert.equal(
    output.filter('\x9d10;rgb:aa/bb/cc;?;rgb:11/22/33;rgb:99/99/99\x9c$ '),
    '\x9d10;rgb:aa/bb/cc\x9c\x9d12;rgb:11/22/33\x9c$ ',
  );
  paneDirected = true;
  assert.equal(output.filter('\x9b?1049;1000;25hHello\x9b?1049l'), '\x9b?1049;25hHello\x9b?1049l');
  assert.equal(output.filter('hi\x9b?1049;'), 'hi');
  assert.equal(output.filter('1000hnext'), '\x9b?1049hnext');

  // Sequences split across chunk boundaries are buffered and rewritten cleanly.
  paneDirected = true;
  assert.equal(output.filter('start\x1b[?1049;'), 'start');
  assert.equal(output.filter('1000hnext\x1b]10;rgb:aa/bb/cc;'), '\x1b[?1049hnext');
  assert.equal(
    output.filter('?;rgb:11/22/33\x07end'),
    '\x1b]10;rgb:aa/bb/cc\x07\x1b]12;rgb:11/22/33\x07end',
  );

  // Reset clears any pending carry when switching targets.
  assert.equal(output.filter('\x1b[?1049'), '');
  output.reset();
  assert.equal(output.filter('fresh'), 'fresh');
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

test('deliverSanitizedCommandPaste discards paste if the worker switches while readText is pending', async () => {
  let resolveRead!: (value: string) => void;
  const pendingRead = new Promise<string>((resolve) => {
    resolveRead = resolve;
  });
  let current = true;
  const pasted: string[] = [];
  const rawSent: string[] = [];

  const inFlight = deliverSanitizedCommandPaste({
    readText: () => pendingRead,
    isStillCurrent: () => current,
    pasteToTerminal: (text) => pasted.push(text),
    sendRaw: (text) => rawSent.push(text),
  });
  // Switch worker before clipboard read resolves.
  current = false;
  resolveRead('secret\x03command');
  assert.equal(await inFlight, false);
  assert.equal(pasted.length, 0);
  assert.equal(rawSent.length, 0);

  // When still on the same worker, sanitized paste reaches the terminal.
  current = true;
  assert.equal(
    await deliverSanitizedCommandPaste({
      readText: async () => 'hello\x03\x15world',
      isStillCurrent: () => current,
      pasteToTerminal: (text) => pasted.push(text),
      sendRaw: (text) => rawSent.push(text),
    }),
    true,
  );
  assert.deepEqual(pasted, ['helloworld']);
  assert.equal(rawSent.length, 0);
});
