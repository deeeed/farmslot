import assert from 'node:assert/strict';
import test from 'node:test';

import type { StreamBinaryFrame } from './binary-codec.js';
import { PaintedFrameTracker } from './painted-frame.js';

const frame = (timestampUs: number, geomGen: number, trusted = true): StreamBinaryFrame => ({
  protocolVersion: 2,
  keyFrame: true,
  discontinuity: false,
  catchUp: false,
  resourceIndex: 0,
  width: 10,
  height: 20,
  timestampUs,
  captureGen: 3,
  geomGen,
  geometryTrusted: trusted,
  seq: 0,
  payload: new Uint8Array(),
});

const generation = (tracker: PaintedFrameTracker) => tracker.current?.geometryGeneration;

test('the generation is that of the painted frame, not of the newest received one', () => {
  const tracker = new PaintedFrameTracker();
  tracker.received(frame(1, 7));
  tracker.received(frame(2, 8));
  assert.equal(tracker.current, null);
  assert.equal(tracker.painted(1, 10, 20, 100), true);
  assert.equal(generation(tracker), 7);
  assert.equal(tracker.painted(2, 10, 20, 116), true);
  assert.equal(generation(tracker), 8);
  assert.equal(tracker.paintedAt, 116);
});

test('only a change of capture, geometry, trust or size is reported', () => {
  const tracker = new PaintedFrameTracker();
  for (const at of [1, 2, 3]) tracker.received(frame(at, 7));
  assert.equal(tracker.painted(1, 10, 20, 0), true);
  assert.equal(tracker.painted(2, 10, 20, 0), false);
  assert.equal(tracker.painted(3, 20, 10, 0), true);
  tracker.received(frame(4, 7, false));
  assert.equal(tracker.painted(4, 20, 10, 0), true);
  assert.equal(tracker.current?.geometryTrusted, false);
});

test('a picture of unknown origin is untrusted and does not lose the frames still waiting', () => {
  const tracker = new PaintedFrameTracker();
  tracker.received(frame(5, 7));
  tracker.painted(4, 10, 20, 0);
  assert.equal(tracker.current?.geometryTrusted, false);
  tracker.painted(5, 10, 20, 0);
  assert.equal(tracker.current?.geometryTrusted, true);
  assert.equal(tracker.reset(), true);
  assert.equal(tracker.reset(), false);
});
