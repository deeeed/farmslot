// ADR-081 v2 screen-stream binary envelopes. Single source of truth for the node
// (encode 0xAE), the gateway (decode 0xAE, encode 0xDE) and the browser (decode 0xDE).
// Pure Uint8Array/DataView code so it stays usable from the UI bundle.
//
// Node -> Gateway 0xAE (21 B fixed + keyLen + payload):
//   [0xAE][flags][captureGen:u16][geomGen:u16][seq:u16][w:u16][h:u16][capturePtsUs:u64][keyLen:u8][frameKey][payload]
// Gateway -> Browser 0xDE (24 B fixed + payload):
// flags: bit0 key, bit1 discontinuity, bit2 geometryTrusted, bits3..5 resourceIndex (0xDE only), bit6 catchUp, bit7 focusTier.
//   [0xDE][flags][captureGen:u16][geomGen:u16][seq:u16][w:u16][h:u16][capturePtsUs:u64][payloadLen:u32][payload]
// All integers big-endian. v1 envelopes (0xAF / 0xDF) are unchanged and live elsewhere.

export const NODE_FRAME_V2_MAGIC = 0xae;
export const STREAM_FRAME_V2_MAGIC = 0xde;
export const NODE_FRAME_V2_FIXED_BYTES = 21;
export const STREAM_FRAME_V2_FIXED_BYTES = 24;
/** Highest wire protocol version this build speaks for screen streams. */
export const SCREEN_STREAM_PROTOCOL_VERSION = 2;

export const FRAME_FLAG_KEY = 1 << 0;
export const FRAME_FLAG_DISCONTINUITY = 1 << 1;
export const FRAME_FLAG_GEOMETRY_TRUSTED = 1 << 2;
/** Gateway late-join GOP replay (keyframe + its own deltas): decode in full, never drop. */
export const FRAME_FLAG_CATCH_UP = 1 << 6;
/** The source currently runs the `focus` tier (in-band, so tier changes land with their frames). */
export const FRAME_FLAG_FOCUS_TIER = 1 << 7;
const RESOURCE_INDEX_SHIFT = 3;
const RESOURCE_INDEX_MASK = 0x7;

export interface StreamFrameV2Header {
  keyFrame: boolean;
  discontinuity: boolean;
  geometryTrusted: boolean;
  /** Replayed from the gateway GOP cache for a late joiner (flag bit 6). */
  catchUp?: boolean;
  /** Source encoder runs `focus` (flag bit 7); absent/false means `grid`. */
  focusTier?: boolean;
  captureGen: number;
  geomGen: number;
  seq: number;
  width: number;
  height: number;
  capturePtsUs: number;
}

export interface NodeFrameV2 extends StreamFrameV2Header {
  frameKey: string;
  payload: Uint8Array;
}

export interface StreamFrameV2 extends StreamFrameV2Header {
  resourceIndex: number;
  payload: Uint8Array;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function flagsOf(h: StreamFrameV2Header): number {
  return (
    (h.keyFrame ? FRAME_FLAG_KEY : 0) |
    (h.discontinuity ? FRAME_FLAG_DISCONTINUITY : 0) |
    (h.geometryTrusted ? FRAME_FLAG_GEOMETRY_TRUSTED : 0) |
    (h.catchUp ? FRAME_FLAG_CATCH_UP : 0) |
    (h.focusTier ? FRAME_FLAG_FOCUS_TIER : 0)
  );
}

function writeCommon(view: DataView, magic: number, flags: number, h: StreamFrameV2Header): void {
  view.setUint8(0, magic);
  view.setUint8(1, flags);
  view.setUint16(2, h.captureGen & 0xffff);
  view.setUint16(4, h.geomGen & 0xffff);
  view.setUint16(6, h.seq & 0xffff);
  view.setUint16(8, h.width & 0xffff);
  view.setUint16(10, h.height & 0xffff);
  view.setBigUint64(12, BigInt(Math.max(0, Math.floor(h.capturePtsUs))));
}

function readCommon(view: DataView): StreamFrameV2Header & { flags: number } {
  const flags = view.getUint8(1);
  return {
    flags,
    keyFrame: (flags & FRAME_FLAG_KEY) !== 0,
    discontinuity: (flags & FRAME_FLAG_DISCONTINUITY) !== 0,
    geometryTrusted: (flags & FRAME_FLAG_GEOMETRY_TRUSTED) !== 0,
    catchUp: (flags & FRAME_FLAG_CATCH_UP) !== 0,
    focusTier: (flags & FRAME_FLAG_FOCUS_TIER) !== 0,
    captureGen: view.getUint16(2),
    geomGen: view.getUint16(4),
    seq: view.getUint16(6),
    width: view.getUint16(8),
    height: view.getUint16(10),
    capturePtsUs: Number(view.getBigUint64(12)),
  };
}

export function encodeNodeFrameV2(frame: NodeFrameV2): Uint8Array {
  const key = textEncoder.encode(frame.frameKey);
  if (key.length > 255) throw new Error(`frameKey too long (${key.length} bytes)`);
  const out = new Uint8Array(NODE_FRAME_V2_FIXED_BYTES + key.length + frame.payload.length);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  writeCommon(view, NODE_FRAME_V2_MAGIC, flagsOf(frame), frame);
  view.setUint8(20, key.length);
  out.set(key, NODE_FRAME_V2_FIXED_BYTES);
  out.set(frame.payload, NODE_FRAME_V2_FIXED_BYTES + key.length);
  return out;
}

/** Returns null for a truncated or non-0xAE buffer. The payload aliases `raw`. */
export function decodeNodeFrameV2(raw: Uint8Array): NodeFrameV2 | null {
  if (raw.length < NODE_FRAME_V2_FIXED_BYTES || raw[0] !== NODE_FRAME_V2_MAGIC) return null;
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const keyLen = view.getUint8(20);
  const payloadStart = NODE_FRAME_V2_FIXED_BYTES + keyLen;
  if (raw.length < payloadStart) return null;
  const { flags: _flags, ...header } = readCommon(view);
  return {
    ...header,
    frameKey: textDecoder.decode(raw.subarray(NODE_FRAME_V2_FIXED_BYTES, payloadStart)),
    payload: raw.subarray(payloadStart),
  };
}

export function encodeStreamFrameV2(frame: StreamFrameV2): Uint8Array {
  const out = new Uint8Array(STREAM_FRAME_V2_FIXED_BYTES + frame.payload.length);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  const flags =
    flagsOf(frame) | ((frame.resourceIndex & RESOURCE_INDEX_MASK) << RESOURCE_INDEX_SHIFT);
  writeCommon(view, STREAM_FRAME_V2_MAGIC, flags, frame);
  view.setUint32(20, frame.payload.length);
  out.set(frame.payload, STREAM_FRAME_V2_FIXED_BYTES);
  return out;
}

/** Throws on a truncated or non-0xDE buffer. The payload aliases `raw`. */
export function decodeStreamFrameV2(raw: Uint8Array): StreamFrameV2 {
  if (raw.length < STREAM_FRAME_V2_FIXED_BYTES) {
    throw new Error(`stream frame v2 too short: ${raw.length} bytes`);
  }
  if (raw[0] !== STREAM_FRAME_V2_MAGIC) {
    throw new Error(`stream frame v2 magic 0x${raw[0].toString(16)}, expected 0xde`);
  }
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const payloadLen = view.getUint32(20);
  if (raw.length < STREAM_FRAME_V2_FIXED_BYTES + payloadLen) {
    throw new Error(
      `stream frame v2 truncated: expected ${STREAM_FRAME_V2_FIXED_BYTES + payloadLen}, got ${raw.length}`,
    );
  }
  const { flags, ...header } = readCommon(view);
  return {
    ...header,
    resourceIndex: (flags >> RESOURCE_INDEX_SHIFT) & RESOURCE_INDEX_MASK,
    payload: raw.subarray(STREAM_FRAME_V2_FIXED_BYTES, STREAM_FRAME_V2_FIXED_BYTES + payloadLen),
  };
}

/** Modular 16-bit sequence comparison: true when `next` follows `prev`. */
export function isSeqAfter(next: number, prev: number): boolean {
  const delta = (next - prev) & 0xffff;
  return delta !== 0 && delta < 0x8000;
}
