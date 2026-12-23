import { type FileHandle, open } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { inflate } from 'node:zlib';

import { isRecord } from '@farmslot/protocol';

import { shellQuote } from '../core/tmux.js';
import { readLocalCommand } from '../host-services/read-command.js';

const FFPROBE_TIMEOUT_MS = 15_000;
const MAX_MOOV_BYTES = 64 * 1024 * 1024;

export interface MediaProbe {
  readable: boolean;
  durationMs?: number;
  detail?: string;
}

const unreadable = (detail: string): MediaProbe => ({ readable: false, detail });

async function readAt(file: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await file.read(buffer, 0, length, position);
  return buffer.subarray(0, bytesRead);
}

const inflateAsync = promisify(inflate);
const MAX_PIXEL_BYTES = 512 * 1024 * 1024;

/** Allowed bit depths and samples per pixel for each PNG color type. */
const PNG_COLOR_TYPES = new Map([
  [0, { depths: [1, 2, 4, 8, 16], samples: 1 }],
  [2, { depths: [8, 16], samples: 3 }],
  [3, { depths: [1, 2, 4, 8], samples: 1 }],
  [4, { depths: [8, 16], samples: 2 }],
  [6, { depths: [8, 16], samples: 4 }],
]);
/** Start column, start row, column step and row step of each Adam7 pass. */
const ADAM7_PASSES = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
];

/** Decompressed size the header promises, or null for a header no PNG may have. */
function pngPixelBytes(bytes: Buffer): number | null {
  if (bytes.length < 33 || bytes.readUInt32BE(8) !== 13) return null;
  if (bytes.toString('latin1', 12, 16) !== 'IHDR') return null;
  const [width, height] = [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
  const [depth, colorType, compression, filter, interlace] = bytes.subarray(24, 29);
  const color = PNG_COLOR_TYPES.get(colorType);
  if (!color?.depths.includes(depth) || width === 0 || height === 0) return null;
  if (compression !== 0 || filter !== 0 || interlace > 1) return null;
  let total = 0;
  for (const [x, y, dx, dy] of interlace ? ADAM7_PASSES : [[0, 0, 1, 1]]) {
    const columns = Math.ceil((width - x) / dx);
    const rows = Math.ceil((height - y) / dy);
    // A small image leaves some passes empty; every other row starts with a filter byte.
    if (columns > 0 && rows > 0)
      total += rows * (1 + Math.ceil((columns * color.samples * depth) / 8));
  }
  return total;
}

/** Decompresses the pixels, whose checksum and length damaged data cannot match. */
async function pngIsWhole(bytes: Buffer): Promise<boolean> {
  const expected = pngPixelBytes(bytes);
  if (expected === null || expected > MAX_PIXEL_BYTES) return false;
  const pixels: Buffer[] = [];
  let offset = 8;
  let ended = false;
  while (!ended && offset + 12 <= bytes.length) {
    const end = offset + 12 + bytes.readUInt32BE(offset);
    if (end > bytes.length) return false;
    const type = bytes.toString('latin1', offset + 4, offset + 8);
    if (type === 'IDAT') pixels.push(bytes.subarray(offset + 8, end - 4));
    ended = type === 'IEND';
    offset = end;
  }
  if (!ended) return false;
  try {
    const raw = await inflateAsync(Buffer.concat(pixels), { maxOutputLength: expected });
    return raw.length === expected;
  } catch {
    // zlib refuses damaged or oversized data; that is the answer this check is after.
    return false;
  }
}

/** Follows the segments, so the end marker of an embedded thumbnail is not taken for the image's. */
function jpegIsWhole(bytes: Buffer): boolean {
  let offset = 2;
  let sawPixels = false;
  while (offset + 2 <= bytes.length) {
    if (bytes[offset] !== 0xff) return false;
    const marker = bytes[offset + 1];
    if (marker === 0xd9) return sawPixels;
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    if (offset + 4 > bytes.length) return false;
    offset += 2 + bytes.readUInt16BE(offset + 2);
    if (marker !== 0xda) continue;
    const start = offset;
    // Pixel data runs to the next marker; 0xff00 and the restart markers belong to it.
    while (offset + 1 < bytes.length) {
      const next = bytes[offset + 1];
      if (bytes[offset] === 0xff && next !== 0 && !(next >= 0xd0 && next <= 0xd7)) break;
      offset += 1;
    }
    sawPixels ||= offset > start;
  }
  return false;
}

function webpIsWhole(bytes: Buffer): boolean {
  const end = bytes.readUInt32LE(4) + 8;
  if (end > bytes.length) return false;
  let sawPixels = false;
  let offset = 12;
  while (offset + 8 <= end) {
    const size = bytes.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (body + size > end) return false;
    const type = bytes.toString('latin1', offset, offset + 4);
    if (type === 'VP8 ') sawPixels ||= size > 10 && bytes.readUIntBE(body + 3, 3) === 0x9d012a;
    else if (type === 'VP8L') sawPixels ||= size > 5 && bytes[body] === 0x2f;
    else if (type === 'ANMF') sawPixels ||= size > 24;
    offset = body + size + (size % 2);
  }
  return sawPixels;
}

/** Checks the container by its own signature, since capture tools often misname the extension. */
export async function probeImageBytes(bytes: Buffer): Promise<MediaProbe> {
  if (bytes.length === 0) return unreadable('zero-byte image');
  const ascii = (start: number, end: number) => bytes.toString('latin1', start, end);
  let whole: boolean;
  if (ascii(0, 8) === '\x89PNG\r\n\x1a\n') whole = await pngIsWhole(bytes);
  else if (bytes[0] === 0xff && bytes[1] === 0xd8) whole = jpegIsWhole(bytes);
  else if (/^GIF8[79]a$/.test(ascii(0, 6))) whole = bytes.includes(0x3b, 13);
  else if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') whole = webpIsWhole(bytes);
  else whole = /^\ufeff?\s*<[^]*<\/svg\s*>\s*(?:<!--[^]*-->\s*)?$/i.test(bytes.toString('utf8'));
  return whole ? { readable: true } : unreadable('corrupt or truncated image');
}

interface Mp4Box {
  type: string;
  body: number;
  end: number;
}

function boxHeader(header: Buffer, offset: number, limit: number): Mp4Box | null {
  if (header.length < 8) return null;
  let size = header.readUInt32BE(0);
  let headerSize = 8;
  if (size === 1) {
    if (header.length < 16) return null;
    size = Number(header.readBigUInt64BE(8));
    headerSize = 16;
  } else if (size === 0) size = limit - offset;
  const end = offset + size;
  if (size < headerSize || end > limit) return null;
  return { type: header.toString('latin1', 4, 8), body: offset + headerSize, end };
}

/** Seconds are `duration / timescale`; a fragmented file records zero, which is unknown. */
function mvhdDurationMs(moov: Buffer): number | undefined {
  let offset = 0;
  while (offset < moov.length) {
    const box = boxHeader(moov.subarray(offset, offset + 16), offset, moov.length);
    if (!box) return undefined;
    if (box.type === 'mvhd') {
      const body = moov.subarray(box.body, box.end);
      const wide = body[0] === 1;
      if (body.length < (wide ? 32 : 20)) return undefined;
      const timescale = body.readUInt32BE(wide ? 20 : 12);
      const duration = wide ? Number(body.readBigUInt64BE(24)) : body.readUInt32BE(16);
      return timescale > 0 && duration > 0 ? (duration / timescale) * 1000 : undefined;
    }
    offset = box.end;
  }
  return undefined;
}

/** Walks the top-level boxes, so a file cut off after its `moov` box still reads as truncated. */
async function probeMp4Boxes(file: FileHandle, size: number): Promise<MediaProbe> {
  let offset = 0;
  let moov: Mp4Box | undefined;
  let hasFrames = false;
  while (offset < size) {
    const box = boxHeader(await readAt(file, offset, 16), offset, size);
    if (!box) return unreadable('truncated or corrupt MP4');
    if (box.type === 'moov') moov = box;
    if (box.type === 'mdat' && box.end > box.body) hasFrames = true;
    offset = box.end;
  }
  if (!moov || moov.end - moov.body > MAX_MOOV_BYTES)
    return unreadable('MP4 has no usable moov box');
  const header = await readAt(file, moov.body, moov.end - moov.body);
  // A recording cut right after its header still states a length, but holds no frames.
  if (!hasFrames || !header.includes('vide', 0, 'latin1'))
    return unreadable('MP4 has no video frames');
  const durationMs = mvhdDurationMs(header);
  return { readable: true, ...(durationMs === undefined ? {} : { durationMs }) };
}

/** ffprobe's JSON, a media fault, or null when ffprobe is missing or gave no answer. */
async function runFfprobe(
  filePath: string,
  ffprobe: string,
  entries: string,
): Promise<{ json: Record<string, unknown> } | { fault: string } | null> {
  const argv = [
    ffprobe,
    ...['-v', 'error', '-of', 'json'],
    // Worker files are untrusted: a playlist named .mp4 must not make ffprobe open other files.
    ...['-protocol_whitelist', 'file', '-format_whitelist', 'mov,matroska,webm'],
    ...['-select_streams', 'v:0', '-show_entries', entries],
    `file:${filePath}`,
  ];
  const result = await readLocalCommand(argv.map(shellQuote).join(' '), {
    cwd: path.dirname(filePath),
    timeout: FFPROBE_TIMEOUT_MS,
    maxBuffer: 32 * 1024 * 1024,
  });
  // ffprobe names the file when the media is at fault; a missing, broken or slow ffprobe does not.
  if (result.exitCode !== 0)
    return result.stderr.includes(`file:${filePath}: `)
      ? { fault: 'ffprobe could not read the video' }
      : null;
  const json: unknown = JSON.parse(result.stdout);
  return isRecord(json) ? { json } : null;
}

const records = (value: unknown) => (Array.isArray(value) ? value.filter(isRecord) : []);

/** A streamed recording states no length, so its frame timestamps are read instead. */
async function measuredFrameSpanMs(filePath: string, ffprobe: string): Promise<number | undefined> {
  const probed = await runFfprobe(filePath, ffprobe, 'packet=pts_time,duration_time');
  if (!probed || 'fault' in probed) return undefined;
  let first = Infinity;
  let last = -Infinity;
  for (const packet of records(probed.json.packets)) {
    const start = Number(packet.pts_time);
    if (!Number.isFinite(start)) continue;
    first = Math.min(first, start);
    last = Math.max(last, start + (Number(packet.duration_time) || 0));
  }
  return last > first ? (last - first) * 1000 : undefined;
}

async function probeWithFfprobe(filePath: string, ffprobe: string): Promise<MediaProbe | null> {
  const probed = await runFfprobe(filePath, ffprobe, 'stream=duration:format=duration');
  if (!probed) return null;
  if ('fault' in probed) return unreadable(probed.fault);
  const [stream] = records(probed.json.streams);
  if (!stream) return unreadable('file has no video stream');
  const format = isRecord(probed.json.format) ? probed.json.format : {};
  const stated = Number(stream.duration ?? format.duration) * 1000;
  const durationMs = stated > 0 ? stated : await measuredFrameSpanMs(filePath, ffprobe);
  return { readable: true, ...(durationMs === undefined ? {} : { durationMs }) };
}

const WEBM_SEGMENT = 0x18538067;
const WEBM_CLUSTER = 0x1f43b675;
/** A SimpleBlock, or the BlockGroup that wraps a Block. */
const WEBM_BLOCKS = new Set([0xa3, 0xa0]);
/** Track number, timestamp and flags come before a block's frame bytes. */
const WEBM_BLOCK_HEADER_BYTES = 4;

interface EbmlElement {
  id: number;
  body: number;
  /** Infinity when a live recorder left the size open. */
  end: number;
}

async function ebmlElement(file: FileHandle, offset: number): Promise<EbmlElement | null> {
  const bytes = await readAt(file, offset, 12);
  // The leading zero bits of a field's first byte give its length.
  const idLength = Math.clz32(bytes[0] ?? 0) - 23;
  const sizeLength = Math.clz32(bytes[idLength] ?? 0) - 23;
  if (idLength > 4 || sizeLength > 8 || bytes.length < idLength + sizeLength) return null;
  const valueBits = 7n * BigInt(sizeLength);
  const field = BigInt(`0x${bytes.toString('hex', idLength, idLength + sizeLength)}`);
  const size = BigInt.asUintN(Number(valueBits), field);
  const body = offset + idLength + sizeLength;
  const open = size === (1n << valueBits) - 1n;
  return { id: bytes.readUIntBE(0, idLength), body, end: open ? Infinity : body + Number(size) };
}

/** Walks to the first frame, since a recording cut before that frame ends shows nothing. */
async function probeWebm(file: FileHandle, size: number): Promise<MediaProbe> {
  let offset = 0;
  while (offset < size) {
    const element = await ebmlElement(file, offset);
    if (!element) break;
    const { id, body, end } = element;
    if (WEBM_BLOCKS.has(id)) {
      if (end <= size && end - body > WEBM_BLOCK_HEADER_BYTES) return { readable: true };
      break;
    }
    // Step into the containers that lead to a frame, and over everything else.
    offset = id === WEBM_SEGMENT || id === WEBM_CLUSTER ? body : end;
  }
  return unreadable('WebM has no complete video frame');
}

export async function probeVideoFile(filePath: string, ffprobe = 'ffprobe'): Promise<MediaProbe> {
  const file = await open(filePath, 'r');
  let container: MediaProbe;
  try {
    const { size } = await file.stat();
    if (size === 0) return unreadable('zero-byte video');
    const head = await readAt(file, 0, 12);
    if (head.toString('latin1', 0, 4) === '\x1a\x45\xdf\xa3')
      container = await probeWebm(file, size);
    else container = await probeMp4Boxes(file, size);
  } finally {
    await file.close();
  }
  if (!container.readable) return container;
  const probed = await probeWithFfprobe(filePath, ffprobe);
  if (!probed) return container;
  return probed.readable ? { ...container, ...probed } : probed;
}
