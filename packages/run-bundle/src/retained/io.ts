import { createHash, randomUUID } from 'node:crypto';
import { constants, createWriteStream, type Stats } from 'node:fs';
import { chmod, mkdir, open, readdir, readFile, rename, stat } from 'node:fs/promises';
import path from 'node:path';
import { Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { isRacyStamp } from '@farmslot/protocol';

import { timeBundleOp } from './timing.js';
import { type AcquisitionScan, hasCode, type RunBundlePayloadIdentity } from './types.js';

export function statsStamp(stats: Stats, now: number): { key: string; racy: boolean } {
  return {
    key: `${stats.dev}:${stats.ino}:${stats.mtimeMs}:${stats.ctimeMs}:${stats.size}`,
    racy: isRacyStamp(Math.max(stats.mtimeMs, stats.ctimeMs), now),
  };
}

/** A file's stat stamp, and whether it changed too recently for the stamp to be trusted. */
export async function fileStamp(
  file: string,
  now: number,
): Promise<{ key: string; racy: boolean }> {
  let stats: Stats;
  try {
    stats = await stat(file);
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return { key: 'missing', racy: false };
    throw error;
  }
  return statsStamp(stats, now);
}

export async function readOptional(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  }
}

async function syncPathUntimed(file: string): Promise<void> {
  const handle = await open(file, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export function syncPath(file: string): Promise<void> {
  return timeBundleOp('fsync', () => syncPathUntimed(file));
}

async function atomicJsonUntimed(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  const handle = await open(temp, 'wx', 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temp, file);
  await syncPath(path.dirname(file));
}

export function atomicJson(file: string, value: unknown): Promise<void> {
  return timeBundleOp('recordWrite', () => atomicJsonUntimed(file, value));
}

async function copyHashedUntimed(
  source: string,
  dest: string | null,
  maxBytes: number,
  prefix = false,
): Promise<RunBundlePayloadIdentity> {
  if (dest) await mkdir(path.dirname(dest), { recursive: true });
  const digest = createHash('sha256');
  let bytes = 0;
  const handle = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    await pipeline(
      handle.createReadStream(prefix ? { end: maxBytes - 1 } : undefined),
      new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          bytes += chunk.length;
          if (bytes > maxBytes)
            return callback(new Error('Run bundle file exceeded its reserved capacity.'));
          digest.update(chunk);
          callback(null, chunk);
        },
      }),
      dest
        ? createWriteStream(dest, { flags: 'wx', mode: 0o600, flush: true })
        : new Writable({
            write(_chunk, _encoding, callback) {
              callback();
            },
          }),
    );
  } finally {
    await handle.close();
  }
  if (prefix && bytes !== maxBytes) throw new Error('Decision history prefix is incomplete.');
  if (dest) await chmod(dest, 0o400);
  return { sha256: digest.digest('hex'), bytes };
}

export function copyHashed(
  source: string,
  dest: string | null,
  maxBytes: number,
  prefix = false,
): Promise<RunBundlePayloadIdentity> {
  return timeBundleOp('payloadCopy', () => copyHashedUntimed(source, dest, maxBytes, prefix));
}

// One awaited stat at a time cost ~5 ms each inside a busy gateway, so a walk over
// ~50k historical task files held run completion for 30+ minutes. Keep a bounded
// number of filesystem calls in flight instead.
const PHYSICAL_SCAN_CONCURRENCY = 64;

function concurrencyLimit(max: number) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    // A released slot passes straight to the next waiter, so `active` never exceeds max.
    if (active >= max) await new Promise<void>((resolve) => waiting.push(resolve));
    else active++;
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

/** Lets a walk charge a dir from a kept size instead of entering it, and keep what it walked. */
export interface WalkHooks {
  kept?(directory: string, depth: number): number | undefined;
  walked?(directory: string, depth: number, bytes: number): void;
  file?(file: string, depth: number, bytes: number): void;
}

export async function physicalBytes(
  root: string,
  scan?: AcquisitionScan,
  hooks?: WalkHooks,
): Promise<number> {
  const limit = concurrencyLimit(PHYSICAL_SCAN_CONCURRENCY);
  const walk = async (directory: string, depth = 0): Promise<number> => {
    const kept = hooks?.kept?.(directory, depth);
    if (kept !== undefined) return kept;
    const bytes = await walkEntries(directory, depth);
    hooks?.walked?.(directory, depth, bytes);
    return bytes;
  };
  const walkEntries = async (directory: string, depth: number): Promise<number> => {
    let entries;
    try {
      entries = await limit(() => readdir(directory, { withFileTypes: true }));
    } catch (error) {
      if (hasCode(error, 'ENOENT')) return 0;
      throw error;
    }
    const sizes = await Promise.all(
      entries.map(async (entry) => {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) return walk(file, depth + 1);
        if (!entry.isFile()) return 0;
        try {
          const bytes = (
            await limit(() => {
              if (scan) scan.fileCount++;
              return stat(file);
            })
          ).size;
          hooks?.file?.(file, depth, bytes);
          return bytes;
        } catch (error) {
          if (!hasCode(error, 'ENOENT')) throw error;
          return 0;
        }
      }),
    );
    return sizes.reduce((total, size) => total + size, 0);
  };
  return walk(root);
}
