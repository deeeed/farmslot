import assert from 'node:assert/strict';
import test from 'node:test';

import { GopCache } from './screen-gop-cache.js';
import type { ScreenFrame } from './screen-subscribers.js';

function frame(seq: number, keyFrame: boolean, bytes = 10, captureGen = 1): ScreenFrame {
  return {
    payload: new Uint8Array(bytes),
    keyFrame,
    discontinuity: false,
    geometryTrusted: true,
    captureGen,
    geomGen: 1,
    seq,
    width: 2,
    height: 2,
    capturePtsUs: seq,
  };
}

test('GOP cache keeps only the latest keyframe chain and drops it when over budget', () => {
  const gop = new GopCache(35);
  gop.push(frame(1, false));
  assert.deepEqual(gop.replay(), [], 'deltas without a keyframe are never cached');
  gop.push(frame(2, true));
  gop.push(frame(3, false));
  gop.push(frame(4, true));
  gop.push(frame(5, false));
  assert.deepEqual(
    gop.replay().map((f) => [f.seq, f.catchUp]),
    [
      [4, true],
      [5, true],
    ],
  );
  gop.push(frame(6, false, 20));
  assert.deepEqual(gop.replay(), [], 'over-budget chain is discarded, not truncated');
  gop.push(frame(7, true));
  gop.push(frame(8, false, 10, 2));
  assert.deepEqual(gop.replay(), [], 'a generation change breaks the chain');
});
