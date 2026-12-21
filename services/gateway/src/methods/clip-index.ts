// clip-index.ts: reads and writes the drop index, keeping the original bytes of one it cannot fully read.
import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { DROP_HISTORY_LIMIT, type DropItem, isDropArtifactContentType } from '@farmslot/protocol';

import { withValidPrevious } from './clip-revisions.js';

const INDEX_VERSION = 1;

function indexFilePath(dir: string): string {
  return path.join(dir, 'index.json');
}

export function atomicWriteFile(filePath: string, data: string | Buffer): void {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmpPath, data, { mode: 0o600 });
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch (cleanup) {
      // The failed write is thrown below; a leftover temporary file costs disk and nothing else.
      if ((cleanup as NodeJS.ErrnoException).code !== 'ENOENT')
        console.warn(`[drop] failed to remove ${tmpPath}: ${(cleanup as Error).message}`);
    }
    throw err;
  }
}

function isStoredClip(value: unknown): value is DropItem {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.id !== 'string' ||
    !candidate.id ||
    (candidate.kind !== 'text' && candidate.kind !== 'link' && candidate.kind !== 'artifact') ||
    typeof candidate.text !== 'string' ||
    typeof candidate.principalId !== 'string' ||
    typeof candidate.createdAt !== 'string'
  ) {
    return false;
  }
  if (candidate.artifact !== undefined) {
    const art = candidate.artifact as Record<string, unknown> | null;
    if (
      !art ||
      typeof art !== 'object' ||
      typeof art.contentType !== 'string' ||
      !isDropArtifactContentType(art.contentType) ||
      typeof art.byteLength !== 'number' ||
      typeof art.sha256 !== 'string' ||
      typeof art.path !== 'string'
    ) {
      return false;
    }
  }
  return true;
}

/** Drops stored while `/api/clips/` was served keep that path on disk; they read as `/api/drops/`. */
function withDropContentPath(drop: DropItem): DropItem {
  if (!drop.artifact?.path.startsWith('/api/clips/')) return drop;
  return { ...drop, artifact: { ...drop.artifact, path: `/api/drops/${drop.id}/content` } };
}

/** The drops an index holds, and whether rewriting it from them would lose nothing. */
function parseIndex(bytes: Buffer): { drops: DropItem[]; complete: boolean } {
  let raw: { version?: unknown; clips?: unknown } | null;
  try {
    raw = JSON.parse(bytes.toString('utf8')) as typeof raw;
  } catch {
    // Not JSON: the caller reports it and keeps a copy.
    return { drops: [], complete: false };
  }
  if (!Array.isArray(raw?.clips)) return { drops: [], complete: false };
  const stored = raw.clips.filter(isStoredClip).slice(0, DROP_HISTORY_LIMIT);
  const drops = stored.map((drop) => withValidPrevious(withDropContentPath(drop)));
  const complete =
    raw.version === INDEX_VERSION &&
    // Bytes that are not UTF-8 were replaced on the way in.
    isUtf8(bytes) &&
    stored.length === raw.clips.length &&
    drops.every((drop, index) => drop.previous === stored[index]?.previous);
  return { drops, complete };
}

/** Throws when the index cannot be read or copied, so that no push replaces it. */
export function readDropIndex(dir: string): DropItem[] {
  const file = indexFilePath(dir);
  if (!existsSync(file)) return [];
  const bytes = readFileSync(file);
  const { drops, complete } = parseIndex(bytes);
  if (!complete) {
    // The next push rewrites the index without what could not be read, so keep all of it first.
    const digest = createHash('sha256').update(bytes).digest('hex').slice(0, 12);
    const copy = path.join(dir, `index.damaged-${digest}.json`);
    if (!existsSync(copy)) atomicWriteFile(copy, bytes);
    console.warn(`[drop] could not fully read ${file}; the original is kept in ${copy}`);
  }
  return drops;
}

export function writeDropIndex(dir: string, drops: readonly DropItem[]): void {
  const index = { version: INDEX_VERSION, clips: drops };
  atomicWriteFile(indexFilePath(dir), `${JSON.stringify(index, null, 2)}\n`);
}
