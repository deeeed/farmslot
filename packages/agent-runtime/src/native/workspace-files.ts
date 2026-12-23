import { constants, lstatSync, realpathSync, statSync } from 'node:fs';
import { type FileHandle, lstat, open, opendir, realpath } from 'node:fs/promises';
import path from 'node:path';

import type {
  NativeSessionInstructions,
  NativeWorkspaceListResult,
  NativeWorkspaceMediaKind,
  NativeWorkspaceReadResult,
} from '@farmslot/protocol';

export const WORKSPACE_TEXT_LIMIT = 1024 * 1024;
export const WORKSPACE_IMAGE_LIMIT = 4 * 1024 * 1024;
export const WORKSPACE_INLINE_IMAGE_LIMIT = 512 * 1024;
export const WORKSPACE_PDF_LIMIT = 32 * 1024 * 1024;
export const WORKSPACE_DIRECTORY_ENTRY_LIMIT = 500;

const WORKSPACE_MEDIA_BY_EXT: Record<
  string,
  { mediaKind: NativeWorkspaceMediaKind; mimeType: string }
> = {
  '.png': { mediaKind: 'image', mimeType: 'image/png' },
  '.jpg': { mediaKind: 'image', mimeType: 'image/jpeg' },
  '.jpeg': { mediaKind: 'image', mimeType: 'image/jpeg' },
  '.webp': { mediaKind: 'image', mimeType: 'image/webp' },
  '.gif': { mediaKind: 'image', mimeType: 'image/gif' },
  '.ico': { mediaKind: 'image', mimeType: 'image/x-icon' },
  '.avif': { mediaKind: 'image', mimeType: 'image/avif' },
  '.svg': { mediaKind: 'svg', mimeType: 'image/svg+xml' },
  '.wav': { mediaKind: 'audio', mimeType: 'audio/wav' },
  '.mp3': { mediaKind: 'audio', mimeType: 'audio/mpeg' },
  '.m4a': { mediaKind: 'audio', mimeType: 'audio/mp4' },
  '.ogg': { mediaKind: 'audio', mimeType: 'audio/ogg' },
  '.flac': { mediaKind: 'audio', mimeType: 'audio/flac' },
  '.aac': { mediaKind: 'audio', mimeType: 'audio/aac' },
  '.opus': { mediaKind: 'audio', mimeType: 'audio/opus' },
  '.mp4': { mediaKind: 'video', mimeType: 'video/mp4' },
  '.m4v': { mediaKind: 'video', mimeType: 'video/mp4' },
  '.webm': { mediaKind: 'video', mimeType: 'video/webm' },
  '.mov': { mediaKind: 'video', mimeType: 'video/quicktime' },
  '.pdf': { mediaKind: 'pdf', mimeType: 'application/pdf' },
};

export function workspaceMediaInfo(
  relative: string,
): { mediaKind: NativeWorkspaceMediaKind; mimeType: string } | undefined {
  const ext = path.extname(relative).toLowerCase();
  return WORKSPACE_MEDIA_BY_EXT[ext];
}

/** Metadata-only result for media the client streams through the authenticated media route. */
export function streamedWorkspaceMediaResult(
  displayPath: string,
  media: { mediaKind: NativeWorkspaceMediaKind; mimeType: string },
  sizeBytes: number,
): NativeWorkspaceReadResult {
  if (media.mediaKind === 'pdf' && sizeBytes > WORKSPACE_PDF_LIMIT)
    throw new Error('PDF exceeds 32 MB preview limit');
  return {
    path: displayPath,
    content: '',
    mimeType: media.mimeType,
    mediaKind: media.mediaKind,
    sizeBytes,
    truncated: false,
    totalLines: 0,
  };
}

/** Bounded directory summary; child paths extend `displayPath` and reopen through the same checks. */
export function workspaceDirectoryResult(
  displayPath: string,
  children: Array<{ name: string; directory: boolean }>,
  truncated = false,
): NativeWorkspaceReadResult {
  const base = displayPath === '.' ? '' : displayPath.replace(/\/+$/, '');
  const visible = children.filter((child) => child.name.toLowerCase() !== '.git');
  const entries: NativeWorkspaceListResult['entries'] = visible
    .slice(0, WORKSPACE_DIRECTORY_ENTRY_LIMIT)
    .map((child) => ({
      path: base ? `${base}/${child.name}` : child.name,
      name: child.name,
      directory: child.directory,
    }))
    .sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name));
  return {
    path: displayPath,
    content: '',
    directory: { entries, truncated: truncated || visible.length > entries.length },
  };
}

async function readWorkspaceDirectory(
  target: string,
  displayPath: string,
): Promise<NativeWorkspaceReadResult> {
  const children: Array<{ name: string; directory: boolean }> = [];
  // Symlinks and special files are not listed; one extra entry marks truncation.
  for await (const entry of await opendir(target)) {
    if (entry.name.toLowerCase() === '.git' || (!entry.isFile() && !entry.isDirectory())) continue;
    children.push({ name: entry.name, directory: entry.isDirectory() });
    if (children.length > WORKSPACE_DIRECTORY_ENTRY_LIMIT) break;
  }
  return workspaceDirectoryResult(displayPath, children);
}
export const WORKSPACE_INSTRUCTION_FILENAMES = [
  'AGENTS.md',
  'CLAUDE.md',
  'GEMINI.md',
  '.cursorrules',
  'SOUL.md',
] as const;

const EXPECTED_INSTRUCTION_FS_ERRORS = new Set([
  'ENOENT',
  'ENOTDIR',
  'EACCES',
  'EPERM',
  'ELOOP',
  'ENAMETOOLONG',
]);

function isExpectedInstructionFsError(error: unknown): boolean {
  const code =
    error && typeof error === 'object' && 'code' in error
      ? (error as { code?: unknown }).code
      : undefined;
  return typeof code === 'string' && EXPECTED_INSTRUCTION_FS_ERRORS.has(code);
}

/** Whether a path relative to a root leaves it; a name may itself start with two dots. */
function isOutside(within: string): boolean {
  return within === '..' || within.startsWith(`..${path.sep}`) || path.isAbsolute(within);
}

/** The workspace file a symlinked instruction file leads to; undefined when it leaves the workspace. */
function instructionLinkTarget(cwd: string, file: string): string | undefined {
  if (!lstatSync(file).isSymbolicLink()) return undefined;
  const target = path.relative(realpathSync(cwd), realpathSync(file));
  return isOutside(target) ? undefined : target;
}

/**
 * Cheap synchronous check of standard root-level workspace instruction files (`cwd` only,
 * zero recursive walk). Returns the filenames present as regular files, and where links lead.
 */
export function discoverWorkspaceInstructions(
  cwd: string,
): Pick<NativeSessionInstructions, 'sources' | 'sourceTargets'> {
  const sources: string[] = [];
  const sourceTargets: Record<string, string> = {};
  for (const filename of cwd ? WORKSPACE_INSTRUCTION_FILENAMES : []) {
    try {
      const file = path.join(cwd, filename);
      if (!statSync(file).isFile()) continue;
      sources.push(filename);
      const target = instructionLinkTarget(cwd, file);
      if (target) sourceTargets[filename] = target;
    } catch (error) {
      if (!isExpectedInstructionFsError(error)) throw error;
    }
  }
  return { sources, sourceTargets };
}

function workspaceAccessError(message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code: 'EACCES' });
}

/** Native workspace readers share lexical and symlink checks. Node lacks openat2;
 * whole-path races against an agent with equivalent local OS access remain possible. */
export async function workspacePath(
  root: string,
  relative: string,
  missing = false,
): Promise<string> {
  // Reject even legal POSIX backslash filenames to avoid separator ambiguity across clients.
  if (path.isAbsolute(relative) || relative.includes('\\') || relative.includes('\0'))
    throw workspaceAccessError('Use a relative workspace path');
  const parts = relative.split('/').filter((part) => part && part !== '.');
  if (parts.some((part) => part === '..' || part.toLowerCase() === '.git'))
    throw workspaceAccessError('Path outside workspace is not allowed');
  const base = await realpath(root);
  const target = path.resolve(base, ...parts);
  const within = path.relative(base, target);
  if (isOutside(within)) throw workspaceAccessError('Path outside workspace is not allowed');
  let current = base;
  for (const part of parts) {
    current = path.join(current, part);
    try {
      if ((await lstat(current)).isSymbolicLink())
        throw workspaceAccessError('Workspace symlinks are not readable');
    } catch (error) {
      if (missing && (error as NodeJS.ErrnoException).code === 'ENOENT') break;
      throw error;
    }
  }
  return target;
}

async function readBoundedBytes(handle: FileHandle, limit: number): Promise<Buffer | null> {
  const buffer = Buffer.alloc(limit + 1);
  let length = 0;
  while (length < buffer.length) {
    const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
    if (!bytesRead) break;
    length += bytesRead;
  }
  if (length > limit) return null;
  return buffer.subarray(0, length);
}

function countTextLines(text: string): number {
  if (!text) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) lines++;
  }
  return text.endsWith('\n') ? lines - 1 : lines;
}

async function decodeUtf8FromHandle(
  handle: FileHandle,
  size: number,
): Promise<{ text: string; sizeBytes: number }> {
  if (size > WORKSPACE_TEXT_LIMIT) throw new Error('File exceeds the 1 MiB viewer limit');
  const bytes = await readBoundedBytes(handle, WORKSPACE_TEXT_LIMIT);
  if (!bytes) throw new Error('File exceeds the 1 MiB viewer limit');
  if (bytes.includes(0)) throw new Error('Binary files cannot be displayed');
  return {
    text: new TextDecoder('utf-8', { fatal: true }).decode(bytes),
    sizeBytes: bytes.length,
  };
}

export async function readWorkspaceText(root: string, relative: string): Promise<string> {
  const target = await workspacePath(root, relative);
  const handle = await open(
    target,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error('Select a regular file');
    const { text } = await decodeUtf8FromHandle(handle, info.size);
    return text;
  } finally {
    await handle.close();
  }
}

/** Reads an opened file; with `target`, an opened directory returns a bounded listing instead. */
export async function readWorkspaceFileHandle(
  handle: FileHandle,
  displayPath: string,
  target?: string,
): Promise<NativeWorkspaceReadResult> {
  const info = await handle.stat();
  if (target && info.isDirectory()) return await readWorkspaceDirectory(target, displayPath);
  if (!info.isFile()) throw new Error('Select a regular file');
  const media = workspaceMediaInfo(displayPath);
  if (media?.mediaKind === 'audio' || media?.mediaKind === 'video' || media?.mediaKind === 'pdf') {
    return streamedWorkspaceMediaResult(displayPath, media, info.size);
  }
  if (media?.mediaKind === 'image') {
    if (info.size > WORKSPACE_IMAGE_LIMIT) {
      throw new Error('Image exceeds 4 MB preview limit');
    }
    if (info.size <= WORKSPACE_INLINE_IMAGE_LIMIT) {
      const bytes = await readBoundedBytes(handle, WORKSPACE_INLINE_IMAGE_LIMIT);
      if (bytes) {
        return {
          path: displayPath,
          content: bytes.toString('base64'),
          encoding: 'base64',
          mimeType: media.mimeType,
          mediaKind: 'image',
          sizeBytes: bytes.length,
          truncated: false,
          totalLines: 0,
        };
      }
      const refreshed = await handle.stat();
      if (refreshed.size > WORKSPACE_IMAGE_LIMIT) {
        throw new Error('Image exceeds 4 MB preview limit');
      }
      return {
        path: displayPath,
        content: '',
        mimeType: media.mimeType,
        mediaKind: 'image',
        sizeBytes: refreshed.size,
        truncated: false,
        totalLines: 0,
      };
    }
    return {
      path: displayPath,
      content: '',
      mimeType: media.mimeType,
      mediaKind: 'image',
      sizeBytes: info.size,
      truncated: false,
      totalLines: 0,
    };
  }
  const { text, sizeBytes } = await decodeUtf8FromHandle(handle, info.size);
  if (media?.mediaKind === 'svg') {
    return {
      path: displayPath,
      content: text,
      encoding: 'utf8',
      mimeType: media.mimeType,
      mediaKind: 'svg',
      sizeBytes,
      truncated: false,
      totalLines: countTextLines(text),
    };
  }
  return { path: displayPath, content: text };
}

export async function readWorkspaceFile(
  root: string,
  relative: string,
): Promise<NativeWorkspaceReadResult> {
  const target = await workspacePath(root, relative);
  const handle = await open(
    target,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    return await readWorkspaceFileHandle(handle, relative, target);
  } finally {
    await handle.close();
  }
}
