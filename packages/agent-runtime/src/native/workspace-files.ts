import { constants, statSync } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';

import { normalizeNativeSessionInstructions } from '@farmslot/protocol';

export const WORKSPACE_TEXT_LIMIT = 1024 * 1024;
export const WORKSPACE_INSTRUCTION_FILENAMES = [
  'AGENTS.md',
  'CLAUDE.md',
  'GEMINI.md',
  '.cursorrules',
  'SOUL.md',
] as const;

const EXPECTED_INSTRUCTION_FS_ERRORS = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP']);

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
      if (!isExpectedInstructionFsError(error)) {
        // Non-fatal best-effort metadata discovery: ignore unreadable paths without failing startup.
        continue;
      }
    }
  }
  return normalizeNativeSessionInstructions({ sources: found })?.sources ?? [];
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
    throw new Error('Use a relative workspace path');
  const parts = relative.split('/').filter((part) => part && part !== '.');
  if (parts.some((part) => part === '..' || part.toLowerCase() === '.git'))
    throw new Error('Path outside workspace is not allowed');
  const base = await realpath(root);
  const target = path.resolve(base, ...parts);
  const within = path.relative(base, target);
  if (within === '..' || within.startsWith(`..${path.sep}`) || path.isAbsolute(within))
    throw new Error('Path outside workspace is not allowed');
  let current = base;
  for (const part of parts) {
    current = path.join(current, part);
    try {
      if ((await lstat(current)).isSymbolicLink())
        throw new Error('Workspace symlinks are not readable');
    } catch (error) {
      if (missing && (error as NodeJS.ErrnoException).code === 'ENOENT') break;
      throw error;
    }
  }
  return target;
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
    if (info.size > WORKSPACE_TEXT_LIMIT) throw new Error('File exceeds the 1 MiB viewer limit');
    const buffer = Buffer.alloc(WORKSPACE_TEXT_LIMIT + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > WORKSPACE_TEXT_LIMIT) throw new Error('File exceeds the 1 MiB viewer limit');
    const bytes = buffer.subarray(0, length);
    if (bytes.includes(0)) throw new Error('Binary files cannot be displayed');
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } finally {
    await handle.close();
  }
}
