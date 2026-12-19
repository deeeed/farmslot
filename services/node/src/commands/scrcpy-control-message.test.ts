import assert from 'node:assert/strict';
import test from 'node:test';

import {
  encodeKeyPress,
  encodeResetVideo,
  encodeRotateDevice,
  encodeScroll,
  encodeText,
  encodeTouch,
  SCRCPY_TEXT_MAX_BYTES,
} from './scrcpy-control-message.js';

const at = { x: 100, y: 200, videoWidth: 1080, videoHeight: 1920 };
const hex = (buf: Buffer) => buf.toString('hex');

test('touch messages match the scrcpy v3.1 layout byte for byte', () => {
  const body = '0000000000000002' + '00000064' + '000000c8' + '0438' + '0780';
  assert.equal(hex(encodeTouch('down', 2, at)), `0200${body}ffff${'00'.repeat(8)}`);
  assert.equal(hex(encodeTouch('move', 2, at)), `0202${body}ffff${'00'.repeat(8)}`);
  assert.equal(hex(encodeTouch('up', 2, at)), `0201${body}0000${'00'.repeat(8)}`);
});

test('scroll is clamped to one notch in signed fixed point', () => {
  const head = '03' + '00000064' + '000000c8' + '0438' + '0780';
  assert.equal(hex(encodeScroll(at, 1, -1)), `${head}7fff8000${'00'.repeat(4)}`);
  assert.equal(hex(encodeScroll(at, -0.5, 9)), `${head}c0007fff${'00'.repeat(4)}`);
});

test('a key press is down then up', () => {
  assert.equal(
    hex(encodeKeyPress(66)),
    `000000000042${'00'.repeat(8)}000100000042${'00'.repeat(8)}`,
  );
});

test('text is UTF-8 with a byte length, split between characters at the server limit', () => {
  assert.deepEqual(encodeText('hé').map(hex), ['010000000368c3a9']);
  assert.deepEqual(encodeText(''), []);
  const long = encodeText('a'.repeat(SCRCPY_TEXT_MAX_BYTES - 1) + '€b');
  assert.deepEqual(
    long.map((message) => message.readUInt32BE(1)),
    [SCRCPY_TEXT_MAX_BYTES - 1, 4],
  );
  assert.equal(long[1]?.toString('utf8', 5), '€b');
});

test('single-byte commands', () => {
  assert.equal(hex(encodeResetVideo()), '11');
  assert.equal(hex(encodeRotateDevice()), '0b');
});
