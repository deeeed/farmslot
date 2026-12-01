import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

import {
  isNativeAttachmentKind,
  isNativeAttachmentMime,
  NATIVE_ATTACHMENT_CHUNK_BYTES,
  NATIVE_ATTACHMENT_MAX_BYTES,
  NATIVE_ATTACHMENT_MAX_COUNT,
  nativeAttachmentChunkCount,
  nativeAttachmentExtension,
  type NativeAttachmentKind,
  nativeAttachmentKindForMime,
  type NativeAttachmentMime,
  type NativeChatAttachmentInput,
  type NativeChatAttachmentRef,
  type NativeSessionAttachmentUploadResult,
  normalizeNativeAttachmentMime,
  sanitizeNativeAttachmentFilename,
} from '@farmslot/protocol';

import { privateDirectory } from './storage.js';
import type { NativeAdapterAttachment } from './types.js';

export interface NativeAttachmentChunkPayload {
  attachmentId: string;
  filename: string;
  mimeType: string;
  byteLength: number;
  chunkIndex: number;
  chunkCount: number;
  contentBase64: string;
}

interface PendingUpload {
  sessionId: string;
  attachmentId: string;
  filename: string;
  mimeType: NativeAttachmentMime;
  kind: NativeAttachmentKind;
  byteLength: number;
  chunks: Array<Buffer | undefined>;
  updatedAt: number;
}

interface StoredAttachmentMetadata {
  attachmentId: string;
  filename: string;
  mimeType: NativeAttachmentMime;
  kind: NativeAttachmentKind;
  byteLength: number;
  storedName: string;
  sha256: string;
  createdAt: number;
}

const PENDING_UPLOAD_TTL_MS = 10 * 60 * 1000;
const PENDING_UPLOAD_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
export const NATIVE_SESSION_STAGED_MAX_BYTES = 64 * 1024 * 1024;
const STAGED_ATTACHMENT_STALE_MS = 6 * 60 * 60 * 1000;
const ATTACHMENT_ID_MAX_CHARS = 128;
const STORED_NAME_PATTERN =
  /^att-[0-9a-f]{24}\.(png|jpg|gif|webp|mp3|wav|m4a|webm|ogg|flac|pdf|txt|md|csv|json|xml)$/;

function hasPrefix(bytes: Buffer, signature: readonly number[]): boolean {
  if (bytes.byteLength < signature.length) return false;
  for (let i = 0; i < signature.length; i += 1) {
    if (bytes[i] !== signature[i]) return false;
  }
  return true;
}

/**
 * Verify file magic bytes for binary image and PDF attachments before staging,
 * so misnamed plain text or corrupt files are rejected at upload time rather than
 * failing inside the runner API turn.
 */
export function validateNativeAttachmentMagicBytes(
  mimeType: NativeAttachmentMime,
  bytes: Buffer,
  filename?: string,
): void {
  const label = filename ? `"${filename}"` : 'attachment';
  switch (mimeType) {
    case 'image/png':
      if (!hasPrefix(bytes, [0x89, 0x50, 0x4e, 0x47])) {
        throw new Error(`Attachment ${label} does not have a valid PNG header`);
      }
      return;
    case 'image/jpeg':
      if (!hasPrefix(bytes, [0xff, 0xd8, 0xff])) {
        throw new Error(`Attachment ${label} does not have a valid JPEG header`);
      }
      return;
    case 'image/gif':
      if (!hasPrefix(bytes, [0x47, 0x49, 0x46, 0x38])) {
        throw new Error(`Attachment ${label} does not have a valid GIF header`);
      }
      return;
    case 'image/webp':
      if (
        bytes.byteLength < 12 ||
        !hasPrefix(bytes, [0x52, 0x49, 0x46, 0x46]) ||
        bytes.subarray(8, 12).toString('ascii') !== 'WEBP'
      ) {
        throw new Error(`Attachment ${label} does not have a valid WebP header`);
      }
      return;
    case 'application/pdf':
      if (!hasPrefix(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) {
        throw new Error(`Attachment ${label} does not have a valid PDF header`);
      }
      return;
    default:
      return;
  }
}

export function attachmentDigest(attachmentId: string): string {
  return createHash('sha256').update(attachmentId).digest('hex').slice(0, 24);
}

export function attachmentStoredName(attachmentId: string, mimeType: NativeAttachmentMime): string {
  return `att-${attachmentDigest(attachmentId)}.${nativeAttachmentExtension(mimeType)}`;
}

export function attachmentMetadataName(attachmentId: string): string {
  return `att-${attachmentDigest(attachmentId)}.meta.json`;
}

export function expectedNativeAttachmentChunkBytes(byteLength: number, chunkIndex: number): number {
  const start = chunkIndex * NATIVE_ATTACHMENT_CHUNK_BYTES;
  return Math.min(NATIVE_ATTACHMENT_CHUNK_BYTES, byteLength - start);
}

export interface ValidatedNativeAttachmentChunk {
  attachmentId: string;
  filename: string;
  mimeType: NativeAttachmentMime;
  kind: NativeAttachmentKind;
  byteLength: number;
  chunkIndex: number;
  chunkCount: number;
  chunk: Buffer;
}

export function validateNativeAttachmentChunk(
  params: NativeAttachmentChunkPayload,
): ValidatedNativeAttachmentChunk {
  const attachmentId = typeof params.attachmentId === 'string' ? params.attachmentId.trim() : '';
  if (!attachmentId || attachmentId.length > ATTACHMENT_ID_MAX_CHARS) {
    throw new Error('Attachment upload requires a valid attachmentId');
  }
  const mimeType = normalizeNativeAttachmentMime(params.mimeType, params.filename);
  if (!mimeType) {
    throw new Error(
      `Unsupported attachment type ${params.mimeType || '(none)'}; allowed types are images, audio, and documents.`,
    );
  }
  if (!Number.isInteger(params.byteLength) || params.byteLength <= 0) {
    throw new Error(`Attachment byteLength must be a positive integer (got ${params.byteLength})`);
  }
  if (params.byteLength > NATIVE_ATTACHMENT_MAX_BYTES) {
    throw new Error(
      `Attachment is ${params.byteLength} bytes; maximum allowed size is ${NATIVE_ATTACHMENT_MAX_BYTES} bytes.`,
    );
  }
  const chunkCount = nativeAttachmentChunkCount(params.byteLength);
  if (params.chunkCount !== chunkCount) {
    throw new Error(
      `Attachment of ${params.byteLength} bytes requires ${chunkCount} chunk(s), got ${params.chunkCount}`,
    );
  }
  if (
    !Number.isInteger(params.chunkIndex) ||
    params.chunkIndex < 0 ||
    params.chunkIndex >= chunkCount
  ) {
    throw new Error(`chunkIndex ${params.chunkIndex} is outside 0..${chunkCount - 1}`);
  }
  if (typeof params.contentBase64 !== 'string') {
    throw new Error('Attachment chunk contentBase64 must be a string');
  }
  const chunk = Buffer.from(params.contentBase64, 'base64');
  const expected = expectedNativeAttachmentChunkBytes(params.byteLength, params.chunkIndex);
  if (chunk.byteLength !== expected) {
    throw new Error(
      `Chunk ${params.chunkIndex} decoded to ${chunk.byteLength} bytes, expected ${expected}`,
    );
  }
  return {
    attachmentId,
    filename: sanitizeNativeAttachmentFilename(params.filename, mimeType),
    mimeType,
    kind: nativeAttachmentKindForMime(mimeType),
    byteLength: params.byteLength,
    chunkIndex: params.chunkIndex,
    chunkCount,
    chunk,
  };
}

function resolveInsideDirectory(directory: string, filename: string): string {
  const base = resolve(directory);
  const candidate = resolve(base, filename);
  const rel = relative(base, candidate);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || rel.includes(sep)) {
    throw new Error('Attachment path escaped session staging directory');
  }
  return candidate;
}

function writePrivateFileAtomic(targetPath: string, data: Buffer | string): void {
  const tempPath = `${targetPath}.tmp.${randomUUID()}`;
  let fd: number | undefined = openSync(tempPath, 'w', 0o600);
  try {
    writeFileSync(fd, data);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    chmodSync(tempPath, 0o600);
    renameSync(tempPath, targetPath);
    chmodSync(targetPath, 0o600);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch (closeError) {
        // Ignore only EBADF if the descriptor was already invalidated; rethrow unexpected errors.
        if ((closeError as NodeJS.ErrnoException).code !== 'EBADF') throw closeError;
      }
    }
    rmSync(tempPath, { force: true });
    throw error;
  }
}

export interface NativeAttachmentStoreOptions {
  /** Override per-session staged total byte ceiling (defaults to 64 MiB). */
  maxSessionStagedBytes?: number;
}

/**
 * Execution-node attachment staging scoped per native session.
 * All files are written with 0600 permissions inside a 0700 directory using
 * hash-derived filenames so client strings never reach filesystem paths.
 */
export class NativeAttachmentStore {
  private readonly pending = new Map<string, PendingUpload>();
  private readonly attachmentsRoot: string;
  private readonly maxSessionStagedBytes: number;

  constructor(sessionsRoot: string, options?: NativeAttachmentStoreOptions) {
    this.attachmentsRoot = join(resolve(sessionsRoot), 'attachments');
    this.maxSessionStagedBytes = options?.maxSessionStagedBytes ?? NATIVE_SESSION_STAGED_MAX_BYTES;
  }

  sessionDirectory(sessionId: string): string {
    if (
      !sessionId ||
      sessionId.includes('/') ||
      sessionId.includes('\\') ||
      sessionId.includes('..')
    ) {
      throw new Error('Invalid session ID for attachment storage');
    }
    return resolveInsideDirectory(this.attachmentsRoot, sessionId);
  }

  private pendingKey(sessionId: string, attachmentId: string): string {
    return `${sessionId}:${attachmentId}`;
  }

  private receivedBytes(entry: PendingUpload): number {
    return entry.chunks.reduce((total, chunk) => total + (chunk?.byteLength ?? 0), 0);
  }

  private sweepPending(now = Date.now()): void {
    for (const [key, entry] of this.pending) {
      if (now - entry.updatedAt > PENDING_UPLOAD_TTL_MS) this.pending.delete(key);
    }
  }

  private enforcePendingCeiling(): void {
    let total = 0;
    for (const entry of this.pending.values()) total += this.receivedBytes(entry);
    if (total <= PENDING_UPLOAD_MAX_TOTAL_BYTES) return;
    const oldest = [...this.pending.entries()].sort(([, a], [, b]) => a.updatedAt - b.updatedAt);
    for (const [key, entry] of oldest) {
      if (total <= PENDING_UPLOAD_MAX_TOTAL_BYTES) break;
      total -= this.receivedBytes(entry);
      this.pending.delete(key);
    }
  }

  sweepStaleSessionFiles(sessionId: string, now = Date.now()): string[] {
    const dir = this.sessionDirectory(sessionId);
    if (!existsSync(dir)) return [];
    const removed: string[] = [];
    for (const name of readdirSync(dir)) {
      if (!STORED_NAME_PATTERN.test(name) && !/^att-[0-9a-f]{24}\.meta\.json$/.test(name)) continue;
      const full = join(dir, name);
      try {
        const info = statSync(full);
        if (now - info.mtimeMs >= STAGED_ATTACHMENT_STALE_MS) {
          rmSync(full, { force: true });
          removed.push(name);
        }
      } catch (error) {
        // Another cleanup may remove a stale file between readdirSync and statSync/rmSync.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    return removed;
  }

  /**
   * Sweep stale or orphaned session attachment directories (called at host startup).
   * Any session directory not in `activeSessionIds` (when provided) is removed outright;
   * active session directories have stale files pruned.
   */
  sweepStaleSessions(activeSessionIds?: ReadonlySet<string>, now = Date.now()): string[] {
    if (!existsSync(this.attachmentsRoot)) return [];
    const removedSessions: string[] = [];
    for (const name of readdirSync(this.attachmentsRoot)) {
      let sessionDir: string;
      try {
        sessionDir = this.sessionDirectory(name);
      } catch {
        continue;
      }
      let info;
      try {
        info = statSync(sessionDir);
      } catch (error) {
        // Concurrent deletion of a session directory between readdirSync and statSync.
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      if (!info.isDirectory()) continue;
      if (activeSessionIds && !activeSessionIds.has(name)) {
        this.cleanupSession(name);
        removedSessions.push(name);
        continue;
      }
      this.sweepStaleSessionFiles(name, now);
      try {
        if (readdirSync(sessionDir).length === 0) {
          rmSync(sessionDir, { recursive: true, force: true });
          removedSessions.push(name);
        }
      } catch (error) {
        // Concurrent deletion of the directory while checking emptiness.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    return removedSessions;
  }

  private sessionStagedBytes(sessionDir: string, excludeStoredName?: string): number {
    if (!existsSync(sessionDir)) return 0;
    let total = 0;
    for (const name of readdirSync(sessionDir)) {
      if (!STORED_NAME_PATTERN.test(name) || name === excludeStoredName) continue;
      const full = join(sessionDir, name);
      try {
        const info = statSync(full);
        if (info.isFile()) total += info.size;
      } catch (error) {
        // Ignore only ENOENT when a staged file is concurrently deleted.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    return total;
  }

  uploadChunk(
    sessionId: string,
    payload: NativeAttachmentChunkPayload,
    now = Date.now(),
  ): NativeSessionAttachmentUploadResult {
    const validated = validateNativeAttachmentChunk(payload);
    this.sweepPending(now);
    const key = this.pendingKey(sessionId, validated.attachmentId);
    const existing = this.pending.get(key);
    const entry: PendingUpload =
      existing &&
      existing.byteLength === validated.byteLength &&
      existing.mimeType === validated.mimeType
        ? existing
        : {
            sessionId,
            attachmentId: validated.attachmentId,
            filename: validated.filename,
            mimeType: validated.mimeType,
            kind: validated.kind,
            byteLength: validated.byteLength,
            chunks: [],
            updatedAt: now,
          };
    entry.filename = validated.filename;
    entry.chunks.length = validated.chunkCount;
    entry.chunks[validated.chunkIndex] = validated.chunk;
    entry.updatedAt = now;
    this.pending.set(key, entry);
    this.enforcePendingCeiling();

    const receivedBytes = this.receivedBytes(entry);
    if (receivedBytes < validated.byteLength) {
      return {
        attachmentId: validated.attachmentId,
        complete: false,
        receivedBytes,
        byteLength: validated.byteLength,
        filename: validated.filename,
        mimeType: validated.mimeType,
        kind: validated.kind,
      };
    }

    this.pending.delete(key);
    const bytes = Buffer.concat(entry.chunks.map((chunk) => chunk ?? Buffer.alloc(0)));
    if (bytes.byteLength !== validated.byteLength) {
      throw new Error(
        `Assembled attachment size ${bytes.byteLength} did not match declared byteLength ${validated.byteLength}`,
      );
    }
    validateNativeAttachmentMagicBytes(validated.mimeType, bytes, validated.filename);

    privateDirectory(this.attachmentsRoot);
    const sessionDir = this.sessionDirectory(sessionId);
    privateDirectory(sessionDir);
    this.sweepStaleSessionFiles(sessionId, now);

    const storedName = attachmentStoredName(validated.attachmentId, validated.mimeType);
    const storedPath = resolveInsideDirectory(sessionDir, storedName);
    const metaPath = resolveInsideDirectory(
      sessionDir,
      attachmentMetadataName(validated.attachmentId),
    );
    const reused = existsSync(storedPath);
    const existingBytes = this.sessionStagedBytes(sessionDir, reused ? storedName : undefined);
    if (existingBytes + bytes.byteLength > this.maxSessionStagedBytes) {
      throw new Error(
        `Session staged attachment limit (${this.maxSessionStagedBytes} bytes) exceeded; remove attachments or start a new session.`,
      );
    }
    const sha256 = createHash('sha256').update(bytes).digest('hex');

    writePrivateFileAtomic(storedPath, bytes);
    const metadata: StoredAttachmentMetadata = {
      attachmentId: validated.attachmentId,
      filename: validated.filename,
      mimeType: validated.mimeType,
      kind: validated.kind,
      byteLength: bytes.byteLength,
      storedName,
      sha256,
      createdAt: now,
    };
    writePrivateFileAtomic(metaPath, JSON.stringify(metadata));

    return {
      attachmentId: validated.attachmentId,
      complete: true,
      receivedBytes: bytes.byteLength,
      byteLength: bytes.byteLength,
      filename: validated.filename,
      mimeType: validated.mimeType,
      kind: validated.kind,
      storedName,
      sha256,
      reused,
    };
  }

  /**
   * Resolve staged attachments by `attachmentId` for a session. Never trusts client paths or MIME
   * types — all fields come from the session's own staged metadata and verified on-disk file.
   */
  resolveForSend(
    sessionId: string,
    inputs: readonly NativeChatAttachmentInput[],
  ): NativeAdapterAttachment[] {
    if (inputs.length > NATIVE_ATTACHMENT_MAX_COUNT) {
      throw new Error(
        `Too many attachments (${inputs.length}); at most ${NATIVE_ATTACHMENT_MAX_COUNT} attachments per message.`,
      );
    }
    const sessionDir = this.sessionDirectory(sessionId);
    const seen = new Set<string>();
    const resolved: NativeAdapterAttachment[] = [];

    for (const input of inputs) {
      const attachmentId = typeof input?.attachmentId === 'string' ? input.attachmentId.trim() : '';
      if (!attachmentId || attachmentId.length > ATTACHMENT_ID_MAX_CHARS) {
        throw new Error('Each attachment requires a valid attachmentId');
      }
      if (seen.has(attachmentId)) {
        throw new Error(`Duplicate attachmentId ${attachmentId}`);
      }
      seen.add(attachmentId);

      const metaPath = resolveInsideDirectory(sessionDir, attachmentMetadataName(attachmentId));
      if (!existsSync(metaPath)) {
        throw new Error(
          `Staged attachment ${attachmentId} is missing or expired; please re-attach it.`,
        );
      }
      const metadata = JSON.parse(
        readFileSync(metaPath, 'utf8'),
      ) as Partial<StoredAttachmentMetadata>;
      if (
        metadata.attachmentId !== attachmentId ||
        typeof metadata.storedName !== 'string' ||
        !STORED_NAME_PATTERN.test(metadata.storedName) ||
        typeof metadata.mimeType !== 'string' ||
        !isNativeAttachmentMime(metadata.mimeType) ||
        !isNativeAttachmentKind(metadata.kind) ||
        typeof metadata.filename !== 'string' ||
        typeof metadata.byteLength !== 'number' ||
        typeof metadata.sha256 !== 'string'
      ) {
        throw new Error(`Staged attachment ${attachmentId} metadata is invalid`);
      }
      const storedPath = resolveInsideDirectory(sessionDir, metadata.storedName);
      if (!existsSync(storedPath)) {
        throw new Error(
          `Staged attachment ${attachmentId} file is no longer available; please re-attach it.`,
        );
      }
      const info = statSync(storedPath);
      if (!info.isFile() || info.size !== metadata.byteLength) {
        throw new Error(`Staged attachment ${attachmentId} failed integrity check`);
      }
      // Verify the staged file is readable before reserving a turn command.
      const readFd = openSync(storedPath, 'r');
      closeSync(readFd);
      resolved.push({
        attachmentId: metadata.attachmentId,
        filename: metadata.filename,
        mimeType: metadata.mimeType,
        kind: metadata.kind,
        byteLength: metadata.byteLength,
        storedPath,
        sha256: metadata.sha256,
      });
    }
    return resolved;
  }

  cleanupSession(sessionId: string): void {
    for (const [key, entry] of this.pending) {
      if (entry.sessionId === sessionId) this.pending.delete(key);
    }
    const sessionDir = this.sessionDirectory(sessionId);
    try {
      rmSync(sessionDir, { recursive: true, force: true });
    } catch (error) {
      // A session with no staged attachments or already-cleaned directory is expected to be absent.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

export function toPublicAttachmentRefs(
  attachments: readonly NativeAdapterAttachment[] | undefined,
): NativeChatAttachmentRef[] | undefined {
  if (!attachments?.length) return undefined;
  return attachments.map((att) => ({
    attachmentId: att.attachmentId,
    filename: att.filename,
    mimeType: att.mimeType,
    kind: att.kind,
    byteLength: att.byteLength,
    sha256: att.sha256,
  }));
}
