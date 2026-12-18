import assert from 'node:assert/strict';
import test from 'node:test';

import {
  decodeNodeFrameV2,
  decodeStreamFrameV2,
  encodeNodeFrameV2,
  encodeStreamFrameV2,
  isSeqAfter,
  NODE_FRAME_V2_FIXED_BYTES,
  STREAM_FRAME_V2_FIXED_BYTES,
} from '../src/transport/stream-frame-v2.js';

const header = {
  keyFrame: true,
  discontinuity: true,
  geometryTrusted: true,
  catchUp: false,
  focusTier: false,
  captureGen: 0x0102,
  geomGen: 0x0304,
  seq: 0xfffe,
  width: 1080,
  height: 2340,
  capturePtsUs: 0x0102030405,
};
const payload = Uint8Array.from([0, 0, 0, 1, 0x67, 0xaa]);

test('0xAE node envelope is byte-exact (21 B fixed + key + payload)', () => {
  const bytes = encodeNodeFrameV2({ ...header, frameKey: 's1:ios', payload });
  const hex = Buffer.from(bytes).toString('hex');
  assert.equal(NODE_FRAME_V2_FIXED_BYTES, 21);
  assert.equal(
    hex,
    'ae07' +
      '0102' +
      '0304' +
      'fffe' +
      '0438' +
      '0924' +
      '0000000102030405' +
      '06' +
      Buffer.from('s1:ios').toString('hex') +
      '0000000167aa',
  );
  const decoded = decodeNodeFrameV2(bytes);
  assert.ok(decoded);
  assert.deepEqual(
    { ...decoded, payload: [...decoded.payload] },
    {
      ...header,
      frameKey: 's1:ios',
      payload: [...payload],
    },
  );
  assert.equal(decodeNodeFrameV2(bytes.subarray(0, 24)), null, 'truncated key rejected');
  assert.equal(decodeNodeFrameV2(Uint8Array.from([0xaf, ...bytes.subarray(1)])), null);
});

test('0xDE browser envelope is byte-exact (24 B fixed + payload) and carries resourceIndex', () => {
  const bytes = encodeStreamFrameV2({ ...header, keyFrame: false, resourceIndex: 5, payload });
  const hex = Buffer.from(bytes).toString('hex');
  assert.equal(STREAM_FRAME_V2_FIXED_BYTES, 24);
  // flags: discontinuity(2) | trusted(4) | resourceIndex 5 << 3 (0x28) = 0x2e
  assert.equal(
    hex,
    'de2e' +
      '0102' +
      '0304' +
      'fffe' +
      '0438' +
      '0924' +
      '0000000102030405' +
      '00000006' +
      '0000000167aa',
  );
  const decoded = decodeStreamFrameV2(bytes);
  assert.equal(decoded.resourceIndex, 5);
  assert.equal(decoded.keyFrame, false);
  assert.equal(decoded.capturePtsUs, header.capturePtsUs);
  assert.deepEqual([...decoded.payload], [...payload]);
  assert.throws(() => decodeStreamFrameV2(bytes.subarray(0, bytes.length - 1)), /truncated/);
  assert.throws(() => decodeStreamFrameV2(Uint8Array.from([0xdf, ...bytes.subarray(1)])), /magic/);
});

test('catch-up flag rides bit 6 without disturbing resourceIndex', () => {
  const bytes = encodeStreamFrameV2({ ...header, catchUp: true, resourceIndex: 7, payload });
  assert.equal(bytes[1], 0x07 | 0x38 | 0x40);
  const decoded = decodeStreamFrameV2(bytes);
  assert.equal(decoded.catchUp, true);
  assert.equal(decoded.resourceIndex, 7);
});

test('focus-tier flag rides bit 7 on both envelopes', () => {
  const node = decodeNodeFrameV2(
    encodeNodeFrameV2({ ...header, focusTier: true, frameKey: 'k', payload }),
  );
  assert.equal(node?.focusTier, true);
  const bytes = encodeStreamFrameV2({ ...header, focusTier: true, resourceIndex: 0, payload });
  assert.equal(bytes[1] & 0x80, 0x80);
  assert.equal(decodeStreamFrameV2(bytes).focusTier, true);
});

test('seq comparison wraps modulo 2^16', () => {
  assert.equal(isSeqAfter(0, 0xffff), true);
  assert.equal(isSeqAfter(5, 4), true);
  assert.equal(isSeqAfter(4, 5), false);
  assert.equal(isSeqAfter(7, 7), false);
  assert.equal(isSeqAfter(0x8001, 1), false);
});
