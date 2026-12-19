import assert from 'node:assert/strict';
import test from 'node:test';

import {
  decodeScreenPoints,
  grpcFrame,
  grpcUnframe,
  hidNamedKey,
  hidOrientation,
  hidShake,
  hidText,
  hidTouch,
} from './idb-hid-codec.js';
import { parseUiOrientation, toNativePoint } from './ios-orientation.js';

const hex = (buf: Buffer) => buf.toString('hex');

test('HID events encode as idb.proto messages', () => {
  // press{ action{ touch{ point{ x: 1, y: 2 } } } }; direction DOWN is the proto3 default.
  const point = '09000000000000f03f110000000000000040';
  assert.equal(hex(hidTouch(1, 2, 'down')), `0a180a160a140a12${point}`);
  assert.equal(hex(hidTouch(1, 2, 'up')), `0a1a0a160a140a12${point}1001`);
  assert.equal(hex(hidOrientation('portrait')), '2a00');
  assert.equal(hex(hidOrientation('landscape-right')), '2a020803');
  assert.equal(hex(hidShake()), '3200');
  assert.deepEqual(hidNamedKey('enter')?.map(hex), ['0a060a041a020828', '0a080a041a0208281001']);
  assert.equal(hidNamedKey('app-switch')?.length, 4);
  assert.equal(hidNamedKey('back'), null);
});

test('text presses shift around shifted characters and refuses other scripts', () => {
  const shift = '08e101';
  assert.deepEqual(hidText('a')?.map(hex), ['0a060a041a020804', '0a080a041a0208041001']);
  assert.deepEqual(hidText('?')?.map(hex), [
    `0a070a051a03${shift}`,
    '0a060a041a020838',
    '0a080a041a0208381001',
    `0a090a051a03${shift}1001`,
  ]);
  assert.equal(hidText('é'), null);
  assert.equal(hidText('\0'), null);
});

test('describe yields the portrait size in points (bytes captured from idb_companion)', () => {
  const captured =
    '000000009f0a710a2435363642333331432d334232412d343931432d423042382d36314338453831374434413412' +
    '116c616e6534312d6164723038312d696f731a1508b60910be1419000000000000084020920328ea062206426f6f' +
    '7465642a0973696d756c61746f723208694f532032372e304a027b7d122a0a2435363642333331432d334232412d' +
    '343931432d423042382d36314338453831374434413432027b7d';
  assert.deepEqual(decodeScreenPoints(grpcUnframe(Buffer.from(captured, 'hex'))), {
    width: 402,
    height: 874,
  });
  assert.throws(() => grpcUnframe(Buffer.from('0000000005aa', 'hex')), /malformed/);
  assert.throws(() => decodeScreenPoints(Buffer.alloc(0)), /no field 1/);
  assert.equal(hex(grpcFrame(Buffer.from('ab', 'hex'))), '0000000001ab');
});

test('landscape video turns back into native portrait points', () => {
  const size = { width: 402, height: 874 };
  // Measured: native (200, 100) shows at (774, 200) in landscape-left, (100, 202) in landscape-right.
  assert.deepEqual(toNativePoint(774 / 874, 200 / 402, size, 'landscape-left'), {
    x: 200.5,
    y: 99.5,
  });
  assert.deepEqual(toNativePoint(100.5 / 874, 201.5 / 402, size, 'landscape-right'), {
    x: 200.5,
    y: 100.5,
  });
  assert.deepEqual(toNativePoint(0, 0, size, 'portrait'), { x: 0.5, y: 0.5 });
  assert.deepEqual(toNativePoint(0, 0, size, 'portrait-upside-down'), { x: 401.5, y: 873.5 });
});

test('only the built-in screen decides the orientation', () => {
  const screen = (type: string, orientation: string) =>
    `    (1) X:\n        Screen Type: ${type}\n        UI Orientation: ${orientation}\n`;
  assert.equal(
    parseUiOrientation(
      screen('TVOut', 'Portrait') +
        screen('Integrated', 'Landscape Left') +
        screen('CarPlay', 'Ambiguous'),
    ),
    'landscape-left',
  );
  assert.equal(parseUiOrientation(screen('Integrated', 'Ambiguous')), null);
  assert.equal(parseUiOrientation(''), null);
});
