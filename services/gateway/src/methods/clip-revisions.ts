// clip-revisions.ts: blob names, the one previous revision kept per slugged HTML or Markdown drop,
// and drop.compare over that pair.
import { createHash } from 'node:crypto';
import { constants, existsSync, readdirSync, renameSync, unlinkSync } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import path from 'node:path';

import {
  DROP_ARTIFACT_MAX_BYTES,
  DROP_COMPARE_MAX_EDITS,
  DROP_COMPARE_MAX_HUNK_BYTES,
  DROP_COMPARE_MAX_REVISION_BYTES,
  DROP_COMPARE_MAX_REVISION_LINES,
  DROP_PREVIOUS_MAX_BYTES,
  type DropArtifact,
  type DropArtifactContentType,
  type DropCompareOmission,
  type DropCompareParams,
  type DropCompareResult,
  type DropDiffHunk,
  type DropItem,
  type DropRevision,
  isDropArtifactContentType,
  isDropRevisionContentType,
} from '@farmslot/protocol';
import { textDiffHunks } from '@farmslot/protocol/client-cache';

import { GatewayMethodError } from '../core/method-error.js';

export const CLIP_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
/** `<id>.<sha256>.<ext>`: bytes that never change once written. */
const REVISION_BLOB_RE = /^([0-9a-f-]{36})\.[0-9a-f]{64}\.(?:html|md)$/;

const CONTENT_TYPE_TO_EXT: Readonly<Record<DropArtifactContentType, string>> = {
  'text/html': 'html',
  'image/svg+xml': 'svg',
  'text/markdown': 'md',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
};

type BlobContent = Pick<DropArtifact, 'contentType' | 'sha256'>;

const sharedBlobName = (id: string, contentType: DropArtifactContentType) =>
  `${id}.${CONTENT_TYPE_TO_EXT[contentType]}`;
const revisionBlobName = (id: string, content: BlobContent) =>
  `${id}.${content.sha256}.${CONTENT_TYPE_TO_EXT[content.contentType]}`;

/** Slugged HTML and Markdown is versioned: pushing the slug again keeps the version before it. */
function isVersioned(drop: Pick<DropItem, 'id' | 'slug'>, content: BlobContent): boolean {
  return (
    Boolean(drop.slug) &&
    CLIP_ID_RE.test(drop.id) &&
    isDropRevisionContentType(content.contentType) &&
    SHA256_RE.test(content.sha256)
  );
}

/** The blob file holding a drop's current artifact, relative to the blobs directory. */
export function dropBlobName(drop: DropItem): string | undefined {
  const { artifact, id } = drop;
  if (!artifact || !CLIP_ID_RE.test(id) || !isDropArtifactContentType(artifact.contentType))
    return undefined;
  return isVersioned(drop, artifact)
    ? revisionBlobName(id, artifact)
    : sharedBlobName(id, artifact.contentType);
}

function blobNames(drops: readonly DropItem[]): Set<string> {
  const names = new Set<string>();
  for (const drop of drops) {
    const current = dropBlobName(drop);
    if (current) names.add(current);
    if (drop.previous) names.add(revisionBlobName(drop.id, drop.previous));
  }
  return names;
}

/** What a push leaves as the drop's previous revision: its last different one of the same type. */
export function previousRevision(
  existing: DropItem | undefined,
  next: DropArtifact | undefined,
): DropRevision | undefined {
  const current = existing?.artifact;
  if (!existing || !current || !next || current.contentType !== next.contentType) return undefined;
  // The same bytes pushed again are not a new revision.
  if (current.sha256 === next.sha256) return existing.previous;
  const { contentType, byteLength, sha256 } = current;
  if (!isDropRevisionContentType(contentType) || !isVersioned(existing, current)) return undefined;
  const pushedAt = existing.updatedAt ?? existing.createdAt;
  return { contentType, byteLength, sha256, pushedAt };
}

/** Keeps previous revisions within the farm's budget; `drops` is newest first, and the oldest go. */
export function capPreviousRevisions(
  drops: DropItem[],
  maxBytes = DROP_PREVIOUS_MAX_BYTES,
): DropItem[] {
  let total = 0;
  return drops.map((drop) => {
    if (!drop.previous) return drop;
    total += drop.previous.byteLength;
    if (total <= maxBytes) return drop;
    const { previous: _evicted, ...kept } = drop;
    return kept;
  });
}

/** An index entry whose stored previous revision is malformed loses it, not the whole drop. */
export function withValidPrevious(drop: DropItem): DropItem {
  if (drop.previous === undefined) return drop;
  // Parsed JSON: the declared type says nothing about what is on disk.
  const stored = drop.previous as Partial<Record<keyof DropRevision, unknown>> | null;
  const valid =
    stored &&
    drop.artifact &&
    isVersioned(drop, drop.artifact) &&
    stored.contentType === drop.artifact.contentType &&
    typeof stored.sha256 === 'string' &&
    SHA256_RE.test(stored.sha256) &&
    typeof stored.byteLength === 'number' &&
    stored.byteLength >= 0 &&
    typeof stored.pushedAt === 'string';
  if (valid) return drop;
  const { previous: _malformed, ...kept } = drop;
  return kept;
}

function removeBlob(blobsDir: string, name: string): void {
  try {
    unlinkSync(path.join(blobsDir, name));
  } catch (err) {
    // The index no longer names this file, so a leftover costs disk and nothing else.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT')
      console.warn(`[drop] failed to remove blob ${name}: ${(err as Error).message}`);
  }
}

/** Deletes the blobs `before` named and `after` no longer does. */
export function purgeReplacedBlobs(
  blobsDir: string,
  before: readonly DropItem[],
  after: readonly DropItem[],
): void {
  const kept = blobNames(after);
  for (const name of blobNames(before)) if (!kept.has(name)) removeBlob(blobsDir, name);
}

/**
 * Once per load: gives slugged blobs stored before revisions existed (`<id>.<ext>`) their immutable
 * name, and deletes what a crash between an index write and its purge left behind. Only a drop
 * whose current file is there loses its other revisions: a damaged index must never cost the bytes
 * it fails to name, so files of unknown drops stay.
 */
export function reconcileBlobs(blobsDir: string, drops: readonly DropItem[]): void {
  if (!existsSync(blobsDir)) return;
  const stored = new Set(readdirSync(blobsDir));
  const settled = new Set<string>();
  for (const drop of drops) {
    const name = dropBlobName(drop);
    if (!name || !drop.artifact || !isVersioned(drop, drop.artifact)) continue;
    const legacy = sharedBlobName(drop.id, drop.artifact.contentType);
    if (!stored.has(name) && stored.has(legacy))
      renameSync(path.join(blobsDir, legacy), path.join(blobsDir, name));
    else if (stored.has(name)) settled.add(drop.id);
  }
  const named = blobNames(drops);
  for (const name of stored) {
    const id = REVISION_BLOB_RE.exec(name)?.[1];
    if (id && settled.has(id) && !named.has(name)) removeBlob(blobsDir, name);
  }
}

/** Read one blob with symlink and path-confinement guards; undefined when it does not exist. */
export async function readBlob(blobsDir: string, name: string): Promise<Buffer | undefined> {
  const filePath = path.join(blobsDir, name);
  let resolvedBase: string;
  let resolvedTarget: string;
  try {
    [resolvedBase, resolvedTarget] = await Promise.all([realpath(blobsDir), realpath(filePath)]);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('Drop artifact path escaped storage directory');
  }
  const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const bytes = await handle.readFile();
    if (bytes.byteLength > DROP_ARTIFACT_MAX_BYTES) {
      throw new Error('Drop artifact exceeds maximum size');
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

function parseCompareParams(params: unknown): DropCompareParams {
  const { id, baseSha256, headSha256 } = (params ?? {}) as Record<string, unknown>;
  if (typeof id !== 'string' || !CLIP_ID_RE.test(id))
    throw new GatewayMethodError('INVALID_PARAMS', 'id must be a drop UUID');
  if (
    typeof baseSha256 !== 'string' ||
    typeof headSha256 !== 'string' ||
    !SHA256_RE.test(baseSha256) ||
    !SHA256_RE.test(headSha256)
  )
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      'baseSha256 and headSha256 must be SHA-256 hex digests',
    );
  return { id, baseSha256, headSha256 };
}

async function readVerifiedRevision(
  blobsDir: string,
  id: string,
  revision: DropRevision,
): Promise<Buffer> {
  const bytes = await readBlob(blobsDir, revisionBlobName(id, revision));
  if (!bytes)
    throw new GatewayMethodError('NOT_FOUND', 'A revision of this drop is no longer stored');
  if (createHash('sha256').update(bytes).digest('hex') !== revision.sha256)
    throw new GatewayMethodError(
      'DROP_REVISION_CORRUPT',
      'A stored revision does not match its SHA-256',
    );
  return bytes;
}

const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function decodePair(base: Buffer, head: Buffer): [string, string] | undefined {
  try {
    return [strictUtf8.decode(base), strictUtf8.decode(head)];
  } catch (error) {
    // Replacing bad bytes would show different revisions as equal; the caller reports no text diff.
    if (error instanceof TypeError) return undefined;
    throw error;
  }
}

function diffWithinBudget(base: Buffer, head: Buffer): DropDiffHunk[] | DropCompareOmission {
  if (Math.max(base.byteLength, head.byteLength) > DROP_COMPARE_MAX_REVISION_BYTES)
    return 'revision-bytes';
  const texts = decodePair(base, head);
  if (!texts) return 'not-utf8';
  const [before, after] = texts;
  const lines = Math.max(before.split('\n').length, after.split('\n').length);
  if (lines > DROP_COMPARE_MAX_REVISION_LINES) return 'revision-lines';
  const hunks = textDiffHunks(before, after, DROP_COMPARE_MAX_EDITS);
  if (!hunks) return 'edits';
  const bytes = hunks
    .flatMap((hunk) => hunk.lines)
    .reduce((total, line) => total + Buffer.byteLength(line.text, 'utf8'), 0);
  return bytes > DROP_COMPARE_MAX_HUNK_BYTES ? 'hunk-bytes' : hunks;
}

/** Diffs the pair a drop indexes right now, after checking both stored files against their SHA. */
export async function compareDropRevisions(
  blobsDir: string,
  drops: readonly DropItem[],
  params: unknown,
): Promise<DropCompareResult> {
  const { id, baseSha256, headSha256 } = parseCompareParams(params);
  const drop = drops.find((entry) => entry.id === id);
  if (!drop) throw new GatewayMethodError('NOT_FOUND', 'Drop not found');
  const { artifact, previous: base } = drop;
  if (
    !artifact ||
    !base ||
    !isDropRevisionContentType(artifact.contentType) ||
    base.sha256 !== baseSha256 ||
    artifact.sha256 !== headSha256
  )
    throw new GatewayMethodError(
      'DROP_REVISION_STALE',
      'These are not the previous and current revisions of this drop',
    );
  const head: DropRevision = {
    contentType: artifact.contentType,
    byteLength: artifact.byteLength,
    sha256: artifact.sha256,
    pushedAt: drop.updatedAt ?? drop.createdAt,
  };
  const [baseBytes, headBytes] = await Promise.all([
    readVerifiedRevision(blobsDir, id, base),
    readVerifiedRevision(blobsDir, id, head),
  ]);
  const diff = diffWithinBudget(baseBytes, headBytes);
  return typeof diff === 'string'
    ? { id, base, head, status: 'metadata-only', reason: diff }
    : { id, base, head, status: 'compared', hunks: diff };
}
