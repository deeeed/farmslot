import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';

/** Bounded chunk size per file read so arbitrarily large transcripts stream without OOM. */
export const MAX_ANTIGRAVITY_READ_CHUNK_BYTES = 4 * 1024 * 1024;

export interface VerifiedTranscriptTarget {
  realFile: string;
  realRoot: string;
}

export interface VerifiedFileChunk {
  ino: number;
  dev: number;
  size: number;
  bytesRead: number;
  hasMore: boolean;
  text: string;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Default root directories under which child transcripts are permitted to live. */
export function defaultAllowedTranscriptRoots(options?: {
  env?: NodeJS.ProcessEnv;
  home?: string;
}): string[] {
  const home =
    nonEmptyString(options?.home) ??
    nonEmptyString(options?.env?.HOME) ??
    nonEmptyString(process.env.HOME) ??
    homedir();
  return [join(home, '.gemini')];
}

function isWithinRoot(targetPath: string, rootPath: string): boolean {
  const rel = relative(rootPath, targetPath);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function matchesExpectedChildId(
  realFile: string,
  realRoot: string,
  expectedChildId: string | undefined,
): boolean {
  const expected = nonEmptyString(expectedChildId);
  if (!expected) return true;
  const rel = relative(realRoot, realFile);
  const segments = rel.split(sep).filter(Boolean);
  if (segments.includes(expected)) return true;
  const leaf = segments.at(-1);
  return leaf === `${expected}.jsonl`;
}

/** Resolve a `.jsonl` transcript path, verify root containment, and bind it to `expectedChildId`. */
export async function resolveVerifiedTranscriptTarget(
  filePath: string,
  allowedRoots?: readonly string[],
  expectedChildId?: string,
): Promise<VerifiedTranscriptTarget | undefined> {
  const trimmed = nonEmptyString(filePath);
  if (!trimmed || !trimmed.toLowerCase().endsWith('.jsonl')) return undefined;
  let realFile: string;
  try {
    realFile = await realpath(trimmed);
  } catch {
    return undefined;
  }
  if (!realFile.toLowerCase().endsWith('.jsonl')) return undefined;
  const roots = allowedRoots?.length ? allowedRoots : defaultAllowedTranscriptRoots();
  for (const root of roots) {
    let realRoot: string;
    try {
      realRoot = await realpath(root);
    } catch {
      continue;
    }
    if (
      isWithinRoot(realFile, realRoot) &&
      matchesExpectedChildId(realFile, realRoot, expectedChildId)
    ) {
      return { realFile, realRoot };
    }
  }
  return undefined;
}

/**
 * Re-verify after opening that every path component from `realRoot` to `realFile` is an
 * un-symlinked directory/file and that the leaf inode still matches the open file descriptor.
 */
async function verifyOpenedFileWithinRoot(
  realFile: string,
  realRoot: string,
  fdStat: { dev: number; ino: number },
): Promise<boolean> {
  const rootInfo = await lstat(realRoot);
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) return false;
  if ((await realpath(realRoot)) !== realRoot) return false;
  const rel = relative(realRoot, realFile);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return false;
  const segments = rel.split(sep).filter(Boolean);
  let cursor = realRoot;
  for (let i = 0; i < segments.length; i += 1) {
    cursor = join(cursor, segments[i]!);
    const info = await lstat(cursor);
    if (info.isSymbolicLink()) return false;
    if (i < segments.length - 1) {
      if (!info.isDirectory()) return false;
    } else if (!info.isFile() || info.dev !== fdStat.dev || info.ino !== fdStat.ino) {
      return false;
    }
  }
  return true;
}

/** Read up to `maxChunkBytes` starting at `startOffset` from a verified regular file. */
export async function readRangeFromVerifiedFile(
  target: VerifiedTranscriptTarget,
  startOffset: number,
  maxChunkBytes: number,
): Promise<VerifiedFileChunk | undefined> {
  const openFlags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);
  try {
    const handle = await open(target.realFile, openFlags);
    try {
      const st = await handle.stat();
      if (!st.isFile()) return undefined;
      if (!(await verifyOpenedFileWithinRoot(target.realFile, target.realRoot, st))) {
        return undefined;
      }
      if (st.size <= startOffset) {
        return {
          ino: st.ino,
          dev: st.dev,
          size: st.size,
          bytesRead: 0,
          hasMore: false,
          text: '',
        };
      }
      const toRead = Math.min(st.size - startOffset, maxChunkBytes);
      const buf = Buffer.allocUnsafe(toRead);
      let offset = 0;
      while (offset < toRead) {
        const { bytesRead } = await handle.read(buf, offset, toRead - offset, startOffset + offset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
      }
      return {
        ino: st.ino,
        dev: st.dev,
        size: st.size,
        bytesRead: offset,
        hasMore: startOffset + offset < st.size,
        text: buf.subarray(0, offset).toString('utf8'),
      };
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}
