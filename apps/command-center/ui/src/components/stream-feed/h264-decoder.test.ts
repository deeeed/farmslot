import assert from 'node:assert/strict';
import { test } from 'node:test';

import { encodeStreamFrameV2, type StreamFrameV2 } from '@farmslot/protocol';

import { decodeStreamFrame, encodeStreamFrame } from './binary-codec.js';
import { type DecoderHandle, H264Decoder, type H264DecoderRuntime } from './h264-decoder.js';
import { parseAccessUnit, parseSPSDimensions } from './h264-nal.js';

// Real x264 parameter sets (ffmpeg testsrc, libx264): the same content in portrait and landscape,
// plus a High-profile 1080x2340 SPS with frame cropping. Both contain emulation-prevention bytes.
const SPS_390x844 = hex('6742c01eda0641af9af0110000030001000003003c8f162ea0');
const SPS_844x390 = hex('6742c01eda0350cfb9b0110000030001000003003c8f162ea0');
const PPS_BASELINE = hex('68ce0fc8');
const SPS_1080x2340_HIGH = hex('67640032acd940440127e59f0110000003001000000303c0f1831960');
const IDR_SLICE = hex('6588840021');
const P_SLICE = hex('419a2204');

function hex(value: string): Uint8Array {
  return new Uint8Array(value.match(/../g)!.map((byte) => parseInt(byte, 16)));
}

function annexB(...nals: Uint8Array[]): Uint8Array {
  const out: number[] = [];
  for (const nal of nals) out.push(0, 0, 0, 1, ...nal);
  return new Uint8Array(out);
}

class FakeColorSpace implements VideoColorSpace {
  readonly fullRange = null;
  readonly matrix = null;
  readonly primaries = null;
  readonly transfer = null;
  toJSON(): VideoColorSpaceInit {
    return {};
  }
}

class FakeVideoFrame implements VideoFrame {
  closed = false;
  readonly codedRect = null;
  readonly visibleRect = null;
  readonly colorSpace = new FakeColorSpace();
  readonly duration = null;
  readonly format = null;
  constructor(
    readonly codedWidth: number,
    readonly codedHeight: number,
    readonly timestamp: number,
  ) {}
  get displayWidth() {
    return this.codedWidth;
  }
  get displayHeight() {
    return this.codedHeight;
  }
  allocationSize(): number {
    return 0;
  }
  clone(): VideoFrame {
    return new FakeVideoFrame(this.codedWidth, this.codedHeight, this.timestamp);
  }
  close(): void {
    this.closed = true;
  }
  copyTo(): Promise<PlaneLayout[]> {
    return Promise.resolve([]);
  }
}

class FakeDecoder implements DecoderHandle {
  state: CodecState = 'unconfigured';
  decodeQueueSize = 0;
  config: VideoDecoderConfig | null = null;
  readonly chunks: EncodedVideoChunkInit[] = [];
  constructor(readonly init: VideoDecoderInit) {}
  configure(config: VideoDecoderConfig): void {
    this.config = config;
    this.state = 'configured';
  }
  decode(chunk: EncodedVideoChunkInit): void {
    this.chunks.push(chunk);
  }
  close(): void {
    this.state = 'closed';
  }
  emit(frame: VideoFrame): void {
    this.init.output(frame);
  }
}

function harness() {
  const decoders: FakeDecoder[] = [];
  const presented: VideoFrame[] = [];
  const errors: Error[] = [];
  let keyframeRequests = 0;
  let reconfigures = 0;
  let clock = 0;
  const runtime: H264DecoderRuntime = {
    createDecoder: (init) => {
      const decoder = new FakeDecoder(init);
      decoders.push(decoder);
      return decoder;
    },
    now: () => clock,
  };
  const decoder = new H264Decoder(
    {
      onFrame: (frame) => presented.push(frame),
      onError: (err) => errors.push(err),
      onNeedKeyframe: () => keyframeRequests++,
      onReconfigure: () => reconfigures++,
    },
    runtime,
  );
  return {
    decoder,
    decoders,
    presented,
    errors,
    keyframeRequests: () => keyframeRequests,
    reconfigures: () => reconfigures,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

test('SPS geometry parses real portrait, landscape and cropped High-profile parameter sets', () => {
  assert.deepEqual(parseSPSDimensions(SPS_390x844), { width: 390, height: 844 });
  assert.deepEqual(parseSPSDimensions(SPS_844x390), { width: 844, height: 390 });
  assert.deepEqual(parseSPSDimensions(SPS_1080x2340_HIGH), { width: 1080, height: 2340 });
  assert.equal(parseSPSDimensions(SPS_390x844.subarray(0, 6)), null, 'truncated SPS is rejected');
});

test('an access unit is parsed whole: SPS and PPS split out, slices kept in order', () => {
  const unit = parseAccessUnit(annexB(SPS_390x844, PPS_BASELINE, IDR_SLICE));
  assert.deepEqual([...unit.sps!], [...SPS_390x844]);
  assert.deepEqual([...unit.pps!], [...PPS_BASELINE]);
  assert.deepEqual(
    unit.frameNals.map((nal) => [...nal]),
    [[...IDR_SLICE]],
  );
});

test('rotation: a keyframe with new SPS+PPS reconfigures atomically and decodes the IDR at once', () => {
  const h = harness();
  h.decoder.decode(annexB(SPS_390x844, PPS_BASELINE, IDR_SLICE), 1_000, true);
  h.decoder.decode(annexB(P_SLICE), 17_667, false);
  // Same parameter sets on the next keyframe: no reconfigure.
  h.decoder.decode(annexB(SPS_390x844, PPS_BASELINE, IDR_SLICE), 34_334, true);
  assert.equal(h.decoders.length, 1);

  // A lone SPS (pair incomplete) never reconfigures.
  h.decoder.decode(annexB(SPS_844x390, IDR_SLICE), 51_001, true);
  assert.equal(h.decoders.length, 1);

  h.decoder.decode(annexB(SPS_844x390, PPS_BASELINE, IDR_SLICE), 67_668, true);
  assert.equal(h.decoders.length, 2);
  const [first, second] = h.decoders;
  assert.equal(first!.state, 'closed');
  assert.equal(second!.config?.codedWidth, 844);
  assert.equal(second!.config?.codedHeight, 390);
  assert.equal(second!.config?.codec, 'avc1.42c01e');
  assert.deepEqual(
    second!.chunks.map((c) => [c.type, c.timestamp]),
    [['key', 67_668]],
  );
  assert.deepEqual(
    first!.chunks.map((c) => c.timestamp),
    [1_000, 17_667, 34_334, 51_001],
  );
  assert.equal(h.decoder.stats.decoderConfigs, 2);
  assert.equal(h.reconfigures(), 2);
  assert.equal(h.errors.length, 0);
});

test('callbacks from a superseded decoder generation close their frames and are ignored', () => {
  const h = harness();
  h.decoder.decode(annexB(SPS_390x844, PPS_BASELINE, IDR_SLICE), 1_000, true);
  h.decoder.decode(annexB(SPS_844x390, PPS_BASELINE, IDR_SLICE), 2_000, true);
  const [stale, current] = h.decoders;

  const staleFrame = new FakeVideoFrame(390, 844, 1_000);
  stale!.emit(staleFrame);
  stale!.init.error(new DOMException('late failure'));
  assert.equal(staleFrame.closed, true);
  assert.equal(h.presented.length, 0);
  assert.equal(h.errors.length, 0);

  const fresh = new FakeVideoFrame(844, 390, 2_000);
  current!.emit(fresh);
  assert.deepEqual(h.presented, [fresh]);
  assert.equal(h.decoder.stats.decodedFrames, 1);
});

test('decode queue above the cap drops deltas until the next keyframe and asks for one IDR', () => {
  const h = harness();
  h.decoder.decode(annexB(SPS_390x844, PPS_BASELINE, IDR_SLICE), 0, true);
  const active = h.decoders[0]!;
  active.decodeQueueSize = 3;
  h.decoder.decode(annexB(P_SLICE), 1, false);
  active.decodeQueueSize = 0;
  h.decoder.decode(annexB(P_SLICE), 2, false);
  h.decoder.decode(annexB(P_SLICE), 3, false);
  assert.equal(h.keyframeRequests(), 1, 'one request per stall, throttled');
  assert.equal(h.decoder.stats.droppedDeltas, 3);

  h.decoder.decode(annexB(IDR_SLICE), 4, true);
  h.decoder.decode(annexB(P_SLICE), 5, false);
  assert.deepEqual(
    active.chunks.map((c) => c.timestamp),
    [0, 4, 5],
  );
});

test('gateway GOP catch-up deltas bypass the queue cap so the replayed chain decodes whole', () => {
  const h = harness();
  h.decoder.decode(annexB(SPS_390x844, PPS_BASELINE, IDR_SLICE), 0, true, true);
  const active = h.decoders[0]!;
  active.decodeQueueSize = 5;
  h.decoder.decode(annexB(P_SLICE), 1, false, true);
  h.decoder.decode(annexB(P_SLICE), 2, false, true);
  assert.equal(h.keyframeRequests(), 0);
  assert.equal(h.decoder.stats.droppedDeltas, 0);
  h.decoder.decode(annexB(P_SLICE), 3, false);
  assert.equal(h.decoder.stats.droppedDeltas, 1, 'live deltas still respect the cap');
  assert.deepEqual(
    active.chunks.map((c) => c.timestamp),
    [0, 1, 2],
  );
});

test('a decoder error drops the generation; the next SPS+PPS keyframe builds a fresh decoder', () => {
  const h = harness();
  h.decoder.decode(annexB(SPS_390x844, PPS_BASELINE, IDR_SLICE), 0, true);
  h.decoders[0]!.init.error(new DOMException('corrupt slice'));
  assert.equal(h.errors.length, 1);
  assert.equal(h.decoder.stats.decoderErrors, 1);
  assert.equal(h.keyframeRequests(), 1);
  h.decoder.decode(annexB(P_SLICE), 1, false);
  h.decoder.decode(annexB(SPS_390x844, PPS_BASELINE, IDR_SLICE), 2, true);
  assert.equal(h.decoders.length, 2);
  assert.deepEqual(
    h.decoders[1]!.chunks.map((c) => c.timestamp),
    [2],
  );
});

test('binary codec normalizes 0xDF (v1) and 0xDE (v2) frames into one shape', () => {
  const payload = annexB(IDR_SLICE);
  const v1 = decodeStreamFrame(
    encodeStreamFrame({
      keyFrame: true,
      resourceIndex: 6,
      width: 390,
      height: 844,
      timestampMs: 250,
      payload,
    }),
  );
  assert.equal(v1.protocolVersion, 1);
  assert.equal(v1.resourceIndex, 6);
  assert.equal(v1.timestampUs, 250_000);
  assert.deepEqual([...v1.payload], [...payload]);

  const header: StreamFrameV2 = {
    keyFrame: false,
    discontinuity: true,
    geometryTrusted: true,
    captureGen: 9,
    geomGen: 4,
    seq: 0xffff,
    width: 844,
    height: 390,
    capturePtsUs: 9_007_199_254,
    resourceIndex: 7,
    payload,
  };
  const bytes = encodeStreamFrameV2(header);
  const v2 = decodeStreamFrame(new Uint8Array(bytes).buffer);
  assert.equal(v2.protocolVersion, 2);
  assert.equal(v2.keyFrame, false);
  assert.equal(v2.discontinuity, true);
  assert.equal(v2.resourceIndex, 7);
  assert.equal(v2.timestampUs, 9_007_199_254);
  assert.deepEqual(
    [v2.captureGen, v2.geomGen, v2.seq, v2.width, v2.height],
    [9, 4, 0xffff, 844, 390],
  );
  assert.deepEqual([...v2.payload], [...payload]);
  assert.throws(
    () => decodeStreamFrame(new Uint8Array([0xaa, 0, 0]).buffer),
    /expected 0xdf or 0xde/,
  );
});
