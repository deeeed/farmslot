// Incremental parser for the scrcpy v3.1 forward-tunnel video socket (ADR-081 §3.3):
//   dummy byte 0x00 | 64 B device name | 12 B codec meta (codec_id, width, height; u32 BE)
//   then packets [8 B pts+flags (bit63 config, bit62 key)][4 B size][payload].
// Pure: no I/O. `createScrcpyFrameAssembler` turns packets into self-contained frames.

import { findSpsDimensions } from './scrcpy-sps.js';

export const SCRCPY_MAX_PACKET_BYTES = 8 * 1024 * 1024;
/** `h264` as the u32 BE codec id scrcpy writes in the codec meta. */
export const SCRCPY_CODEC_ID_H264 = 0x68_32_36_34;
const DEVICE_NAME_BYTES = 64;
const CODEC_META_BYTES = 12;
const PACKET_HEADER_BYTES = 12;
const FLAG_CONFIG = 0x8000_0000;
const FLAG_KEY_FRAME = 0x4000_0000;
const PTS_HIGH_MASK = 0x3fff_ffff;

export interface ScrcpyPreamble {
  deviceName: string;
  codecId: number;
  width: number;
  height: number;
}

export interface ScrcpyPacket {
  config: boolean;
  keyFrame: boolean;
  /** Device PTS in µs (0 for config packets). */
  ptsUs: number;
  payload: Uint8Array;
}

export interface ScrcpyStreamParserHandlers {
  onPreamble(preamble: ScrcpyPreamble): void;
  onPacket(packet: ScrcpyPacket): void;
}

export interface ScrcpyStreamParser {
  /** Feeds one socket chunk; throws on a protocol violation (the session must restart). */
  push(chunk: Uint8Array): void;
  readonly preambleParsed: boolean;
}

type Stage = 'dummy' | 'device-name' | 'codec-meta' | 'packet-header' | 'payload';

export function createScrcpyStreamParser(
  handlers: ScrcpyStreamParserHandlers,
  maxPacketBytes = SCRCPY_MAX_PACKET_BYTES,
): ScrcpyStreamParser {
  let stage: Stage = 'dummy';
  let target = Buffer.alloc(1);
  let filled = 0;
  let deviceName = '';
  let header = { config: false, keyFrame: false, ptsUs: 0 };

  const expect = (next: Stage, bytes: number): void => {
    stage = next;
    target = next === 'payload' ? Buffer.allocUnsafe(bytes) : Buffer.alloc(bytes);
    filled = 0;
  };

  const readPacketHeader = (buf: Buffer): void => {
    const high = buf.readUInt32BE(0);
    const size = buf.readUInt32BE(8);
    if (size === 0 || size > maxPacketBytes) {
      throw new Error(`scrcpy packet size ${size} outside 1..${maxPacketBytes}`);
    }
    header = {
      config: (high & FLAG_CONFIG) !== 0,
      keyFrame: (high & FLAG_KEY_FRAME) !== 0,
      ptsUs: (high & PTS_HIGH_MASK) * 2 ** 32 + buf.readUInt32BE(4),
    };
    expect('payload', size);
  };

  const complete = (): void => {
    const buf = target;
    switch (stage) {
      case 'dummy':
        if (buf[0] !== 0) throw new Error(`scrcpy dummy byte was ${buf[0]}, expected 0`);
        return expect('device-name', DEVICE_NAME_BYTES);
      case 'device-name': {
        const end = buf.indexOf(0);
        deviceName = buf.toString('utf8', 0, end === -1 ? buf.length : end);
        return expect('codec-meta', CODEC_META_BYTES);
      }
      case 'codec-meta': {
        const codecId = buf.readUInt32BE(0);
        if (codecId !== SCRCPY_CODEC_ID_H264) {
          throw new Error(`scrcpy codec id 0x${codecId.toString(16)} is not h264`);
        }
        expect('packet-header', PACKET_HEADER_BYTES);
        handlers.onPreamble({
          deviceName,
          codecId,
          width: buf.readUInt32BE(4),
          height: buf.readUInt32BE(8),
        });
        return;
      }
      case 'packet-header':
        return readPacketHeader(buf);
      case 'payload':
        expect('packet-header', PACKET_HEADER_BYTES);
        handlers.onPacket({ ...header, payload: buf });
    }
  };

  return {
    get preambleParsed() {
      return stage === 'packet-header' || stage === 'payload';
    },
    push(chunk: Uint8Array): void {
      let offset = 0;
      while (offset < chunk.length) {
        const take = Math.min(target.length - filled, chunk.length - offset);
        target.set(chunk.subarray(offset, offset + take), filled);
        filled += take;
        offset += take;
        if (filled === target.length) complete();
      }
    },
  };
}

export interface AssembledFrame {
  /** Annex B; keyframes carry the cached config (SPS+PPS) in front of the IDR. */
  payload: Uint8Array;
  keyFrame: boolean;
  ptsUs: number;
  width: number;
  height: number;
  geomGen: number;
}

export interface ScrcpyFrameAssembler {
  /** Returns the frame to emit, or null (config packets, deltas before the first keyframe). */
  push(packet: ScrcpyPacket): AssembledFrame | null;
  readonly width: number;
  readonly height: number;
  readonly geomGen: number;
}

/**
 * Caches the latest config packet, prepends it to every keyframe and tracks coded
 * dimensions from every SPS. `geomGen` starts at `initialGeomGen` and bumps (u16 wrap)
 * whenever a config packet changes the dimensions (rotation).
 */
export function createScrcpyFrameAssembler(
  initial: { width: number; height: number },
  initialGeomGen: number,
): ScrcpyFrameAssembler {
  let width = initial.width;
  let height = initial.height;
  let geomGen = initialGeomGen & 0xffff;
  let config: Uint8Array | null = null;
  let sawKeyFrame = false;

  const acceptConfig = (payload: Uint8Array): void => {
    config = payload;
    const dims = findSpsDimensions(payload);
    if (!dims || (dims.width === width && dims.height === height)) return;
    width = dims.width;
    height = dims.height;
    geomGen = (geomGen + 1) & 0xffff;
  };

  return {
    get width() {
      return width;
    },
    get height() {
      return height;
    },
    get geomGen() {
      return geomGen;
    },
    push(packet: ScrcpyPacket): AssembledFrame | null {
      if (packet.config) {
        acceptConfig(packet.payload);
        return null;
      }
      if (packet.keyFrame && config) sawKeyFrame = true;
      if (!sawKeyFrame) return null;
      const payload =
        packet.keyFrame && config ? Buffer.concat([config, packet.payload]) : packet.payload;
      return {
        payload,
        keyFrame: packet.keyFrame,
        ptsUs: packet.ptsUs,
        width,
        height,
        geomGen,
      };
    },
  };
}
