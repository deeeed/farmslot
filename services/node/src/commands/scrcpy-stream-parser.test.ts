import assert from 'node:assert/strict';
import { test } from 'node:test';

import { findSpsDimensions } from './scrcpy-sps.js';
import {
  createScrcpyFrameAssembler,
  createScrcpyStreamParser,
  SCRCPY_CODEC_ID_H264,
  SCRCPY_MAX_PACKET_BYTES,
  type ScrcpyPacket,
  type ScrcpyPreamble,
} from './scrcpy-stream-parser.js';

// --- byte fixtures ---------------------------------------------------------

class BitWriter {
  private bits: number[] = [];
  u(count: number, value: number): this {
    for (let i = count - 1; i >= 0; i--) this.bits.push(Math.floor(value / 2 ** i) % 2);
    return this;
  }
  ue(value: number): this {
    const code = value + 1;
    const length = Math.floor(Math.log2(code));
    return this.u(length, 0).u(length + 1, code);
  }
  /** RBSP trailing bits, then emulation prevention (00 00 0x -> 00 00 03 0x). */
  rbsp(): Uint8Array {
    this.bits.push(1);
    while (this.bits.length % 8) this.bits.push(0);
    const raw: number[] = [];
    for (let i = 0; i < this.bits.length; i += 8) {
      raw.push(this.bits.slice(i, i + 8).reduce((acc, bit) => acc * 2 + bit, 0));
    }
    const out: number[] = [];
    let zeros = 0;
    for (const byte of raw) {
      if (zeros >= 2 && byte <= 3) {
        out.push(3);
        zeros = 0;
      }
      out.push(byte);
      zeros = byte === 0 ? zeros + 1 : 0;
    }
    return Uint8Array.from(out);
  }
}

/** Annex B SPS (4-byte start code) for a progressive 4:2:0 stream of the given size. */
function spsNal(width: number, height: number, profileIdc = 66, level = 31): Uint8Array {
  const widthMbs = Math.ceil(width / 16);
  const heightMbs = Math.ceil(height / 16);
  const w = new BitWriter().u(8, profileIdc).u(8, 0).u(8, level).ue(0);
  if (profileIdc === 100) w.ue(1).ue(0).ue(0).u(1, 0).u(1, 0);
  w.ue(0)
    .ue(2)
    .ue(1)
    .u(1, 0)
    .ue(widthMbs - 1)
    .ue(heightMbs - 1)
    .u(1, 1)
    .u(1, 1);
  const cropRight = (widthMbs * 16 - width) / 2;
  const cropBottom = (heightMbs * 16 - height) / 2;
  if (cropRight || cropBottom) w.u(1, 1).ue(0).ue(cropRight).ue(0).ue(cropBottom);
  else w.u(1, 0);
  w.u(1, 0); // vui_parameters_present_flag
  return Buffer.concat([Buffer.from([0, 0, 0, 1, 0x67]), w.rbsp()]);
}

const PPS = Buffer.from([0, 0, 0, 1, 0x68, 0xce, 0x38, 0x80]);
const IDR = Buffer.from([0, 0, 0, 1, 0x65, 0x88, 0x84, 0x00, 0x33]);
const DELTA = Buffer.from([0, 0, 0, 1, 0x41, 0x9a, 0x02]);

function configPayload(width: number, height: number, profileIdc?: number): Buffer {
  return Buffer.concat([spsNal(width, height, profileIdc), PPS]);
}

function preambleBytes(name: string, width: number, height: number): Buffer {
  const meta = Buffer.alloc(12);
  meta.writeUInt32BE(SCRCPY_CODEC_ID_H264, 0);
  meta.writeUInt32BE(width, 4);
  meta.writeUInt32BE(height, 8);
  const deviceName = Buffer.alloc(64);
  deviceName.write(name, 'utf8');
  return Buffer.concat([Buffer.from([0]), deviceName, meta]);
}

function packetBytes(
  payload: Uint8Array,
  opts: { config?: boolean; key?: boolean; ptsUs?: number },
): Buffer {
  const header = Buffer.alloc(12);
  let flags = 0n;
  if (opts.config) flags |= 1n << 63n;
  if (opts.key) flags |= 1n << 62n;
  header.writeBigUInt64BE(flags | BigInt(opts.ptsUs ?? 0), 0);
  header.writeUInt32BE(payload.length, 8);
  return Buffer.concat([header, payload]);
}

function collect(maxPacketBytes?: number) {
  const preambles: ScrcpyPreamble[] = [];
  const packets: ScrcpyPacket[] = [];
  const parser = createScrcpyStreamParser(
    { onPreamble: (p) => preambles.push(p), onPacket: (p) => packets.push(p) },
    maxPacketBytes,
  );
  return { parser, preambles, packets };
}

// --- tests -----------------------------------------------------------------

test('preamble and packets split across arbitrary chunk boundaries parse identically', () => {
  const stream = Buffer.concat([
    preambleBytes('Pixel_emu', 720, 1280),
    packetBytes(configPayload(720, 1280), { config: true }),
    packetBytes(IDR, { key: true, ptsUs: 2 ** 40 + 7 }),
    packetBytes(DELTA, { ptsUs: 2 ** 40 + 16_673 }),
  ]);
  const { parser, preambles, packets } = collect();
  for (const byte of stream) {
    parser.push(Uint8Array.of(byte));
    if (preambles.length === 0) assert.equal(parser.preambleParsed, false);
  }
  assert.deepEqual(preambles, [
    { deviceName: 'Pixel_emu', codecId: SCRCPY_CODEC_ID_H264, width: 720, height: 1280 },
  ]);
  assert.deepEqual(
    packets.map((p) => [p.config, p.keyFrame, p.ptsUs, Buffer.from(p.payload).toString('hex')]),
    [
      [true, false, 0, configPayload(720, 1280).toString('hex')],
      [false, true, 2 ** 40 + 7, IDR.toString('hex')],
      [false, false, 2 ** 40 + 16_673, DELTA.toString('hex')],
    ],
  );
  // Same result in one chunk.
  const whole = collect();
  whole.parser.push(stream);
  assert.equal(whole.packets.length, 3);
});

test('assembler prepends the cached config to every keyframe and drops deltas before the first one', () => {
  const assembler = createScrcpyFrameAssembler({ width: 720, height: 1280 }, 5);
  const config = configPayload(720, 1280);
  assert.equal(assembler.push({ config: false, keyFrame: false, ptsUs: 1, payload: DELTA }), null);
  assert.equal(assembler.push({ config: true, keyFrame: false, ptsUs: 0, payload: config }), null);
  const key = assembler.push({ config: false, keyFrame: true, ptsUs: 10, payload: IDR });
  assert.ok(key);
  assert.deepEqual(Buffer.from(key.payload), Buffer.concat([config, IDR]));
  assert.deepEqual([key.keyFrame, key.width, key.height, key.geomGen], [true, 720, 1280, 5]);
  const delta = assembler.push({ config: false, keyFrame: false, ptsUs: 20, payload: DELTA });
  assert.deepEqual(Buffer.from(delta?.payload ?? []), DELTA);
  const key2 = assembler.push({ config: false, keyFrame: true, ptsUs: 30, payload: IDR });
  assert.deepEqual(Buffer.from(key2?.payload ?? []), Buffer.concat([config, IDR]));
});

test('rotation: a config packet with new SPS dimensions bumps geomGen; same dims do not', () => {
  const assembler = createScrcpyFrameAssembler({ width: 720, height: 1280 }, 0xffff);
  assembler.push({ config: true, keyFrame: false, ptsUs: 0, payload: configPayload(720, 1280) });
  assert.equal(assembler.geomGen, 0xffff);
  const rotated = configPayload(1280, 720, 100);
  assembler.push({ config: true, keyFrame: false, ptsUs: 0, payload: rotated });
  const key = assembler.push({ config: false, keyFrame: true, ptsUs: 5, payload: IDR });
  assert.deepEqual([key?.width, key?.height, key?.geomGen], [1280, 720, 0]);
  assert.deepEqual(Buffer.from(key?.payload ?? []), Buffer.concat([rotated, IDR]));
  assembler.push({ config: true, keyFrame: false, ptsUs: 0, payload: rotated });
  assert.equal(assembler.geomGen, 0);
});

test('SPS parser applies frame cropping and handles high profile + emulation prevention', () => {
  assert.deepEqual(findSpsDimensions(configPayload(1080, 2400)), { width: 1080, height: 2400 });
  assert.deepEqual(findSpsDimensions(configPayload(1080, 1918, 100)), {
    width: 1080,
    height: 1918,
  });
  assert.deepEqual(findSpsDimensions(configPayload(64, 64)), { width: 64, height: 64 });
  assert.equal(findSpsDimensions(PPS), null);
  // profile 0 + constraint 0 + level 1 starts the RBSP with 00 00 01 -> escaped 00 00 03 01.
  const escaped = Buffer.concat([spsNal(1280, 720, 0, 1), PPS]);
  assert.ok(escaped.includes(Buffer.from([0, 0, 3])));
  assert.deepEqual(findSpsDimensions(escaped), { width: 1280, height: 720 });
});

test('oversize, empty and malformed streams are rejected', () => {
  const oversize = collect();
  oversize.parser.push(preambleBytes('x', 2, 2));
  const header = Buffer.alloc(12);
  header.writeUInt32BE(SCRCPY_MAX_PACKET_BYTES + 1, 8);
  assert.throws(() => oversize.parser.push(header), /packet size 8388609 outside 1\.\.8388608/);

  const small = collect(4);
  small.parser.push(preambleBytes('x', 2, 2));
  assert.throws(() => small.parser.push(packetBytes(IDR, { key: true })), /outside 1\.\.4/);

  const empty = collect();
  empty.parser.push(preambleBytes('x', 2, 2));
  assert.throws(() => empty.parser.push(Buffer.alloc(12)), /packet size 0/);

  assert.throws(() => collect().parser.push(Uint8Array.of(1)), /dummy byte was 1/);
  const badCodec = preambleBytes('x', 2, 2);
  badCodec.writeUInt32BE(0x68_32_36_35, 65);
  assert.throws(() => collect().parser.push(badCodec), /codec id 0x68323635 is not h264/);
});
