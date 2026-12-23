import { type FileHandle, open } from 'node:fs/promises';
import path from 'node:path';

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

function pngIsWhole(bytes: Buffer): boolean {
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const end = offset + 12 + bytes.readUInt32BE(offset);
    if (end > bytes.length) return false;
    if (bytes.toString('latin1', offset + 4, offset + 8) === 'IEND') return true;
    offset = end;
  }
  return false;
}

/** Checks the container by its own signature, since capture tools often misname the extension. */
export function probeImageBytes(bytes: Buffer): MediaProbe {
  if (bytes.length === 0) return unreadable('zero-byte image');
  const ascii = (start: number, end: number) => bytes.toString('latin1', start, end);
  let whole: boolean;
  if (ascii(0, 8) === '\x89PNG\r\n\x1a\n') whole = pngIsWhole(bytes);
  else if (bytes[0] === 0xff && bytes[1] === 0xd8)
    whole = bytes.lastIndexOf('\xff\xd9', undefined, 'latin1') > 2;
  else if (/^GIF8[79]a$/.test(ascii(0, 6))) whole = bytes.includes(0x3b, 13);
  else if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP')
    whole = bytes.length > 20 && bytes.readUInt32LE(4) + 8 <= bytes.length;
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
  while (offset < size) {
    const box = boxHeader(await readAt(file, offset, 16), offset, size);
    if (!box) return unreadable('truncated or corrupt MP4');
    if (box.type === 'moov') moov = box;
    offset = box.end;
  }
  if (!moov || moov.end - moov.body > MAX_MOOV_BYTES)
    return unreadable('MP4 has no usable moov box');
  const durationMs = mvhdDurationMs(await readAt(file, moov.body, moov.end - moov.body));
  return { readable: true, ...(durationMs === undefined ? {} : { durationMs }) };
}

/** Null when ffprobe is missing or gave no answer; the container parser then decides alone. */
async function runFfprobe(filePath: string, ffprobe: string): Promise<MediaProbe | null> {
  const argv = [
    ffprobe,
    ...['-v', 'error', '-of', 'json'],
    // Worker files are untrusted: a playlist named .mp4 must not make ffprobe open other files.
    ...['-protocol_whitelist', 'file', '-format_whitelist', 'mov,matroska,webm'],
    ...['-select_streams', 'v:0', '-show_entries', 'stream=duration:format=duration'],
    `file:${filePath}`,
  ];
  const result = await readLocalCommand(argv.map(shellQuote).join(' '), {
    cwd: path.dirname(filePath),
    timeout: FFPROBE_TIMEOUT_MS,
    maxBuffer: 1024 * 1024,
  });
  // ffprobe names the file when the media is at fault; a missing, broken or slow ffprobe does not.
  if (result.exitCode !== 0)
    return result.stderr.includes(`file:${filePath}: `)
      ? unreadable('ffprobe could not read the video')
      : null;
  const parsed: unknown = JSON.parse(result.stdout);
  const streams = isRecord(parsed) && Array.isArray(parsed.streams) ? parsed.streams : [];
  const stream: unknown = streams[0];
  if (!isRecord(stream)) return unreadable('file has no video stream');
  const format = isRecord(parsed) && isRecord(parsed.format) ? parsed.format : {};
  const durationMs = Number(stream.duration ?? format.duration) * 1000;
  return { readable: true, ...(Number.isFinite(durationMs) ? { durationMs } : {}) };
}

export async function probeVideoFile(filePath: string, ffprobe = 'ffprobe'): Promise<MediaProbe> {
  const file = await open(filePath, 'r');
  let container: MediaProbe;
  try {
    const { size } = await file.stat();
    if (size === 0) return unreadable('zero-byte video');
    const head = await readAt(file, 0, 12);
    if (head.toString('latin1', 0, 4) === '\x1a\x45\xdf\xa3') container = { readable: true };
    else container = await probeMp4Boxes(file, size);
  } finally {
    await file.close();
  }
  if (!container.readable) return container;
  const probed = await runFfprobe(filePath, ffprobe);
  if (!probed) return container;
  return probed.readable ? { ...container, ...probed } : probed;
}
