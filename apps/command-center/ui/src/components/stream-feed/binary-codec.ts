// Binary frame codec for the stream feed WS transport. Both gateway envelopes decode into one
// normalized frame:
//   v1 0xDF (14 B): [0xDF][flags: bit0 key, bits1..3 resIdx][w:u16][h:u16][tsMs:u32][len:u32][payload]
//   v2 0xDE (24 B): ADR-081 envelope, decoded by the shared `@farmslot/protocol` codec.

import { decodeStreamFrameV2, STREAM_FRAME_V2_MAGIC } from '@farmslot/protocol';

const MAGIC = 0xdf;
const HEADER_SIZE = 14;

export interface StreamBinaryFrame {
  protocolVersion: 1 | 2;
  keyFrame: boolean;
  discontinuity: boolean;
  /** Gateway GOP replay for a late joiner (v2 flag bit 6). */
  catchUp: boolean;
  resourceIndex: number; // 0-7
  width: number;
  height: number;
  /** Decoder timestamp in µs: v2 capture pts, v1 gateway millisecond offset × 1000. */
  timestampUs: number;
  captureGen: number;
  geomGen: number;
  /** Always false for v1: without a verified crop, no input may be mapped. */
  geometryTrusted: boolean;
  seq: number;
  payload: Uint8Array;
}

export interface LegacyStreamFrame {
  keyFrame: boolean;
  resourceIndex: number;
  width: number;
  height: number;
  timestampMs: number;
  payload: Uint8Array;
}

export function encodeStreamFrame(frame: LegacyStreamFrame): ArrayBuffer {
  const buf = new ArrayBuffer(HEADER_SIZE + frame.payload.length);
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);

  view.setUint8(0, MAGIC);
  view.setUint8(1, (frame.keyFrame ? 1 : 0) | ((frame.resourceIndex & 0x7) << 1));
  view.setUint16(2, frame.width, false); // big-endian
  view.setUint16(4, frame.height, false);
  view.setUint32(6, frame.timestampMs, false);
  view.setUint32(10, frame.payload.length, false);
  bytes.set(frame.payload, HEADER_SIZE);

  return buf;
}

function decodeLegacyFrame(buffer: ArrayBuffer): StreamBinaryFrame {
  if (buffer.byteLength < HEADER_SIZE) {
    throw new Error(`Stream frame too short: ${buffer.byteLength} bytes`);
  }
  const view = new DataView(buffer);
  const flags = view.getUint8(1);
  const payloadLen = view.getUint32(10, false);
  if (buffer.byteLength < HEADER_SIZE + payloadLen) {
    throw new Error(
      `Frame truncated: expected ${HEADER_SIZE + payloadLen}, got ${buffer.byteLength}`,
    );
  }
  return {
    protocolVersion: 1,
    keyFrame: (flags & 1) !== 0,
    discontinuity: false,
    catchUp: false,
    resourceIndex: (flags >> 1) & 0x7,
    width: view.getUint16(2, false),
    height: view.getUint16(4, false),
    timestampUs: view.getUint32(6, false) * 1000,
    captureGen: 0,
    geomGen: 0,
    geometryTrusted: false,
    seq: 0,
    payload: new Uint8Array(buffer, HEADER_SIZE, payloadLen),
  };
}

export function decodeStreamFrame(buffer: ArrayBuffer): StreamBinaryFrame {
  const magic = buffer.byteLength > 0 ? new DataView(buffer).getUint8(0) : -1;
  if (magic === MAGIC) return decodeLegacyFrame(buffer);
  if (magic !== STREAM_FRAME_V2_MAGIC) {
    throw new Error(`Invalid magic byte: 0x${magic.toString(16)}, expected 0xdf or 0xde`);
  }
  const frame = decodeStreamFrameV2(new Uint8Array(buffer));
  return {
    protocolVersion: 2,
    keyFrame: frame.keyFrame,
    discontinuity: frame.discontinuity,
    catchUp: frame.catchUp === true,
    resourceIndex: frame.resourceIndex,
    width: frame.width,
    height: frame.height,
    timestampUs: frame.capturePtsUs,
    captureGen: frame.captureGen,
    geomGen: frame.geomGen,
    geometryTrusted: frame.geometryTrusted,
    seq: frame.seq,
    payload: frame.payload,
  };
}
