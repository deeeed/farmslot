// slot-io.ts — Transport abstraction for local/remote slot file operations.
// Local: Node fs. Remote: agent RPC or SSH.
// All functions accept a SlotLocality context (SlotVars satisfies this).

import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import {
  chmod as fsChmod,
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile as fsWriteFile,
} from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { type FSWatcher, watch } from 'chokidar';

import { expandTilde } from '@farmslot/capabilities/fs-watch';
import {
  FILE_TRANSFER_CHUNK_MAX_BYTES,
  FILE_TRANSFER_CHUNK_RPC_TIMEOUT_MS,
  FILE_TRANSFER_SMALL_FILE_THRESHOLD_BYTES,
  type FileTransferPhase,
  NODE_FS_READ_FILES_MAX_FILES,
  NODE_LINK_LIMITS,
  type NodeFsReadChunkParams,
  type NodeFsReadChunkResult,
  type NodeFsReadFilesResult,
} from '@farmslot/protocol';

import { getNode } from '../fleet/machine-registry.js';
import { usesNodeLink } from '../fleet/node-link-policy.js';
import {
  assertNodeReconnectCurrent,
  isNodeTransportUnavailableError,
  NodeTransportUnavailableError,
  sendNodeRequest,
  waitForNode,
} from '../fleet/node-rpc.js';
import { gatewayChokidarOptions } from '../utils/chokidar-options.js';

import { isLocal } from './exec.js';
import { sha256File } from './file-hash.js';
import {
  AggregateTransferSession,
  copyFileChunked,
  emitFileTransferProgress,
  endFileTransferSession,
  FileTransferCancelledError,
  FileTransferIdleTimeoutError,
  readRemoteFileChunkedToBuffer,
  startFileTransferSession,
} from './file-transfer.js';
import { assertHeavyWriteRoom } from './heavy-write-room.js';
import { replaceReadOnlyDestination } from './owned-copy.js';
import { nodePathParams } from './remote-paths.js';

export const MAX_ARTIFACT_TREE_DEPTH = 12;
// Subset of SlotVars — SlotVars satisfies this via structural typing
export interface SlotLocality {
  host: string;
  machine: string;
  sshTarget: string;
  /** Trusted server-side transport for operations bound to an execution owner. */
  nodeRequest?: (
    method: string,
    params: unknown,
    options?: { timeout?: number; requireSameConnection?: boolean },
  ) => Promise<unknown>;
  /** Files one read fetched together: the content, or null for a file that does not exist. */
  prefetched?: ReadonlyMap<string, string | null>;
}

export type SlotCopyAdmission = (sourcePath: string, destinationPath: string) => Promise<boolean>;

export interface SlotCopyDirOptions {
  /** Acquisition may inventory a file without downloading its payload yet. */
  beforeCopy?: SlotCopyAdmission;
  /** Artifact refresh keeps matching files instead of downloading them again. */
  skipUnchanged?: boolean;
  excludeTopLevel?: string[];
  excludeRelativePaths?: string[];
  /**
   * When set, per-file copy failures are reported via the callback and the
   * walk continues. Without this, the first per-file failure throws
   * SlotCopyDirEntryError. Use for best-effort artifact collection (slot.release)
   * where one transient EACCES on a screenshot must not abort the whole copy.
   */
  onEntryFailure?: (err: SlotCopyDirEntryError) => void;
  /**
   * A symlink whose real path stays inside the copied root is copied as its
   * target (a file's content, a directory walked in place). One that dangles,
   * escapes the root, or loops back onto an ancestor is skipped and reported
   * here (and logged), instead of failing the copy. Remote copies never see a
   * dangling link: the node's fs.list omits it, so it is dropped unreported.
   */
  onSkippedLink?: (link: SlotCopyDirSkippedLink) => void;
  /** Progress phase for large remote files (default download). */
  phase?: FileTransferPhase;
  runId?: string;
  slotId?: string;
  labelPrefix?: string;
}

export interface SlotCopyDirSkippedLink {
  sourcePath: string;
  reason: string;
}

export class SlotCopyDirEntryError extends Error {
  readonly sourcePath: string;
  readonly targetPath: string;
  override readonly cause: unknown;

  constructor(sourcePath: string, targetPath: string, cause: unknown) {
    super(
      `slotCopyDir failed to copy file ${sourcePath} -> ${targetPath}: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    this.name = 'SlotCopyDirEntryError';
    this.sourcePath = sourcePath;
    this.targetPath = targetPath;
    this.cause = cause;
  }
}

/** The gateway's own filesystem: orchestrator copies of task directories, caches. */
export const ORCHESTRATOR_LOCALITY: SlotLocality = {
  host: 'localhost',
  machine: 'local',
  sshTarget: '',
};

function local(ctx: SlotLocality): boolean {
  return (
    (ctx.machine === ORCHESTRATOR_LOCALITY.machine && ctx.host === ORCHESTRATOR_LOCALITY.host) ||
    (isLocal(ctx.host, ctx.machine) && !usesNodeLink(ctx.machine))
  );
}

function requestFor(ctx: SlotLocality): NonNullable<SlotLocality['nodeRequest']> {
  if (ctx.nodeRequest) return ctx.nodeRequest;
  return async (method, params, options) => {
    const node = await waitForNode(ctx.machine, 0);
    assertNodeReconnectCurrent();
    return sendNodeRequest(node, method, params, options);
  };
}

/**
 * A chunk read is idempotent and bound to its connection. When the node's
 * connection closes under it (a node restart), read the same range again on the
 * reconnected node instead of waiting out the transfer's idle budget.
 */
async function readChunkAcrossReconnect(
  ctx: SlotLocality,
  request: NonNullable<SlotLocality['nodeRequest']>,
  params: NodeFsReadChunkParams,
): Promise<NodeFsReadChunkResult> {
  const read = async () =>
    (await request('fs.readChunk', params, {
      timeout: FILE_TRANSFER_CHUNK_RPC_TIMEOUT_MS,
      requireSameConnection: true,
    })) as NodeFsReadChunkResult;
  try {
    return await read();
  } catch (error) {
    if (
      !isNodeTransportUnavailableError(error) ||
      (error.reason !== 'disconnected' && error.reason !== 'not-connected')
    )
      throw error;
    if (!ctx.nodeRequest) await waitForNode(ctx.machine);
    return read();
  }
}

async function assertConcreteDirRoot(
  dirPath: string,
  resolvePath: (inputPath: string) => Promise<string>,
): Promise<string> {
  const [resolvedDirPath, resolvedParentPath] = await Promise.all([
    resolvePath(dirPath),
    resolvePath(path.dirname(dirPath)),
  ]);
  const expectedResolvedDirPath = path.join(resolvedParentPath, path.basename(dirPath));
  if (resolvedDirPath !== expectedResolvedDirPath) {
    throw new Error(`slotCopyDir refuses symlinked root ${dirPath}`);
  }
  return resolvedDirPath;
}

// ─── slotReadFile ───

export async function slotReadFile(ctx: SlotLocality, filePath: string): Promise<string> {
  const held = ctx.prefetched?.get(filePath);
  if (held !== undefined) {
    if (held !== null) return held;
    throw Object.assign(new Error(`ENOENT: no such file or directory, open '${filePath}'`), {
      code: 'ENOENT',
    });
  }
  if (local(ctx)) {
    return readFile(filePath, 'utf-8');
  }
  const result = (await requestFor(ctx)('fs.read', {
    ...nodePathParams(filePath),
  })) as { content: string };
  return result.content;
}

/** Up to `length` bytes at `offset`, with the file's size and incarnation; one node request. */
export async function slotReadRange(
  ctx: SlotLocality,
  filePath: string,
  offset: number,
  length: number,
): Promise<{ bytes: Buffer; size: number; fileIdentity?: string }> {
  if (local(ctx)) {
    const handle = await open(filePath, 'r');
    try {
      const info = await handle.stat();
      const toRead = Math.max(0, Math.min(length, info.size - offset));
      const buffer = Buffer.alloc(toRead);
      const { bytesRead } = await handle.read(buffer, 0, toRead, offset);
      return {
        bytes: buffer.subarray(0, bytesRead),
        size: info.size,
        fileIdentity: `${info.dev}:${info.ino}`,
      };
    } finally {
      await handle.close();
    }
  }
  const chunk = (await requestFor(ctx)('fs.readChunk', {
    ...nodePathParams(filePath),
    offset,
    length,
  })) as NodeFsReadChunkResult;
  return {
    bytes: Buffer.from(chunk.content, 'base64'),
    size: chunk.size,
    fileIdentity: chunk.fileIdentity,
  };
}

export async function slotRealpath(ctx: SlotLocality, filePath: string): Promise<string> {
  if (local(ctx)) return realpath(expandTilde(filePath));
  const result = (await requestFor(ctx)('fs.realpath', {
    ...nodePathParams(filePath),
  })) as { path: string };
  return result.path;
}

// ─── slotFileExists ───

export async function slotFileExists(ctx: SlotLocality, filePath: string): Promise<boolean> {
  const held = ctx.prefetched?.get(filePath);
  if (held !== undefined) return held !== null;
  if (local(ctx)) {
    return existsSync(expandTilde(filePath));
  }
  const result = (await requestFor(ctx)('fs.exists', {
    ...nodePathParams(filePath),
  })) as { exists: boolean };
  return result.exists;
}

/**
 * After a failed read or listing, the existence check the one-request path skipped: null
 * where `slotFileExists` is false (a dangling symlink, a parent that is a file), so absence
 * means what it meant before. Costs a request only on the failure path.
 */
async function absentOrThrow(ctx: SlotLocality, target: string, error: unknown): Promise<null> {
  if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return null;
  if (!(await slotFileExists(ctx, target))) return null;
  throw error;
}

/**
 * An optional file in one request instead of an existence check and a read: null when
 * `slotFileExists` would be false. A file that exists but cannot be read still throws.
 */
export async function slotReadFileIfExists(
  ctx: SlotLocality,
  filePath: string,
): Promise<string | null> {
  try {
    return await slotReadFile(ctx, filePath);
  } catch (error) {
    return absentOrThrow(ctx, filePath, error);
  }
}

/** Machines whose batch read failed once already: the fallback is logged once per machine. */
const batchFallbackWarned = new Set<string>();

/**
 * The same locality, holding the files a read is about to ask for, fetched in one node request.
 * Only content and absence are held: a file that fails to read, every file on a node that does
 * not declare `batchReads`, and every local file are read one by one as before.
 */
export async function slotPrefetchFiles<T extends SlotLocality>(
  ctx: T,
  filePaths: readonly string[],
): Promise<T> {
  const wanted = [...new Set(filePaths)]
    .filter((file) => !ctx.prefetched?.has(file))
    .slice(0, NODE_FS_READ_FILES_MAX_FILES);
  if (
    local(ctx) ||
    wanted.length < 2 ||
    getNode(ctx.machine)?.observationCapabilities?.batchReads !== 1
  )
    return ctx;
  let result: NodeFsReadFilesResult;
  try {
    result = (await requestFor(ctx)('fs.readFiles', {
      files: wanted.map((file) => nodePathParams(file)),
    })) as NodeFsReadFilesResult;
  } catch (error) {
    // The reads that follow ask one by one and report the failure themselves.
    if (!batchFallbackWarned.has(ctx.machine)) {
      batchFallbackWarned.add(ctx.machine);
      console.warn(
        `[slot-io] fs.readFiles failed on ${ctx.machine}; reading files one by one: ${(error as Error).message}`,
      );
    }
    return ctx;
  }
  const prefetched = new Map(ctx.prefetched);
  wanted.forEach((file, index) => {
    const entry = result.files[index];
    if (entry && 'content' in entry) prefetched.set(file, entry.content);
    else if (entry && 'missing' in entry) prefetched.set(file, null);
  });
  return { ...ctx, prefetched };
}

// ─── slotListDir ───

export async function slotListDir(ctx: SlotLocality, dirPath: string): Promise<string[]> {
  if (local(ctx)) {
    return readdir(dirPath);
  }
  const result = (await requestFor(ctx)('fs.list', {
    ...nodePathParams(dirPath),
  })) as { entries: Array<{ name: string }> };
  return result.entries.map((e) => e.name);
}

export interface SlotFileEntry {
  name: string;
  /** Size and mtime are set for regular files only. */
  size?: number;
  /** Absent from nodes that predate it; callers then cannot tell an unchanged file. */
  mtimeMs?: number;
}

/**
 * The entries `slotListDir` returns, with size and modification time for regular files, in
 * one request. Null when `slotFileExists` would be false for the directory.
 */
export async function slotListFiles(
  ctx: SlotLocality,
  dirPath: string,
): Promise<SlotFileEntry[] | null> {
  try {
    if (local(ctx)) {
      const entries: SlotFileEntry[] = [];
      for (const name of await readdir(dirPath)) {
        try {
          // stat follows a symlink, as a file read does.
          const info = await stat(path.join(dirPath, name));
          entries.push(info.isFile() ? { name, size: info.size, mtimeMs: info.mtimeMs } : { name });
        } catch {
          // Metadata is optional: an entry that cannot be statted (removed, unsearchable, a
          // dangling link) is listed by name, as slotListDir lists it. A caller that reads it
          // gets the fault then; one that ignores it, as main did, is unaffected.
          entries.push({ name });
        }
      }
      return entries;
    }
    const result = (await requestFor(ctx)('fs.list', nodePathParams(dirPath))) as {
      entries: Array<{ name: string; type: string; size?: number; mtimeMs?: number }>;
    };
    return result.entries.map(({ name, type, size, mtimeMs }) =>
      type === 'file' ? { name, size, mtimeMs } : { name },
    );
  } catch (error) {
    return absentOrThrow(ctx, dirPath, error);
  }
}

// ─── slotWriteFile ───

/**
 * Maximum serialized JSON bytes for `fs.write` / `fs.writeFiles` params.
 * Nodes running persistent `node-link` cap their shared WebSocket at
 * `NODE_LINK_LIMITS.frameBytes` (1 MiB); reserving 32 KiB for the outer
 * JSON-RPC envelope ensures no gateway→node write triggers a socket-killing
 * `WS_ERR_UNSUPPORTED_MESSAGE_LENGTH` disconnect.
 */
const NODE_WRITE_FRAME_BUDGET_BYTES = NODE_LINK_LIMITS.frameBytes - 32 * 1024;

export async function slotWriteFile(
  ctx: SlotLocality,
  filePath: string,
  data: string,
): Promise<void> {
  if (local(ctx)) {
    await fsWriteFile(filePath, data, 'utf-8');
    return;
  }
  const params = {
    ...nodePathParams(filePath),
    content: data,
  };
  if (Buffer.byteLength(JSON.stringify(params)) > NODE_WRITE_FRAME_BUDGET_BYTES) {
    await slotWriteFileBuffer(ctx, filePath, Buffer.from(data, 'utf-8'));
    return;
  }
  await requestFor(ctx)('fs.write', params);
}

/** Replace a staged file through the same local/node rename operation. */
export async function slotRenameFile(
  ctx: SlotLocality,
  oldPath: string,
  newPath: string,
): Promise<void> {
  if (local(ctx)) {
    await rename(expandTilde(oldPath), expandTilde(newPath));
    return;
  }
  const root = path.dirname(oldPath);
  await requestFor(ctx)('fs.rename', {
    root,
    oldRelPath: path.basename(oldPath),
    newRelPath: path.relative(root, newPath),
  });
}

/** Write through a staged file so an interrupted write never leaves `targetPath` truncated. */
export async function slotWriteFileAtomic(
  ctx: SlotLocality,
  targetPath: string,
  content: string,
  options: { mode?: number } = {},
): Promise<void> {
  const stagedPath = `${targetPath}.tmp.${process.pid}.${randomUUID()}`;
  try {
    if (options.mode === undefined) await slotWriteFile(ctx, stagedPath, content);
    else await slotWriteFileBuffer(ctx, stagedPath, Buffer.from(content), options);
    await slotRenameFile(ctx, stagedPath, targetPath);
  } catch (err) {
    await slotDeletePath(ctx, stagedPath).catch(() => undefined);
    throw err;
  }
}

export interface SlotWriteFileEntry {
  /** Path relative to baseDir. */
  path: string;
  /** Base64-encoded file content. */
  content: string;
  /** Octal file mode (e.g. 0o755); left unchanged when omitted. */
  mode?: number;
}

// Batch base64 write: materializes a whole file set under baseDir (creating
// parent dirs and applying modes) in bounded node RPCs, instead of a mkdir +
// write + chmod round-trip per file. Batches are split to stay within
// `NODE_WRITE_FRAME_BUDGET_BYTES` so node-link's 1 MiB WS frame limit is never
// exceeded; any individual file larger than a single frame falls back to
// chunked `fs.writeChunk`.
export async function slotWriteFiles(
  ctx: SlotLocality,
  baseDir: string,
  files: SlotWriteFileEntry[],
): Promise<void> {
  if (local(ctx)) {
    for (const file of files) {
      const dest = path.join(expandTilde(baseDir), file.path);
      await mkdir(path.dirname(dest), { recursive: true });
      await fsWriteFile(dest, Buffer.from(file.content, 'base64'));
      if (typeof file.mode === 'number') await fsChmod(dest, file.mode);
    }
    return;
  }
  const request = requestFor(ctx);
  let sentAny = false;
  const sendWithAdmittedGuard = async <T>(fn: () => Promise<T>): Promise<T> => {
    const priorSent = sentAny;
    try {
      const value = await fn();
      sentAny = true;
      return value;
    } catch (error) {
      if (priorSent && error instanceof NodeTransportUnavailableError && error.admitted === false) {
        throw new NodeTransportUnavailableError(error.machine, error.reason, error.message, {
          cause: error,
          writerStopped: true,
        });
      }
      throw error;
    }
  };
  if (files.length === 0) {
    await sendWithAdmittedGuard(() =>
      request('fs.writeFiles', { root: baseDir, relPath: '.', files }),
    );
    return;
  }
  const envelopeBytes = Buffer.byteLength(
    JSON.stringify({ root: baseDir, relPath: '.', files: [] }),
  );
  let batch: SlotWriteFileEntry[] = [];
  let batchBytes = envelopeBytes;
  const flush = async () => {
    if (batch.length === 0) return;
    const currentBatch = batch;
    await sendWithAdmittedGuard(() =>
      request('fs.writeFiles', { root: baseDir, relPath: '.', files: currentBatch }),
    );
    batch = [];
    batchBytes = envelopeBytes;
  };
  for (const file of files) {
    const entryBytes = Buffer.byteLength(JSON.stringify(file)) + 1;
    if (envelopeBytes + entryBytes > NODE_WRITE_FRAME_BUDGET_BYTES) {
      await flush();
      if (path.posix.isAbsolute(file.path)) {
        throw new Error(`slotWriteFiles entry path must be relative: ${file.path}`);
      }
      const normalizedRel = path.posix.normalize(file.path);
      if (normalizedRel === '..' || normalizedRel.startsWith('../')) {
        throw new Error(`slotWriteFiles entry path escapes baseDir: ${file.path}`);
      }
      const fullPath = path.posix.join(baseDir, normalizedRel);
      const parentDir = path.posix.dirname(fullPath);
      await sendWithAdmittedGuard(() => slotMkdir(ctx, parentDir));
      await sendWithAdmittedGuard(() =>
        slotWriteFileBuffer(
          ctx,
          fullPath,
          Buffer.from(file.content, 'base64'),
          typeof file.mode === 'number' ? { mode: file.mode } : undefined,
        ),
      );
      continue;
    }
    if (batch.length > 0 && batchBytes + entryBytes > NODE_WRITE_FRAME_BUDGET_BYTES) {
      await flush();
    }
    batch.push(file);
    batchBytes += entryBytes;
  }
  await flush();
}

// ─── slotMkdir / slotDeletePath / slotStat ───

export async function slotMkdir(ctx: SlotLocality, dirPath: string): Promise<void> {
  if (local(ctx)) {
    await mkdir(dirPath, { recursive: true });
    return;
  }
  await requestFor(ctx)('fs.mkdir', { ...nodePathParams(dirPath) });
}

export async function slotDeletePath(ctx: SlotLocality, targetPath: string): Promise<void> {
  if (local(ctx)) {
    await rm(targetPath, { recursive: true, force: true });
    return;
  }
  await requestFor(ctx)('fs.delete', { ...nodePathParams(targetPath) });
}

export interface SlotStatResult {
  size: number;
  isFile: boolean;
  isDirectory: boolean;
  mtimeMs: number;
}

export async function slotStat(ctx: SlotLocality, targetPath: string): Promise<SlotStatResult> {
  if (local(ctx)) {
    const info = await lstat(targetPath);
    return {
      size: info.size,
      isFile: info.isFile(),
      isDirectory: info.isDirectory(),
      mtimeMs: info.mtimeMs,
    };
  }
  return (await requestFor(ctx)('fs.stat', {
    ...nodePathParams(targetPath),
  })) as SlotStatResult;
}

// ─── slotCopyFile ───
// Copy a single file from slot to a local destination.
// Local: fs.copyFile. Remote: small files one-shot fs.readBase64; large files
// go through chunked fs.readChunk with progress events and idle-based timeouts.

export interface SlotCopyFileOptions {
  beforeCopy?: SlotCopyAdmission;
  /** Hard byte ceiling for an admitted payload, including source growth. */
  maxBytes?: number;
  /** Artifact refresh skips only when destination size and SHA-256 both match. */
  skipUnchanged?: boolean;
  label?: string;
  phase?: FileTransferPhase;
  runId?: string;
  slotId?: string;
  parentTransferId?: string;
  filesCompleted?: number;
  filesTotal?: number;
  /** Force chunked path even for small files (tests). */
  forceChunked?: boolean;
  /** Override small-file threshold (tests). */
  smallFileThresholdBytes?: number;
  resumeFromOffset?: number;
  keepPartialOnFailure?: boolean;
  /** Verify assembled bytes against remote fs.hash when true (default for chunked). */
  verifyRemoteHash?: boolean;
  onProgress?: (progress: import('@farmslot/protocol').FileTransferProgress) => void;
  /** Parent aggregate / operator cancel signal. */
  abortSignal?: AbortSignal;
}

export interface SlotFileFingerprint {
  sha256: string;
  size: number;
}

async function existingSlotFileMatches(
  ctx: SlotLocality,
  sourcePath: string,
  destinationPath: string,
  sourceSize: number,
): Promise<boolean> {
  let destination: Awaited<ReturnType<typeof lstat>>;
  try {
    destination = await lstat(destinationPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  if (!destination.isFile() || destination.size !== sourceSize) return false;
  const source = await slotFileFingerprint(ctx, sourcePath, sourceSize);
  return source.size === destination.size && source.sha256 === (await sha256File(destinationPath));
}

export async function slotFileFingerprint(
  ctx: SlotLocality,
  sourcePath: string,
  sourceSize?: number,
): Promise<SlotFileFingerprint> {
  return local(ctx)
    ? { sha256: await sha256File(sourcePath), size: sourceSize ?? (await stat(sourcePath)).size }
    : ((await requestFor(ctx)('fs.hash', nodePathParams(sourcePath), {
        timeout: FILE_TRANSFER_CHUNK_RPC_TIMEOUT_MS,
      })) as SlotFileFingerprint);
}

/** EFBIG: the source grew past the bytes admitted for it, so the copy refuses before writing more. */
const capacityExceeded = () =>
  Object.assign(new Error('File copy exceeds its admitted byte capacity.'), { code: 'EFBIG' });

export async function slotCopyFile(
  ctx: SlotLocality,
  remotePath: string,
  localPath: string,
  options: SlotCopyFileOptions = {},
): Promise<boolean> {
  if (options.beforeCopy && !(await options.beforeCopy(remotePath, localPath))) return false;
  if (
    options.maxBytes !== undefined &&
    (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 0)
  )
    throw new Error('File copy requires a non-negative byte ceiling.');
  await assertHeavyWriteRoom(path.dirname(localPath));
  if (local(ctx)) {
    if (options.maxBytes !== undefined && (await stat(remotePath)).size > options.maxBytes)
      throw capacityExceeded();
    if (
      options.skipUnchanged &&
      (await existingSlotFileMatches(ctx, remotePath, localPath, (await stat(remotePath)).size))
    )
      return false;
    await replaceReadOnlyDestination(localPath);
    if (options.maxBytes === undefined) await copyFile(remotePath, localPath);
    else {
      let bytes = 0;
      const ceiling = options.maxBytes;
      await pipeline(
        createReadStream(remotePath),
        new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            bytes += chunk.length;
            if (bytes > ceiling) return callback(capacityExceeded());
            callback(null, chunk);
          },
        }),
        createWriteStream(localPath),
      );
    }
    return true;
  }
  const request = requestFor(ctx);
  const pathParams = nodePathParams(remotePath);
  const threshold = options.smallFileThresholdBytes ?? FILE_TRANSFER_SMALL_FILE_THRESHOLD_BYTES;

  let size = 0;
  let sizeKnown = false;
  try {
    const st = (await request('fs.stat', pathParams, {
      timeout: FILE_TRANSFER_CHUNK_RPC_TIMEOUT_MS,
    })) as { size: number; isFile: boolean };
    size = st.size;
    sizeKnown = true;
    if (!st.isFile) {
      // Authoritative metadata — never fall through to one-shot file read.
      throw new Error(`slotCopyFile remote path is not a file: ${remotePath}`);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Only swallow transport/stat unavailability. "not a file" and forceChunked stay hard.
    if (options.forceChunked || message.includes('is not a file')) throw err;
  }

  if (
    options.skipUnchanged &&
    sizeKnown &&
    (await existingSlotFileMatches(ctx, remotePath, localPath, size))
  )
    return false;

  if (options.maxBytes !== undefined && sizeKnown && size > options.maxBytes)
    throw capacityExceeded();
  const useChunked = options.forceChunked || options.maxBytes !== undefined || size > threshold;
  if (!useChunked) {
    const result = (await request('fs.readBase64', pathParams, {
      timeout: FILE_TRANSFER_CHUNK_RPC_TIMEOUT_MS,
    })) as { content: string };
    await replaceReadOnlyDestination(localPath);
    await fsWriteFile(localPath, Buffer.from(result.content, 'base64'));
    return true;
  }

  const verifyHash = options.verifyRemoteHash !== false;
  await copyFileChunked({
    path: remotePath,
    label: options.label ?? path.basename(remotePath),
    phase: options.phase ?? 'download',
    runId: options.runId,
    slotId: options.slotId,
    parentTransferId: options.parentTransferId,
    filesCompleted: options.filesCompleted,
    filesTotal: options.filesTotal,
    totalBytes: size > 0 ? size : undefined,
    localPath,
    resumeFromOffset: options.resumeFromOffset,
    keepPartialOnFailure: options.keepPartialOnFailure,
    onProgress: options.onProgress,
    abortSignal: options.abortSignal,
    fetchRemoteSha256: verifyHash
      ? async () => {
          const hashed = (await request('fs.hash', pathParams, {
            timeout: FILE_TRANSFER_CHUNK_RPC_TIMEOUT_MS,
          })) as { sha256: string };
          return hashed.sha256;
        }
      : undefined,
    readChunk: async (offset, length) => {
      const chunk = await readChunkAcrossReconnect(ctx, request, { ...pathParams, offset, length });
      if (
        options.maxBytes !== undefined &&
        offset + Buffer.from(chunk.content, 'base64').length > options.maxBytes
      )
        throw capacityExceeded();
      return chunk;
    },
  });
  return true;
}

export type SlotReadFileTransportMode = 'local' | 'oneshot' | 'chunked';

export interface SlotReadFileTransportInfo {
  mode: SlotReadFileTransportMode;
  /** Node `fs.readChunk` RPC count (0 for local/oneshot). */
  readChunkCount: number;
  /** Confined node RPC root used for remote reads. */
  root?: string;
  relPath?: string;
}

/**
 * Read a remote file into a Buffer with progress (HTTP artifact proxy, etc.).
 * Small files still use one-shot readBase64.
 *
 * Prefer `root` + `relPath` for remote routes so node confinement stays at the
 * repository/artifact boundary instead of collapsing to filesystem root `/`.
 */
export async function slotReadFileBuffer(
  ctx: SlotLocality,
  remotePath: string,
  options: {
    label?: string;
    phase?: FileTransferPhase;
    runId?: string;
    slotId?: string;
    maxBytes?: number;
    forceChunked?: boolean;
    /** Bounded node root (repository or artifact dir). Requires relPath. */
    root?: string;
    /** Path relative to root. Requires root. */
    relPath?: string;
    onProgress?: (progress: import('@farmslot/protocol').FileTransferProgress) => void;
    /** Observability for HTTP/recipe proofs that chunking actually ran. */
    onTransport?: (info: SlotReadFileTransportInfo) => void;
  } = {},
): Promise<Buffer> {
  if (local(ctx)) {
    const buf = await readFile(remotePath);
    if (options.maxBytes != null && buf.byteLength > options.maxBytes) {
      throw new Error(`Remote artifact too large to proxy (${buf.byteLength} bytes)`);
    }
    options.onTransport?.({ mode: 'local', readChunkCount: 0 });
    return buf;
  }
  const request = requestFor(ctx);
  if ((options.root == null) !== (options.relPath == null)) {
    throw new Error('slotReadFileBuffer remote root and relPath must be provided together');
  }
  const pathParams =
    options.root != null && options.relPath != null
      ? { root: options.root, relPath: options.relPath }
      : nodePathParams(remotePath);
  let size = 0;
  try {
    const st = (await request('fs.stat', pathParams, {
      timeout: FILE_TRANSFER_CHUNK_RPC_TIMEOUT_MS,
    })) as { size: number };
    size = st.size;
  } catch (err) {
    // Stat is best-effort unless the caller requires the chunked path.
    if (options.forceChunked) throw err;
  }
  // Must not live inside the stat try/catch — oversize is a hard failure for proxies.
  if (options.maxBytes != null && size > options.maxBytes) {
    throw new Error(`Remote artifact too large to proxy (${size} bytes)`);
  }
  const threshold = FILE_TRANSFER_SMALL_FILE_THRESHOLD_BYTES;
  // One-shot for known-small OR unknown size (stat missed). Known-large uses chunked progress.
  if (!options.forceChunked && (size === 0 || size <= threshold)) {
    const result = (await request(
      'fs.readBase64',
      {
        ...pathParams,
        maxBytes: options.maxBytes,
      },
      {
        timeout: FILE_TRANSFER_CHUNK_RPC_TIMEOUT_MS,
      },
    )) as { content: string };
    options.onTransport?.({
      mode: 'oneshot',
      readChunkCount: 0,
      root: pathParams.root,
      relPath: pathParams.relPath,
    });
    return Buffer.from(result.content, 'base64');
  }
  let readChunkCount = 0;
  const { buffer } = await readRemoteFileChunkedToBuffer({
    path: remotePath,
    label: options.label ?? path.basename(remotePath),
    phase: options.phase ?? 'download',
    runId: options.runId,
    slotId: options.slotId,
    totalBytes: size > 0 ? size : undefined,
    maxBytes: options.maxBytes,
    onProgress: options.onProgress,
    readChunk: async (offset, length) => {
      readChunkCount += 1;
      return readChunkAcrossReconnect(ctx, request, { ...pathParams, offset, length });
    },
  });
  options.onTransport?.({
    mode: 'chunked',
    readChunkCount,
    root: pathParams.root,
    relPath: pathParams.relPath,
  });
  return buffer;
}

/** Upload a large buffer to a remote slot path with progress events. */
export async function slotWriteFileBuffer(
  ctx: SlotLocality,
  remotePath: string,
  data: Buffer,
  options: {
    label?: string;
    phase?: FileTransferPhase;
    runId?: string;
    slotId?: string;
    /** File mode (e.g. 0o600 for terminal attachments). Applied local and remote. */
    mode?: number;
  } = {},
): Promise<void> {
  if (local(ctx)) {
    await fsWriteFile(
      remotePath,
      data,
      typeof options.mode === 'number' ? { mode: options.mode } : undefined,
    );
    if (typeof options.mode === 'number') {
      await fsChmod(remotePath, options.mode);
    }
    return;
  }
  const request = requestFor(ctx);
  const pathParams = nodePathParams(remotePath);
  const totalBytes = data.byteLength;
  const modePayload =
    typeof options.mode === 'number' && Number.isInteger(options.mode)
      ? { mode: options.mode }
      : {};
  if (totalBytes <= FILE_TRANSFER_SMALL_FILE_THRESHOLD_BYTES) {
    const written = (await request(
      'fs.writeChunk',
      {
        ...pathParams,
        offset: 0,
        content: data.toString('base64'),
        truncate: true,
        ...modePayload,
      },
      { timeout: FILE_TRANSFER_CHUNK_RPC_TIMEOUT_MS },
    )) as { bytesWritten?: number };
    if (typeof written.bytesWritten === 'number' && written.bytesWritten !== totalBytes) {
      throw new Error(
        `fs.writeChunk short write: got ${written.bytesWritten}, expected ${totalBytes}`,
      );
    }
    return;
  }
  const transferId = randomUUID();
  const label = options.label ?? path.basename(remotePath);
  const phase = options.phase ?? 'upload';
  let bytesTransferred = 0;
  const abort = startFileTransferSession({
    transferId,
    path: remotePath,
    label,
    phase,
    runId: options.runId,
    slotId: options.slotId,
    bytesTransferred: 0,
    totalBytes,
    state: 'running',
    cancellable: true,
  });
  const publish = (state: 'running' | 'done' | 'failed' | 'cancelled', error?: string) => {
    emitFileTransferProgress(
      {
        transferId,
        path: remotePath,
        label,
        phase,
        runId: options.runId,
        slotId: options.slotId,
        bytesTransferred,
        totalBytes,
        state,
        error,
        cancellable: state === 'running',
      },
      { force: true },
    );
  };
  try {
    publish('running');
    let offset = 0;
    while (offset < totalBytes) {
      if (abort.signal.aborted) {
        throw new FileTransferCancelledError(transferId);
      }
      const end = Math.min(offset + FILE_TRANSFER_CHUNK_MAX_BYTES, totalBytes);
      const slice = data.subarray(offset, end);
      let written: { bytesWritten?: number };
      try {
        written = (await request(
          'fs.writeChunk',
          {
            ...pathParams,
            offset,
            content: slice.toString('base64'),
            truncate: offset === 0,
            ...modePayload,
          },
          { timeout: FILE_TRANSFER_CHUNK_RPC_TIMEOUT_MS },
        )) as { bytesWritten?: number };
      } catch (err) {
        if (offset > 0 && err instanceof NodeTransportUnavailableError && err.admitted === false) {
          throw new NodeTransportUnavailableError(err.machine, err.reason, err.message, {
            cause: err,
            writerStopped: true,
          });
        }
        throw err;
      }
      if (typeof written.bytesWritten === 'number' && written.bytesWritten !== slice.byteLength) {
        throw new Error(
          `fs.writeChunk short write at offset ${offset}: got ${written.bytesWritten}, expected ${slice.byteLength}`,
        );
      }
      offset = end;
      bytesTransferred = offset;
      publish('running');
    }
    publish('done');
  } catch (err) {
    const cancelled = err instanceof FileTransferCancelledError || abort.signal.aborted;
    publish(cancelled ? 'cancelled' : 'failed', err instanceof Error ? err.message : String(err));
    throw cancelled && !(err instanceof FileTransferCancelledError)
      ? new FileTransferCancelledError(transferId)
      : err;
  } finally {
    endFileTransferSession(transferId);
  }
}

/** Exported for tests asserting the chunk budget stays under the WS max payload. */
export { FILE_TRANSFER_CHUNK_MAX_BYTES };

// ─── slotCopyDir ───
// Copy a directory from slot to a local destination.
// Local: manual walk so the return value is the number of files copied.
// Remote: recursively walk via agent fs.list → fs.readBase64.

/** Why a symlink is not copied, or null when its target is inside the root and loop-free. */
function skippedLinkReason(
  ancestors: string[],
  target: { realPath: string; isDirectory: boolean },
): string | null {
  const relative = path.relative(ancestors[0]!, target.realPath);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
    return `it resolves to ${target.realPath}, outside ${ancestors[0]}`;
  if (target.isDirectory && ancestors.includes(target.realPath))
    return `it loops back to ${target.realPath}`;
  return null;
}

function skipLink(options: SlotCopyDirOptions, sourcePath: string, reason: string): void {
  console.warn(`[slot-io] skipping symlink ${sourcePath}: ${reason}`);
  options.onSkippedLink?.({ sourcePath, reason });
}

async function copyLocalRecursive(
  ctx: SlotLocality,
  rootDir: string,
  sourceDir: string,
  targetDir: string,
  excluded: Set<string>,
  excludedRelativePaths: Set<string>,
  depth: number,
  /** Real paths from the copied root down to sourceDir. */
  ancestors: string[],
  options: SlotCopyDirOptions,
): Promise<number> {
  if (depth > MAX_ARTIFACT_TREE_DEPTH) {
    throw new Error(`slotCopyDir exceeded max recursion depth under ${sourceDir}`);
  }
  const entries = await readdir(sourceDir, { withFileTypes: true });
  let count = 0;
  for (const entry of entries) {
    if (depth === 0 && excluded.has(entry.name)) continue;
    const sourcePath = path.join(sourceDir, entry.name);
    const targetPath = path.join(targetDir, entry.name);
    if (isExcludedRelativePath(rootDir, sourcePath, excludedRelativePaths)) continue;
    let realPath = path.join(ancestors.at(-1)!, entry.name);
    let isDirectory = entry.isDirectory();
    let isFile = entry.isFile();
    if (entry.isSymbolicLink()) {
      const target = await realpath(sourcePath)
        .then(async (resolved) => {
          const info = await stat(resolved);
          return { realPath: resolved, isDirectory: info.isDirectory(), isFile: info.isFile() };
        })
        .catch((error: NodeJS.ErrnoException) => error.code ?? String(error));
      if (typeof target === 'string') {
        skipLink(options, sourcePath, `its target does not resolve (${target})`);
        continue;
      }
      const reason = skippedLinkReason(ancestors, target);
      if (reason) {
        skipLink(options, sourcePath, reason);
        continue;
      }
      realPath = target.realPath;
      isDirectory = target.isDirectory;
      isFile = target.isFile;
    }
    if (isDirectory) {
      await mkdir(targetPath, { recursive: true });
      count += await copyLocalRecursive(
        ctx,
        rootDir,
        sourcePath,
        targetPath,
        excluded,
        excludedRelativePaths,
        depth + 1,
        [...ancestors, realPath],
        options,
      );
      continue;
    }
    if (isFile) {
      try {
        if (
          await slotCopyFile(ctx, sourcePath, targetPath, {
            skipUnchanged: options.skipUnchanged,
            beforeCopy: options.beforeCopy,
          })
        )
          count += 1;
      } catch (err) {
        const entryError = new SlotCopyDirEntryError(sourcePath, targetPath, err);
        if (options.onEntryFailure) {
          options.onEntryFailure(entryError);
          continue;
        }
        throw entryError;
      }
      continue;
    }
    // Ignore sockets/fifos/blockdev/chardev — never appear in artifact trees.
  }
  return count;
}

function normalizeRelativeCopyPath(relativePath: string): string {
  return relativePath.split(path.sep).join('/').replace(/^\/+/, '').replace(/\/+$/, '');
}

function isExcludedRelativePath(
  rootDir: string,
  sourcePath: string,
  excludedRelativePaths: Set<string>,
): boolean {
  if (excludedRelativePaths.size === 0) return false;
  const relativePath = normalizeRelativeCopyPath(path.relative(rootDir, sourcePath));
  for (const excludedPath of excludedRelativePaths) {
    if (relativePath === excludedPath || relativePath.startsWith(`${excludedPath}/`)) return true;
  }
  return false;
}

export async function slotCopyDir(
  ctx: SlotLocality,
  remoteDir: string,
  localDir: string,
  options: SlotCopyDirOptions = {},
): Promise<number> {
  await assertHeavyWriteRoom(localDir);
  if (local(ctx)) {
    if (!existsSync(remoteDir)) return 0;
    const rootStats = await lstat(remoteDir).catch(() => null);
    if (rootStats?.isSymbolicLink()) {
      throw new Error(`slotCopyDir refuses symlinked root ${remoteDir}`);
    }
    const excluded = new Set(options.excludeTopLevel ?? []);
    const excludedRelativePaths = new Set(
      (options.excludeRelativePaths ?? []).map(normalizeRelativeCopyPath),
    );
    await mkdir(localDir, { recursive: true });
    return copyLocalRecursive(
      ctx,
      remoteDir,
      remoteDir,
      localDir,
      excluded,
      excludedRelativePaths,
      0,
      [await realpath(remoteDir)],
      options,
    );
  }

  // Check remote dir exists
  if (!(await slotFileExists(ctx, remoteDir))) return 0;

  const request = requestFor(ctx);
  const rootRealPath = await assertConcreteDirRoot(remoteDir, async (inputPath) => {
    const result = (await request('fs.realpath', {
      ...nodePathParams(inputPath),
    })) as {
      path: string;
    };
    return result.path;
  });
  await mkdir(localDir, { recursive: true });
  const excluded = new Set(options.excludeTopLevel ?? []);
  const excludedRelativePaths = new Set(
    (options.excludeRelativePaths ?? []).map(normalizeRelativeCopyPath),
  );

  // The node's fs.list reports a symlink as its target's type and drops a
  // dangling one, so an entry's real path is what tells a link apart.
  // Memoized: the count and copy walks ask about the same directories.
  const realPaths = new Map<string, Promise<string>>();
  /** A listed entry as a plain entry, an in-root link target, or a skip reason. */
  async function remoteEntryTarget(
    sourcePath: string,
    ancestors: string[],
    isDirectory: boolean,
  ): Promise<{ realPath: string; linked: boolean } | { reason: string }> {
    let pending = realPaths.get(sourcePath);
    if (!pending) {
      pending = request('fs.realpath', {
        root: remoteDir,
        relPath: path.relative(remoteDir, sourcePath),
      }).then((result) => (result as { path: string }).path);
      realPaths.set(sourcePath, pending);
    }
    const realPath = await pending;
    if (realPath === path.join(ancestors.at(-1)!, path.basename(sourcePath)))
      return { realPath, linked: false };
    const reason = skippedLinkReason(ancestors, { realPath, isDirectory });
    return reason ? { reason } : { realPath, linked: true };
  }

  async function countRemoteFiles(
    sourceDir: string,
    depth: number,
    ancestors: string[],
  ): Promise<{ files: number; bytes: number }> {
    if (depth > MAX_ARTIFACT_TREE_DEPTH) return { files: 0, bytes: 0 };
    const listResult = (await request('fs.list', {
      root: remoteDir,
      relPath: path.relative(remoteDir, sourceDir) || '.',
    })) as { entries: Array<{ name: string; type: string; size?: number }> };
    let files = 0;
    let bytes = 0;
    for (const entry of listResult.entries) {
      if (depth === 0 && excluded.has(entry.name)) continue;
      const sourcePath = path.join(sourceDir, entry.name);
      if (isExcludedRelativePath(remoteDir, sourcePath, excludedRelativePaths)) continue;
      if (entry.type === 'file') {
        // Counted without a realpath call, so an escaping file link the copy
        // walk skips still counts: progress then ends one file short.
        files += 1;
        if (typeof entry.size === 'number' && entry.size > 0) bytes += entry.size;
      } else if (entry.type === 'directory' || entry.type === 'dir') {
        const target = await remoteEntryTarget(sourcePath, ancestors, true);
        if ('reason' in target) continue;
        const nested = await countRemoteFiles(sourcePath, depth + 1, [
          ...ancestors,
          target.realPath,
        ]);
        files += nested.files;
        bytes += nested.bytes;
      }
    }
    return { files, bytes };
  }

  const totals = await countRemoteFiles(remoteDir, 0, [rootRealPath]);
  const filesTotal = totals.files;
  const aggregate = new AggregateTransferSession({
    path: remoteDir,
    label: options.labelPrefix ?? path.basename(remoteDir),
    phase: options.phase ?? 'download',
    runId: options.runId,
    slotId: options.slotId,
    filesTotal,
    totalBytes: totals.bytes > 0 ? totals.bytes : undefined,
  });

  async function copyRecursive(
    sourceDir: string,
    targetDir: string,
    depth: number,
    /** Real paths from the copied root down to sourceDir. */
    ancestors: string[],
  ): Promise<number> {
    if (depth > MAX_ARTIFACT_TREE_DEPTH) {
      throw new Error(`slotCopyDir exceeded max recursion depth under ${sourceDir}`);
    }
    aggregate.throwIfCancelled();
    const listResult = (await request('fs.list', {
      root: remoteDir,
      relPath: path.relative(remoteDir, sourceDir) || '.',
    })) as {
      entries: Array<{ name: string; type: string; size?: number }>;
    };

    let count = 0;
    for (const entry of listResult.entries) {
      aggregate.throwIfCancelled();
      if (depth === 0 && excluded.has(entry.name)) continue;
      const sourcePath = path.join(sourceDir, entry.name);
      const targetPath = path.join(targetDir, entry.name);
      if (isExcludedRelativePath(remoteDir, sourcePath, excludedRelativePaths)) continue;
      const normalizedSource = path.resolve(sourcePath);
      const normalizedRoot = path.resolve(remoteDir);
      if (
        !(
          normalizedSource === normalizedRoot ||
          normalizedSource.startsWith(`${normalizedRoot}${path.sep}`)
        )
      ) {
        throw new Error(`slotCopyDir encountered out-of-root path ${sourcePath}`);
      }
      if (entry.type === 'file') {
        const copyOptions: SlotCopyFileOptions = {
          skipUnchanged: options.skipUnchanged,
          beforeCopy: options.beforeCopy,
          phase: options.phase ?? 'download',
          label: options.labelPrefix
            ? `${options.labelPrefix}/${path.relative(remoteDir, sourcePath)}`
            : path.relative(remoteDir, sourcePath),
          runId: options.runId,
          slotId: options.slotId,
          parentTransferId: aggregate.transferId,
          filesCompleted: aggregate.filesDone,
          filesTotal,
          abortSignal: aggregate.signal,
          onProgress: (p) => {
            if (p.state === 'running') {
              aggregate.noteFileProgress(p.bytesTransferred, p.totalBytes);
            }
          },
        };
        let transferred = false;
        try {
          try {
            transferred = await slotCopyFile(ctx, sourcePath, targetPath, copyOptions);
          } catch (err) {
            // The node refuses to read through a final-component symlink. Only
            // then ask where the entry leads, so plain files cost no extra call.
            if (aggregate.signal.aborted) throw err;
            const target = await remoteEntryTarget(sourcePath, ancestors, false).catch(() => null);
            if (!target || ('linked' in target && !target.linked)) throw err;
            if ('reason' in target) {
              skipLink(options, sourcePath, target.reason);
              continue;
            }
            transferred = await slotCopyFile(ctx, target.realPath, targetPath, copyOptions);
          }
          aggregate.noteFileComplete(
            transferred && typeof entry.size === 'number' ? entry.size : 0,
          );
        } catch (err) {
          if (err instanceof FileTransferCancelledError || aggregate.signal.aborted) {
            aggregate.fail(err instanceof Error ? err.message : String(err));
            throw err instanceof FileTransferCancelledError
              ? err
              : new FileTransferCancelledError(aggregate.transferId);
          }
          const entryError = new SlotCopyDirEntryError(sourcePath, targetPath, err);
          if (options.onEntryFailure) {
            options.onEntryFailure(entryError);
            continue;
          }
          aggregate.fail(entryError.message);
          if (isNodeTransportUnavailableError(err)) throw err;
          if (
            err instanceof FileTransferIdleTimeoutError &&
            isNodeTransportUnavailableError(err.cause)
          )
            throw err.cause;
          throw entryError;
        }
        if (transferred) count++;
        continue;
      }

      if (entry.type === 'symlink') {
        console.log(`[slot-io] skipping symlink ${sourcePath}`);
        continue;
      }

      if (entry.type === 'directory' || entry.type === 'dir') {
        const target = await remoteEntryTarget(sourcePath, ancestors, true);
        if ('reason' in target) {
          skipLink(options, sourcePath, target.reason);
          continue;
        }
        await mkdir(targetPath, { recursive: true });
        count += await copyRecursive(sourcePath, targetPath, depth + 1, [
          ...ancestors,
          target.realPath,
        ]);
        continue;
      }

      throw new Error(
        `slotCopyDir encountered unsupported entry type '${entry.type}' at ${sourcePath}`,
      );
    }
    return count;
  }

  try {
    const copied = await copyRecursive(remoteDir, localDir, 0, [rootRealPath]);
    // Yield so observers (UI / listActiveTransfers) can sample final filesCompleted
    // before the aggregate unregisters on complete().
    await new Promise<void>((resolve) => setImmediate(resolve));
    aggregate.complete();
    return copied;
  } catch (err) {
    // Always terminate/unregister the aggregate — cancel and non-file errors alike.
    aggregate.fail(err instanceof Error ? err.message : String(err));
    throw err;
  }
}

// ─── slotWatchFile ───

export function slotWatchFile(
  ctx: SlotLocality,
  filePath: string,
  cb: (content?: string) => void,
): FSWatcher | undefined {
  if (!local(ctx)) return undefined; // remote uses agent fs.watch — handled by caller
  const w = watch(filePath, gatewayChokidarOptions({ persistent: false, ignoreInitial: true }));
  w.on('change', () => cb());
  w.on('add', () => cb());
  return w;
}
