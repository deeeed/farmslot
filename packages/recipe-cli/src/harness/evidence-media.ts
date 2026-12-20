// Media preparation for the ADR-082 bundle: stills as WebP, and one bounded clip per case.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import type { EvidencePreparedMedia, RunEvidenceCue } from '@farmslot/adapter-sdk/evidence';
import {
  EVIDENCE_REVIEW_BUDGETS,
  type EvidenceBlobMediaType,
  type EvidenceBlobRef,
  type EvidenceClip,
} from '@farmslot/protocol';
import { publishEvidenceStill } from '@farmslot/recipe-runner';

const exec = promisify(execFile);
const ENCODE_TIMEOUT_MS = 60_000;

/** Bytes by sha256, filled as media is prepared. */
export type EvidenceBlobs = Map<string, Uint8Array>;

function store(
  blobs: EvidenceBlobs,
  bytes: Uint8Array,
  mediaType: EvidenceBlobMediaType,
): EvidenceBlobRef {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  blobs.set(sha256, bytes);
  return { sha256, mediaType, bytes: bytes.byteLength };
}

const isPng = (bytes: Buffer) =>
  bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));

/** Pixels of one frame and nothing else: no EXIF, no XMP, no color profile, no animation. */
function isPlainWebp(bytes: Buffer): boolean {
  if (bytes.toString('latin1', 0, 4) !== 'RIFF' || bytes.toString('latin1', 8, 12) !== 'WEBP')
    return false;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    if (!['VP8 ', 'VP8L', 'VP8X', 'ALPH'].includes(bytes.toString('latin1', offset, offset + 4)))
      return false;
    const size = bytes.readUInt32LE(offset + 4);
    offset += 8 + size + (size % 2);
  }
  return offset === bytes.length;
}

async function withStaging<T>(use: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'evidence-media-'));
  try {
    return await use(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/** A run file, through symlinks, only when it stays inside the run folder. */
async function runFile(runDir: string, relative: string): Promise<string | null> {
  const root = await fs.realpath(runDir);
  try {
    const file = await fs.realpath(path.join(root, relative));
    return file.startsWith(root + path.sep) && (await fs.stat(file)).isFile() ? file : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** PNG captures become WebP, which drops their metadata. A capture already in WebP is kept. */
export async function prepareStill(
  runDir: string,
  relative: string,
  blobs: EvidenceBlobs,
): Promise<EvidencePreparedMedia<EvidenceBlobRef>> {
  const file = await runFile(runDir, relative);
  if (!file) return { dropped: 'the run folder no longer holds it' };
  const bytes = await fs.readFile(file);
  if (isPlainWebp(bytes)) return store(blobs, bytes, 'image/webp');
  if (!isPng(bytes)) return { dropped: 'it is not a PNG or a plain WebP image' };
  return withStaging(async (dir) => {
    await fs.writeFile(path.join(dir, 'still.png'), bytes);
    const still = await publishEvidenceStill(dir, 'still.png', 'webp');
    return store(blobs, await fs.readFile(path.join(dir, still.path)), 'image/webp');
  });
}

async function ffmpeg(args: string[]): Promise<void> {
  const bin = process.env.FFMPEG_PATH ?? 'ffmpeg';
  try {
    await exec(bin, ['-y', '-hide_banner', '-loglevel', 'error', ...args], {
      timeout: ENCODE_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw Object.assign(
        new Error(
          'clips mode needs ffmpeg. Install it, set FFMPEG_PATH, or use --evidence stills.',
        ),
        { code: 'EVIDENCE_FFMPEG_MISSING', cause: error },
      );
    throw error;
  }
}

const seconds = (ms: number) => (ms / 1000).toFixed(3);

/**
 * The cue's range as one H.264 clip. One encoder thread and no timestamps, so the same run
 * gives the same bytes and the same bundle id.
 */
export async function prepareClip(
  runDir: string,
  cue: RunEvidenceCue,
  blobs: EvidenceBlobs,
  options: { gifPreview: boolean },
): Promise<EvidencePreparedMedia<EvidenceClip>> {
  const { clipMs, clipBytes, gifMs, gifBytes } = EVIDENCE_REVIEW_BUDGETS;
  const length = cue.endMs - cue.startMs;
  if (length > clipMs)
    return {
      dropped: `it lasts ${(length / 1000).toFixed(1)} s and the limit is ${clipMs / 1000} s`,
    };
  const video = await runFile(runDir, cue.videoPath);
  if (!video) return { dropped: 'the run folder no longer holds its recording' };
  return withStaging(async (dir) => {
    const input = ['-ss', seconds(cue.startMs), '-t', seconds(length), '-i', video];
    const mp4 = path.join(dir, 'clip.mp4');
    await ffmpeg([
      ...input,
      ...['-an', '-map_metadata', '-1', '-threads', '1', '-fflags', '+bitexact'],
      ...['-vf', "scale='min(1280,trunc(iw/2)*2)':-2", '-pix_fmt', 'yuv420p'],
      // 1.4 Mbit/s at most keeps 20 s under 4 MB.
      ...['-c:v', 'libx264', '-crf', '26', '-maxrate', '1400k', '-bufsize', '1400k'],
      ...['-flags:v', '+bitexact', '-movflags', '+faststart', mp4],
    ]);
    const bytes = await fs.readFile(mp4);
    if (bytes.byteLength > clipBytes) return { dropped: 'it is over the 4 MB limit' };
    const clip: EvidenceClip = {
      video: store(blobs, bytes, 'video/mp4'),
      startMs: cue.startMs,
      endMs: cue.endMs,
    };
    if (!options.gifPreview) return clip;
    const gif = path.join(dir, 'preview.gif');
    await ffmpeg([
      ...['-t', seconds(Math.min(length, gifMs)), '-i', mp4, '-fflags', '+bitexact'],
      '-vf',
      "fps=8,scale='min(480,iw)':-2:flags=lanczos,split[a][b];[a]palettegen[p];[b][p]paletteuse",
      gif,
    ]);
    const preview = await fs.readFile(gif);
    // The clip itself is there, so an oversized preview needs no note.
    if (preview.byteLength <= gifBytes) clip.gifPreview = store(blobs, preview, 'image/gif');
    return clip;
  });
}
