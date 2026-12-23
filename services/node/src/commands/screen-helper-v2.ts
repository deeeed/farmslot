// screen-helper-v2.ts — capture-helper framed stream protocol (pure codec).
// v2: `stream --framed --protocol-version 2`, JSON stdin commands, 18 B stdout header.
// v1 fallback (helper without `hello`): `+selector` stdin lines, 6 B stdout header.
// See packages/capture-helper/docs/protocol.md.

import { SCREEN_STREAM_TIER_PROFILES, type ScreenStreamTier } from '@farmslot/protocol';

import type { TargetSelector } from './screen-types.js';

export const FRAMED_V1_HEADER_BYTES = 6;
export const FRAMED_V2_HEADER_BYTES = 18;
export const HELPER_HELLO_TIMEOUT_MS = 1_500;

const FLAG_KEY = 1;
const FLAG_DISCONTINUITY = 2;
const FLAG_GEOMETRY_TRUSTED = 4;

export function helperSpawnArgs(version: 1 | 2): string[] {
  if (version === 2) return ['stream', '--framed', '--protocol-version', '2'];
  const grid = SCREEN_STREAM_TIER_PROFILES.grid;
  return [
    'stream',
    '--framed',
    '--max-fps',
    String(grid.maxFps),
    '--max-size',
    String(grid.maxSize),
  ];
}

export interface HelperFrame {
  windowIndex: number;
  keyFrame: boolean;
  discontinuity: boolean;
  geometryTrusted: boolean;
  /** v2 only (0 for v1 frames). */
  captureGen: number;
  geomGen: number;
  ptsUs: number;
  payload: Uint8Array;
}

/** Splits complete framed records off `buffer`; `rest` holds the incomplete tail. */
export function parseHelperFrames(
  buffer: Buffer,
  version: 1 | 2,
): { frames: HelperFrame[]; rest: Buffer } {
  const headerBytes = version === 2 ? FRAMED_V2_HEADER_BYTES : FRAMED_V1_HEADER_BYTES;
  const frames: HelperFrame[] = [];
  let offset = 0;
  while (buffer.length - offset >= headerBytes) {
    const payloadLen = buffer.readUInt32BE(offset);
    const total = headerBytes + payloadLen;
    if (buffer.length - offset < total) break;
    const flags = buffer[offset + 4];
    const v2 = version === 2;
    frames.push({
      windowIndex: buffer[offset + 5],
      keyFrame: (flags & FLAG_KEY) !== 0,
      discontinuity: v2 && (flags & FLAG_DISCONTINUITY) !== 0,
      geometryTrusted: v2 && (flags & FLAG_GEOMETRY_TRUSTED) !== 0,
      captureGen: v2 ? buffer.readUInt16BE(offset + 6) : 0,
      geomGen: v2 ? buffer.readUInt16BE(offset + 8) : 0,
      ptsUs: v2 ? Number(buffer.readBigUInt64BE(offset + 10)) : 0,
      // Copy out: the parse buffer is reused for the next chunk.
      payload: new Uint8Array(buffer.subarray(offset + headerBytes, offset + total)),
    });
    offset += total;
  }
  return { frames, rest: offset === 0 ? buffer : buffer.subarray(offset) };
}

// --- stdin commands ---

export function v1AddCommand(selector: TargetSelector): string {
  if (selector.pid != null) return `+pid ${selector.pid}\n`;
  if (selector.appName) return `+match ${selector.appName}\t${selector.windowName ?? ''}\n`;
  return `+name ${selector.windowName ?? ''}\n`;
}

export function v1RemoveCommand(index: number): string {
  return `-${index}\n`;
}

function profileFields(tier: ScreenStreamTier) {
  const profile = SCREEN_STREAM_TIER_PROFILES[tier];
  return { fps: profile.maxFps, size: profile.maxSize, bitrate: profile.bitrateBps };
}

export function v2AddCommand(
  selector: TargetSelector,
  generation: number,
  tier: ScreenStreamTier,
): string {
  const select =
    selector.pid != null
      ? { pid: selector.pid }
      : {
          title: selector.windowName ?? '',
          ...(selector.appName ? { appName: selector.appName } : {}),
        };
  return `${JSON.stringify({
    cmd: 'add',
    targetId: selector.targetId,
    generation,
    ...profileFields(tier),
    cropMode: selector.udid ? 'content' : 'none',
    select,
    ...(selector.udid ? { udid: selector.udid } : {}),
  })}\n`;
}

export function v2ReconfigureCommand(
  index: number,
  generation: number,
  tier: ScreenStreamTier,
): string {
  return `${JSON.stringify({ cmd: 'reconfigure', index, generation, ...profileFields(tier) })}\n`;
}

export function v2SlotCommand(cmd: 'idr' | 'remove', index: number, generation: number): string {
  return `${JSON.stringify({ cmd, index, generation })}\n`;
}

// --- stderr events ---

export interface HelperGeometry {
  index: number;
  generation: number | null;
  width: number;
  height: number;
  geomGen: number | null;
  geometryTrusted: boolean | null;
  untrustedReason?: string;
}

export type HelperEvent =
  | { type: 'hello'; protocolVersion: number }
  | ({ type: 'added' } & HelperGeometry)
  | ({ type: 'reconfigured' } & HelperGeometry)
  | ({ type: 'geometry' } & HelperGeometry)
  | { type: 'add_failed'; generation: number | null; error: string }
  | { type: 'reconfigure_failed'; index: number; generation: number | null; error: string }
  | { type: 'removed'; index: number; generation: number | null }
  | { type: 'error'; code: string; message: string }
  | { type: 'log'; text: string };

function numberField(record: Record<string, unknown>, key: string): number | null {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function geometryOf(record: Record<string, unknown>): HelperGeometry | null {
  const index = numberField(record, 'index');
  if (index === null) return null;
  const trusted = record.geometryTrusted;
  const reason = record.untrustedReason;
  return {
    index,
    generation: numberField(record, 'generation'),
    width: numberField(record, 'width') ?? 0,
    height: numberField(record, 'height') ?? 0,
    geomGen: numberField(record, 'geomGen'),
    geometryTrusted: typeof trusted === 'boolean' ? trusted : null,
    ...(typeof reason === 'string' && reason ? { untrustedReason: reason } : {}),
  };
}

function parseJsonRecord(line: string): Record<string, unknown> | null {
  if (!line.startsWith('{')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    // Non-JSON diagnostics are still logged verbatim by the caller.
    return null;
  }
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
    ? Object.fromEntries(Object.entries(parsed))
    : null;
}

export function parseHelperEvent(line: string): HelperEvent {
  const record = parseJsonRecord(line.trim());
  if (!record) return { type: 'log', text: line };
  const type = record.type;
  const error = typeof record.error === 'string' ? record.error : `${String(type)} without error`;
  if (type === 'error' && typeof record.code === 'string') {
    const message = typeof record.message === 'string' ? record.message : record.code;
    return { type, code: record.code, message };
  }
  if (type === 'hello') {
    return { type, protocolVersion: numberField(record, 'protocolVersion') ?? 0 };
  }
  if (type === 'add_failed') {
    return { type, generation: numberField(record, 'generation'), error };
  }
  if (type === 'added' || type === 'reconfigured' || type === 'geometry') {
    const geometry = geometryOf(record);
    if (geometry) return { type, ...geometry };
  }
  if (type === 'reconfigure_failed' || type === 'removed') {
    const index = numberField(record, 'index');
    const generation = numberField(record, 'generation');
    if (index !== null) {
      return type === 'removed' ? { type, index, generation } : { type, index, generation, error };
    }
  }
  const msg = typeof record.msg === 'string' ? record.msg : line;
  return { type: 'log', text: `[${String(type)}] ${msg}` };
}
