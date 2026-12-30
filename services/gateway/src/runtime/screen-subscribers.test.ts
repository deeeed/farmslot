import assert from 'node:assert/strict';
import { test } from 'node:test';

import { decodeStreamFrameV2, type ScreenStreamTier } from '@farmslot/protocol';

import {
  admitScreenSubscriber,
  createScreenSubscriber,
  deliverScreenFrame,
  disposeScreenSubscriber,
  encodeForSubscriber,
  encodeLegacyBrowserFrame,
  KeyframeRequestCoalescer,
  type ScreenFrame,
  type ScreenSubscriber,
} from './screen-subscribers.js';

class FakeSocket {
  readyState = 1;
  bufferedAmount = 0;
  readonly sent: Uint8Array[] = [];
  readonly options: Array<{ compress?: boolean } | undefined> = [];
  send(data: Uint8Array, options?: { compress?: boolean }): void {
    this.sent.push(data);
    this.options.push(options);
  }
}

function frame(keyFrame: boolean, seq: number, payload = [0x65, seq & 0xff]): ScreenFrame {
  return {
    payload: new Uint8Array(payload),
    keyFrame,
    discontinuity: false,
    geometryTrusted: true,
    captureGen: 3,
    geomGen: 2,
    seq,
    width: 390,
    height: 844,
    capturePtsUs: 1_000_000 + seq * 16_667,
  };
}

function viewer(
  ws: FakeSocket,
  protocolVersion: 1 | 2,
  tier: ScreenStreamTier = 'grid',
): { sub: ScreenSubscriber; idrRequests: string[] } {
  const idrRequests: string[] = [];
  const sub = createScreenSubscriber(
    { ws, resourceIndex: 5, protocolVersion, requestedTier: tier },
    { streamTier: () => tier, requestKeyframe: (reason) => idrRequests.push(reason) },
  );
  return { sub, idrRequests };
}

// The pre-ADR-081 gateway encoder (methods/stream-feed.ts), kept verbatim as the v1 golden.
function legacyGatewayEncoder(
  payload: Uint8Array,
  keyFrame: boolean,
  width: number,
  height: number,
  timestampMs: number,
  resourceIndex = 0,
): Buffer {
  const buf = Buffer.alloc(14 + payload.length);
  buf[0] = 0xdf;
  buf[1] = (keyFrame ? 1 : 0) | ((resourceIndex & 0x7) << 1);
  buf.writeUInt16BE(width, 2);
  buf.writeUInt16BE(height, 4);
  buf.writeUInt32BE(timestampMs, 6);
  buf.writeUInt32BE(payload.length, 10);
  buf.set(payload, 14);
  return buf;
}

test('v1 browser envelope (0xDF) is byte-identical to the pre-ADR-081 gateway encoder', () => {
  const payload = new Uint8Array([0, 0, 0, 1, 0x65, 0x88, 0x84]);
  for (const [key, idx, ts] of [
    [true, 0, 0],
    [false, 7, 123_456],
    [true, 3, 0xfffffffe],
  ] as const) {
    assert.deepEqual(
      Buffer.from(encodeLegacyBrowserFrame(payload, key, 1170, 2532, ts, idx)),
      legacyGatewayEncoder(payload, key, 1170, 2532, ts, idx),
    );
  }
});

test('a v2 node frame is re-enveloped as 0xDE for v2 viewers and 0xDF for v1 viewers', () => {
  const v2 = viewer(new FakeSocket(), 2);
  const v1 = viewer(new FakeSocket(), 1);
  const source = frame(true, 41);

  const de = decodeStreamFrameV2(encodeForSubscriber(v2.sub, source));
  assert.equal(de.resourceIndex, 5);
  assert.equal(de.seq, 41);
  assert.equal(de.captureGen, 3);
  assert.equal(de.geomGen, 2);
  assert.equal(de.capturePtsUs, source.capturePtsUs);
  assert.equal(de.geometryTrusted, true);
  assert.deepEqual([...de.payload], [...source.payload]);

  const df = encodeForSubscriber(v1.sub, source, v1.sub.startMs + 250);
  assert.deepEqual(Buffer.from(df), legacyGatewayEncoder(source.payload, true, 390, 844, 250, 5));
});

test('late join: no frame before admission, then deltas wait for the first keyframe', () => {
  const ws = new FakeSocket();
  const { sub } = viewer(ws, 2);
  deliverScreenFrame(sub, frame(true, 1), { streamTier: () => 'grid', requestKeyframe: () => {} });
  assert.equal(ws.sent.length, 0, 'nothing may precede the subscribe response');

  admitScreenSubscriber(sub);
  sub.handler(frame(false, 2));
  assert.equal(ws.sent.length, 0, 'a delta cannot start a decoder');
  sub.handler(frame(true, 3));
  sub.handler(frame(false, 4));
  assert.deepEqual(
    ws.sent.map((bytes) => decodeStreamFrameV2(bytes).seq),
    [3, 4],
  );
  assert.equal(decodeStreamFrameV2(ws.sent[0]!).discontinuity, true, 'gap is flagged');
});

test('v1 and v2 video frames opt out of permessage-deflate', () => {
  for (const [version, magic] of [
    [1, 0xdf],
    [2, 0xde],
  ] as const) {
    const ws = new FakeSocket();
    const { sub } = viewer(ws, version);
    admitScreenSubscriber(sub);
    sub.handler(frame(true, 1));
    sub.handler(frame(false, 2));
    assert.deepEqual(
      ws.sent.map((bytes) => bytes[0]),
      [magic, magic],
    );
    assert.deepEqual(ws.options, [{ compress: false }, { compress: false }]);
  }
});

test('Hop 3: a slow viewer drops P and K frames alone, recovers with one IDR request', (t) => {
  const slowWs = new FakeSocket();
  const fastWs = new FakeSocket();
  const slow = viewer(slowWs, 2);
  const fast = viewer(fastWs, 2);
  t.after(() => {
    disposeScreenSubscriber(slow.sub);
    disposeScreenSubscriber(fast.sub);
  });
  admitScreenSubscriber(slow.sub);
  admitScreenSubscriber(fast.sub);

  const send = (f: ScreenFrame) => {
    slow.sub.handler(f);
    fast.sub.handler(f);
  };
  send(frame(true, 1));
  slowWs.bufferedAmount = 40 * 1024; // above the 32 KiB grid ceiling
  send(frame(false, 2));
  send(frame(true, 3)); // keyframes are not admitted while congested either
  slowWs.bufferedAmount = 20 * 1024; // below ceiling but above 50 %: still congested
  send(frame(false, 4));
  assert.equal(slow.idrRequests.length, 0);
  slowWs.bufferedAmount = 8 * 1024; // drained below 50 %
  send(frame(false, 5)); // recovery: one IDR request, delta still dropped
  send(frame(false, 6));
  send(frame(true, 7));
  send(frame(false, 8));

  assert.deepEqual(
    fastWs.sent.map((bytes) => decodeStreamFrameV2(bytes).seq),
    [1, 2, 3, 4, 5, 6, 7, 8],
    'the sibling viewer receives every frame',
  );
  assert.deepEqual(
    slowWs.sent.map((bytes) => decodeStreamFrameV2(bytes).seq),
    [1, 7, 8],
  );
  assert.deepEqual(slow.idrRequests, ['hop3-drained']);
  assert.equal(fast.idrRequests.length, 0);
});

test('Hop 3 ceiling follows the stream tier: 64 KiB for focus', () => {
  const ws = new FakeSocket();
  const { sub } = viewer(ws, 2, 'focus');
  admitScreenSubscriber(sub);
  sub.handler(frame(true, 1));
  ws.bufferedAmount = 48 * 1024; // above grid ceiling, below focus ceiling
  sub.handler(frame(false, 2));
  assert.equal(ws.sent.length, 2);
  disposeScreenSubscriber(sub);
});

test('keyframe requests coalesce: leading request fires, later ones merge into one trailing', (t) => {
  let clock = 1_000;
  let sent = 0;
  const pending: Array<{ fn: () => void; ms: number }> = [];
  const coalescer = new KeyframeRequestCoalescer(
    () => sent++,
    30,
    () => clock,
    (fn, ms) => {
      const entry = { fn, ms };
      pending.push(entry);
      return () => pending.splice(pending.indexOf(entry), 1);
    },
  );
  t.after(() => coalescer.dispose());
  coalescer.request();
  assert.equal(sent, 1);
  clock += 5;
  coalescer.request();
  coalescer.request();
  assert.equal(sent, 1);
  assert.deepEqual(
    pending.map((entry) => entry.ms),
    [25],
    'one trailing request for the rest of the window',
  );
  clock += 25;
  pending.shift()!.fn();
  assert.equal(sent, 2);
  coalescer.request();
  coalescer.dispose();
  assert.equal(pending.length, 0, 'dispose cancels the trailing request');
});
