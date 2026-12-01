import assert from 'node:assert/strict';
import test from 'node:test';

import { stripClientTerminalReports } from '../../src/rpc/terminal-client-reports.js';

test('stripClientTerminalReports removes DA1, DA2, DA3, XTVERSION, DECRQSS, DECRPM, CPR, DSR, OSC color, focus, and mouse replies', () => {
  const cases: Array<[string, string, string]> = [
    ['DA1 primary', '\x1b[?1;2c', ''],
    ['DA1 extended', '\x1b[?62;1;2;6;7;8;9;15;18;21;22c', ''],
    ['DA2 secondary', '\x1b[>0;276;0c', ''],
    ['DA3 tertiary', '\x1bP!|00000000\x1b\\', ''],
    ['XTVERSION', '\x1bP>|xterm.js(5.5.0)\x1b\\', ''],
    ['DECRQSS reply', '\x1bP1$r0 q\x1b\\', ''],
    ['DECRPM reply', '\x1b[?1004;2$y\x1b[4;2$y', ''],
    ['CPR cursor position report', '\x1b[1;1R\x1b[24;1R\x1b[1;80R\x1b[?1;2R\x1b[?12;34R', ''],
    ['DSR status report', '\x1b[0n\x1b[?0n', ''],
    [
      'OSC 10/11/12 ST terminated',
      '\x1b]10;rgb:e0e0/e0e0/e8e8\x1b\\\x1b]11;rgb:1212/1212/1a1a\x1b\\\x1b]12;rgb:ffff/ffff/ffff\x1b\\',
      '',
    ],
    [
      'OSC 4/10/11 BEL terminated',
      '\x1b]4;0;rgb:0000/0000/0000\x07\x1b]10;rgb:e0e0/e0e0/e8e8\x07',
      '',
    ],
    ['DEC 1004 focus in/out', '\x1b[I\x1b[O', ''],
    ['SGR 1006 mouse motion/press/release', '\x1b[<35;95;14M\x1b[<0;117;19M\x1b[<0;117;19m', ''],
    ['URXVT 1015 mouse report', '\x1b[0;29;35M\x1b[35;95;14M', ''],
    ['X10 mouse report', '\x1b[M !#hello', 'hello'],
    [
      'live macwork ff-1 flood mixed with Ctrl+U and Backspace',
      '\x1b[?1;2c\x1b[>0;276;0c\x1b]10;rgb:e0e0/e0e0/e8e8\x1b\\\x1b]11;rgb:1212/1212/1a1a\x1b\\\x1b[<35;95;14M\x1b[I\x1b[O\x1b[<35;137;2M\x1b[I\x15\x7f\x7f\x7f\x1b[<35;107;14M',
      '\x15\x7f\x7f\x7f',
    ],
  ];

  for (const [label, input, expected] of cases) {
    assert.equal(stripClientTerminalReports(input), expected, label);
  }
});

test('stripClientTerminalReports preserves all genuine user keystrokes and bracketed pastes', () => {
  const preserved = [
    '',
    'hello world',
    'café 🚀 日本語',
    '\r',
    '\n',
    '\t',
    '\x7f',
    '\x15',
    '\x03',
    '\x01\x02\x04\x05\x0b\x17\x1a',
    '\x1b',
    '\x1ba\x1bb\x1bf\x1b\x7f\x1b\r',
    '\x1b[A\x1b[B\x1b[C\x1b[D',
    '\x1bOA\x1bOB\x1bOC\x1bOD',
    '\x1b[1;5C\x1b[1;2D\x1b[1;3A',
    '\x1b[H\x1b[F\x1bOH\x1bOF',
    '\x1b[1~\x1b[2~\x1b[3~\x1b[4~\x1b[5~\x1b[6~',
    '\x1b[Z',
    '\x1bOP\x1bOQ\x1bOR\x1bOS\x1b[15~\x1b[24~',
    '\x1b[1;2R\x1b[1;3R\x1b[1;5R\x1b[1;6R\x1b[1;8R',
    '\x1b[13;2u\x1b[27;5;13~',
    '\x1b[200~pasted text\x1b[?1;2c\x1b[I\x1b[M !#\x1b[201~',
  ];

  for (const sample of preserved) {
    assert.equal(stripClientTerminalReports(sample), sample, JSON.stringify(sample));
  }

  // Reports outside bracketed paste are stripped while the pasted body stays verbatim.
  assert.equal(
    stripClientTerminalReports('\x1b[I\x1b[200~\x1b[?1;2c\x1b[M !#\x1b[201~\x1b[O\x1b[<35;1;1M'),
    '\x1b[200~\x1b[?1;2c\x1b[M !#\x1b[201~',
  );
  // Unclosed bracketed paste split across chunks preserves its body while stripping leading reports.
  assert.equal(
    stripClientTerminalReports('\x1b[I\x1b[200~partial \x1b[?1;2c'),
    '\x1b[200~partial \x1b[?1;2c',
  );
});
