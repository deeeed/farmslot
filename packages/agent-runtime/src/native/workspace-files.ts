import { constants, statSync } from 'node:fs';
import { type FileHandle, lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';

import {
  type NativeWorkspaceMediaKind,
  type NativeWorkspaceReadResult,
  normalizeNativeSessionInstructions,
} from '@farmslot/protocol';

export const WORKSPACE_TEXT_LIMIT = 1024 * 1024;
export const WORKSPACE_IMAGE_LIMIT = 4 * 1024 * 1024;
export const WORKSPACE_INLINE_IMAGE_LIMIT = 512 * 1024;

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
};

export function workspaceMediaInfo(
  relative: string,
): { mediaKind: NativeWorkspaceMediaKind; mimeType: string } | undefined {
  const ext = path.extname(relative).toLowerCase();
  return WORKSPACE_MEDIA_BY_EXT[ext];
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

/**
 * Cheap synchronous check of standard root-level workspace instruction files (`cwd` only,
 * zero recursive walk). Returns normalized relative filenames present as regular files.
 */
export function discoverWorkspaceInstructionSources(cwd: string): string[] {
  if (!cwd) return [];
  const found: string[] = [];
  for (const filename of WORKSPACE_INSTRUCTION_FILENAMES) {
    try {
      if (statSync(path.join(cwd, filename)).isFile()) {
        found.push(filename);
      }
    } catch (error) {
      if (!isExpectedInstructionFsError(error)) throw error;
    }
  }
  return normalizeNativeSessionInstructions({ sources: found })?.sources ?? [];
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
  if (within === '..' || within.startsWith(`..${path.sep}`) || path.isAbsolute(within))
    throw workspaceAccessError('Path outside workspace is not allowed');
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

export async function readWorkspaceFileHandle(
  handle: FileHandle,
  displayPath: string,
): Promise<NativeWorkspaceReadResult> {
  const info = await handle.stat();
  if (!info.isFile()) throw new Error('Select a regular file');
  const media = workspaceMediaInfo(displayPath);
  if (media?.mediaKind === 'audio' || media?.mediaKind === 'video') {
    return {
      path: displayPath,
      content: '',
      mimeType: media.mimeType,
      mediaKind: media.mediaKind,
      sizeBytes: info.size,
      truncated: false,
      totalLines: 0,
    };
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
    return await readWorkspaceFileHandle(handle, relative);
  } finally {
    await handle.close();
  }
}
