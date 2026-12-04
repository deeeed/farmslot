// clip.ts — clip.push / clip.list: copy-ready snippets, links, and sandboxed artifacts for farm admins.
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import path from 'node:path';

import {
  type Clip,
  CLIP_ARTIFACT_MAX_BYTES,
  CLIP_FILE_NAME_MAX_LENGTH,
  CLIP_HISTORY_LIMIT,
  CLIP_LABEL_MAX_LENGTH,
  CLIP_SOURCE_MAX_LENGTH,
  CLIP_TAGS_MAX_COUNT,
  CLIP_TEXT_MAX_BYTES,
  type ClipArtifact,
  type ClipArtifactContentType,
  clipLinkUrl,
  type ClipListResult,
  type ClipPushResult,
  type ClipSourceKind,
  isClipArtifactContentType,
  isClipSourceKind,
  isValidClipSlug,
  isValidClipTag,
  type Principal,
} from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { isGatewayTestProcess, isolatedTestPath } from '../core/isolated-test-path.js';
import { GatewayMethodError } from '../core/method-error.js';
import { redactLogContent } from '../observability/log-registry.js';
import { resourceRevisions } from '../resources/revisions.js';

const CLIP_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BASE64_MAX_LENGTH = Math.ceil(CLIP_ARTIFACT_MAX_BYTES / 3) * 4;
const FLAT_BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

const CONTENT_TYPE_TO_EXT: Readonly<Record<ClipArtifactContentType, string>> = {
  'text/html': 'html',
  'image/svg+xml': 'svg',
  'text/markdown': 'md',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
};

let clipsDirOverride: string | undefined;
let loadedDir: string | undefined;
let clips: Clip[] = [];

function resolveClipsDir(): string {
  if (clipsDirOverride) return clipsDirOverride;
  if (isGatewayTestProcess(process.env, process.argv)) {
    return isolatedTestPath('farmslot-clips');
  }
  return path.join(currentFarmPaths('gateway').data.root, 'clips');
}

function indexFilePath(dir: string): string {
  return path.join(dir, 'index.json');
}

function blobsDirPath(dir: string): string {
  return path.join(dir, 'blobs');
}

function blobFilePathFor(dir: string, id: string, contentType: ClipArtifactContentType): string {
  if (!CLIP_ID_RE.test(id)) {
    throw new GatewayMethodError('INVALID_PARAMS', 'Invalid clip id');
  }
  const ext = CONTENT_TYPE_TO_EXT[contentType];
  return path.join(blobsDirPath(dir), `${id}.${ext}`);
}

function ensureClipsDirs(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  mkdirSync(blobsDirPath(dir), { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
    chmodSync(blobsDirPath(dir), 0o700);
  } catch {
    // Best-effort permission tightening on platforms that support POSIX modes.
  }
}

function atomicWriteFile(filePath: string, data: string | Buffer): void {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmpPath, data, { mode: 0o600 });
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failures after a failed write.
    }
    throw err;
  }
}

function removeBlobIfExists(dir: string, clip: Clip): void {
  if (!clip.artifact) return;
  if (!CLIP_ID_RE.test(clip.id) || !isClipArtifactContentType(clip.artifact.contentType)) return;
  try {
    unlinkSync(blobFilePathFor(dir, clip.id, clip.artifact.contentType));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn(`[clip] failed to remove evicted blob ${clip.id}: ${(err as Error).message}`);
    }
  }
}

function isStoredClip(value: unknown): value is Clip {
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
      !isClipArtifactContentType(art.contentType) ||
      typeof art.byteLength !== 'number' ||
      typeof art.sha256 !== 'string' ||
      typeof art.path !== 'string'
    ) {
      return false;
    }
  }
  return true;
}

function ensureLoaded(): string {
  const dir = resolveClipsDir();
  if (loadedDir === dir) return dir;
  loadedDir = dir;
  clips = [];
  const file = indexFilePath(dir);
  if (!existsSync(file)) return dir;
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
    const list =
      raw && typeof raw === 'object' && Array.isArray((raw as { clips?: unknown }).clips)
        ? (raw as { clips: unknown[] }).clips
        : [];
    clips = list.filter(isStoredClip).slice(0, CLIP_HISTORY_LIMIT);
  } catch (err) {
    console.warn(`[clip] failed to read persisted clip index ${file}: ${(err as Error).message}`);
    clips = [];
  }
  return dir;
}

function persistIndex(dir: string): void {
  ensureClipsDirs(dir);
  atomicWriteFile(indexFilePath(dir), `${JSON.stringify({ version: 1, clips }, null, 2)}\n`);
}

function optionalText(value: unknown, name: string, max: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string')
    throw new GatewayMethodError('INVALID_PARAMS', `${name} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length > max)
    throw new GatewayMethodError('INVALID_PARAMS', `${name} is longer than ${max} characters`);
  return trimmed || undefined;
}

function parseSourceKind(value: unknown): ClipSourceKind | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string')
    throw new GatewayMethodError('INVALID_PARAMS', 'sourceKind must be a string');
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (!isClipSourceKind(trimmed)) {
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      "sourceKind must be 'tmux', 'copilot', 'worker', or 'cli'",
    );
  }
  return trimmed;
}

function parseSlug(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string')
    throw new GatewayMethodError('INVALID_PARAMS', 'slug must be a string');
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (!isValidClipSlug(trimmed)) {
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      'slug must match lowercase [a-z0-9][a-z0-9-]{0,63}',
    );
  }
  return trimmed;
}

function parseTags(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value))
    throw new GatewayMethodError('INVALID_PARAMS', 'tags must be an array of strings');
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (typeof raw !== 'string')
      throw new GatewayMethodError('INVALID_PARAMS', 'each tag must be a string');
    const normalized = raw.trim().toLowerCase();
    if (!normalized) continue;
    if (!isValidClipTag(normalized)) {
      throw new GatewayMethodError(
        'INVALID_PARAMS',
        `Invalid tag "${raw}": tags must match lowercase [a-z0-9][a-z0-9._-]{0,31}`,
      );
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      deduped.push(normalized);
    }
  }
  if (deduped.length > CLIP_TAGS_MAX_COUNT) {
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      `At most ${CLIP_TAGS_MAX_COUNT} tags are allowed`,
    );
  }
  return deduped.length > 0 ? deduped : undefined;
}

function parseVisibility(value: unknown): 'farm' {
  if (value === undefined || value === null || value === 'farm') return 'farm';
  if (value === 'public') {
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      "Public clip visibility is not enabled yet; use 'farm'",
    );
  }
  throw new GatewayMethodError('INVALID_PARAMS', "visibility must be 'farm'");
}

function sanitizeFileName(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string')
    throw new GatewayMethodError('INVALID_PARAMS', 'artifact.fileName must be a string');
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    /[\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    throw new GatewayMethodError('INVALID_PARAMS', 'artifact.fileName must be a plain file name');
  }
  if (trimmed.length > CLIP_FILE_NAME_MAX_LENGTH) {
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      `artifact.fileName is longer than ${CLIP_FILE_NAME_MAX_LENGTH} characters`,
    );
  }
  return trimmed;
}

function decodeArtifactInput(rawArtifact: unknown): {
  bytes: Buffer;
  contentType: ClipArtifactContentType;
  fileName?: string;
  sha256: string;
} {
  if (!rawArtifact || typeof rawArtifact !== 'object' || Array.isArray(rawArtifact)) {
    throw new GatewayMethodError('INVALID_PARAMS', 'artifact must be an object');
  }
  const artifact = rawArtifact as Record<string, unknown>;
  if (typeof artifact.contentType !== 'string') {
    throw new GatewayMethodError('INVALID_PARAMS', 'artifact.contentType is required');
  }
  const contentType = artifact.contentType.trim().toLowerCase();
  if (!isClipArtifactContentType(contentType)) {
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      `Unsupported artifact contentType "${artifact.contentType}"`,
    );
  }
  const fileName = sanitizeFileName(artifact.fileName);
  if (typeof artifact.contentBase64 !== 'string' || !artifact.contentBase64.trim()) {
    throw new GatewayMethodError('INVALID_PARAMS', 'artifact.contentBase64 is required');
  }
  const compact = artifact.contentBase64.replace(/\s+/g, '');
  if (compact.length > BASE64_MAX_LENGTH) {
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      `Artifact exceeds the ${CLIP_ARTIFACT_MAX_BYTES}-byte limit`,
    );
  }
  if (!compact || compact.length % 4 !== 0 || !FLAT_BASE64_RE.test(compact)) {
    throw new GatewayMethodError('INVALID_PARAMS', 'artifact.contentBase64 must be valid base64');
  }
  const bytes = Buffer.from(compact, 'base64');
  if (bytes.byteLength === 0) {
    throw new GatewayMethodError('INVALID_PARAMS', 'Artifact cannot be empty');
  }
  if (bytes.byteLength > CLIP_ARTIFACT_MAX_BYTES) {
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      `Artifact is ${bytes.byteLength} bytes; the limit is ${CLIP_ARTIFACT_MAX_BYTES}`,
    );
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return { bytes, contentType, ...(fileName ? { fileName } : {}), sha256 };
}

function evictOverflow(dir: string, list: Clip[]): Clip[] {
  const next = [...list];
  while (next.length > CLIP_HISTORY_LIMIT) {
    // Prefer evicting the oldest unslugged clip so live canonical slugged pages survive rolling history.
    let victimIndex = -1;
    for (let i = next.length - 1; i >= 0; i--) {
      if (!next[i]!.slug) {
        victimIndex = i;
        break;
      }
    }
    if (victimIndex < 0) victimIndex = next.length - 1;
    const [evicted] = next.splice(victimIndex, 1);
    if (evicted) removeBlobIfExists(dir, evicted);
  }
  return next;
}

export function clipPush(principal: Principal, params: unknown): ClipPushResult {
  const dir = ensureLoaded();
  const input = (params ?? {}) as Record<string, unknown>;
  const hasArtifact = input.artifact !== undefined && input.artifact !== null;
  const kind = input.kind ?? (hasArtifact ? 'artifact' : 'text');
  if (kind !== 'text' && kind !== 'link' && kind !== 'artifact')
    throw new GatewayMethodError('INVALID_PARAMS', "kind must be 'text', 'link', or 'artifact'");
  if (kind !== 'artifact' && hasArtifact) {
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      "artifact payload is only valid when kind is 'artifact'",
    );
  }
  if (kind === 'artifact' && !hasArtifact) {
    throw new GatewayMethodError('INVALID_PARAMS', "artifact is required when kind is 'artifact'");
  }

  const label = optionalText(input.label, 'label', CLIP_LABEL_MAX_LENGTH);
  const source = optionalText(input.source, 'source', CLIP_SOURCE_MAX_LENGTH);
  const sourceKind = parseSourceKind(input.sourceKind);
  const tags = parseTags(input.tags);
  const slug = parseSlug(input.slug);
  const visibility = parseVisibility(input.visibility);

  let text: string;
  let decodedArtifact: ReturnType<typeof decodeArtifactInput> | undefined;

  if (kind === 'artifact') {
    decodedArtifact = decodeArtifactInput(input.artifact);
    const rawCaption =
      typeof input.text === 'string' && input.text.trim()
        ? input.text.trim()
        : (label ?? decodedArtifact.fileName ?? 'Artifact');
    const captionBytes = Buffer.byteLength(rawCaption, 'utf8');
    if (captionBytes > CLIP_TEXT_MAX_BYTES) {
      throw new GatewayMethodError(
        'INVALID_PARAMS',
        `Clip text is ${captionBytes} bytes; the limit is ${CLIP_TEXT_MAX_BYTES}`,
      );
    }
    text = redactLogContent(rawCaption);
    const storedBytes = Buffer.byteLength(text, 'utf8');
    if (storedBytes > CLIP_TEXT_MAX_BYTES) {
      throw new GatewayMethodError(
        'INVALID_PARAMS',
        `Clip text is ${storedBytes} bytes after redaction; the limit is ${CLIP_TEXT_MAX_BYTES}`,
      );
    }
  } else {
    if (typeof input.text !== 'string' || !input.text.trim())
      throw new GatewayMethodError('INVALID_PARAMS', 'text is required');
    const bytes = Buffer.byteLength(input.text, 'utf8');
    if (bytes > CLIP_TEXT_MAX_BYTES)
      throw new GatewayMethodError(
        'INVALID_PARAMS',
        `Clip text is ${bytes} bytes; the limit is ${CLIP_TEXT_MAX_BYTES}`,
      );
    if (kind === 'link' && !clipLinkUrl(input.text))
      throw new GatewayMethodError(
        'INVALID_PARAMS',
        'A link clip must be one http(s) or Farmslot URL',
      );
    text = redactLogContent(kind === 'link' ? input.text.trim() : input.text);
    // Redaction markers can be longer than what they replace, so the stored text is checked too.
    const storedBytes = Buffer.byteLength(text, 'utf8');
    if (storedBytes > CLIP_TEXT_MAX_BYTES)
      throw new GatewayMethodError(
        'INVALID_PARAMS',
        `Clip text is ${storedBytes} bytes after redaction; the limit is ${CLIP_TEXT_MAX_BYTES}`,
      );
  }

  const now = new Date().toISOString();
  const existingIndex = slug ? clips.findIndex((entry) => entry.slug === slug) : -1;
  const existing = existingIndex >= 0 ? clips[existingIndex] : undefined;
  const id = existing ? existing.id : randomUUID();

  let artifactMeta: ClipArtifact | undefined;
  if (decodedArtifact) {
    ensureClipsDirs(dir);
    const nextBlobPath = blobFilePathFor(dir, id, decodedArtifact.contentType);
    atomicWriteFile(nextBlobPath, decodedArtifact.bytes);
    // If an updated slugged clip switched MIME/extension, remove the old blob file.
    if (existing?.artifact && existing.artifact.contentType !== decodedArtifact.contentType) {
      removeBlobIfExists(dir, existing);
    }
    artifactMeta = {
      contentType: decodedArtifact.contentType,
      ...(decodedArtifact.fileName ? { fileName: decodedArtifact.fileName } : {}),
      byteLength: decodedArtifact.bytes.byteLength,
      sha256: decodedArtifact.sha256,
      path: `/api/clips/${id}/content`,
    };
  } else if (existing?.artifact) {
    // Slugged clip replaced with non-artifact text/link: clean up its old artifact blob.
    removeBlobIfExists(dir, existing);
  }

  const clip: Clip = {
    id,
    kind,
    text,
    ...(label ? { label: redactLogContent(label) } : {}),
    principalId: principal.id,
    ...(source ? { source } : {}),
    ...(sourceKind ? { sourceKind } : {}),
    ...(tags ? { tags } : {}),
    ...(slug ? { slug } : {}),
    visibility,
    ...(artifactMeta ? { artifact: artifactMeta } : {}),
    createdAt: existing ? existing.createdAt : now,
    ...(existing ? { updatedAt: now } : {}),
  };

  const withoutExisting = existing ? clips.filter((entry) => entry.id !== existing.id) : clips;
  clips = evictOverflow(dir, [clip, ...withoutExisting]);
  persistIndex(dir);
  resourceRevisions.advance({ family: 'clipboard', scope: 'farm' });
  return { clip };
}

/** Newest first. */
export function clipList(): ClipListResult {
  ensureLoaded();
  return { clips: [...clips] };
}

/** Validates an incoming `:idOrSlug` path parameter strictly before lookup. */
export function isValidClipLookupKey(idOrSlug: string): boolean {
  return CLIP_ID_RE.test(idOrSlug) || isValidClipSlug(idOrSlug);
}

/** Resolve a clip by UUID or lowercase slug. */
export function findClipByIdOrSlug(idOrSlug: string): Clip | undefined {
  if (!isValidClipLookupKey(idOrSlug)) return undefined;
  ensureLoaded();
  return clips.find((entry) => entry.id === idOrSlug || entry.slug === idOrSlug);
}

/** Read a clip artifact's bytes from disk with symlink/path-confinement guards. */
export async function readClipArtifactBytes(clip: Clip): Promise<Buffer | undefined> {
  if (!clip.artifact) return undefined;
  if (!CLIP_ID_RE.test(clip.id) || !isClipArtifactContentType(clip.artifact.contentType)) {
    return undefined;
  }
  const dir = ensureLoaded();
  const baseDir = blobsDirPath(dir);
  const filePath = blobFilePathFor(dir, clip.id, clip.artifact.contentType);
  let resolvedBase: string;
  let resolvedTarget: string;
  try {
    [resolvedBase, resolvedTarget] = await Promise.all([realpath(baseDir), realpath(filePath)]);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('Clip artifact path escaped clips directory');
  }
  const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const bytes = await handle.readFile();
    if (bytes.byteLength > CLIP_ARTIFACT_MAX_BYTES) {
      throw new Error('Clip artifact exceeds maximum size');
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

export function setClipsDirForTests(dir: string | undefined): void {
  clipsDirOverride = dir;
  loadedDir = undefined;
  clips = [];
}

export function reloadClipsForTests(): void {
  loadedDir = undefined;
  clips = [];
  ensureLoaded();
}

export function clearClipsForTests(): void {
  const dir = resolveClipsDir();
  clips = [];
  loadedDir = undefined;
  rmSync(dir, { recursive: true, force: true });
}
