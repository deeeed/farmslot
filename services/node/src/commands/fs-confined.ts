import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path';

import { expandTilde } from '@farmslot/capabilities/fs-watch';
import type { NodeFsPathParams } from '@farmslot/protocol';

export function accessError(message: string): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = 'EACCES';
  return error;
}

export function confinedPath(params: NodeFsPathParams): { root: string; target: string } {
  const root = resolve(expandTilde(params.root));
  if (isAbsolute(params.relPath)) throw accessError('Path traversal outside root is not allowed');
  const normalized = posix.normalize(params.relPath.replace(/\\/g, '/'));
  if (normalized === '..' || normalized.startsWith('../')) {
    throw accessError('Path traversal outside root is not allowed');
  }
  if (normalized.split('/').includes('.git')) {
    throw accessError('Access to .git is not allowed');
  }
  const target = resolve(root, normalized || '.');
  const rootPrefix = root.endsWith(sep) ? root : root + sep;
  if (target !== root && !target.startsWith(rootPrefix)) {
    throw accessError('Path traversal outside root is not allowed');
  }
  return { root, target };
}

export function actionableNoFollowError(error: unknown, relPath: string): never {
  if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
    throw accessError(`Refusing final-component symlink: ${relPath}`);
  }
  throw error;
}

/**
 * Verify that neither the final entry nor any intermediate directory component between
 * `realpath(root)` and `relPath` is a symbolic link, matching local `workspacePath`.
 */
export async function assertNoSymlinks(params: NodeFsPathParams): Promise<string> {
  if (
    isAbsolute(params.relPath) ||
    params.relPath.includes('\\') ||
    params.relPath.includes('\0')
  ) {
    throw accessError('Path traversal outside root is not allowed');
  }
  const parts = params.relPath.split('/').filter((part) => part && part !== '.');
  if (parts.some((part) => part === '..' || part.toLowerCase() === '.git')) {
    throw accessError('Path traversal outside root is not allowed');
  }
  const base = await realpath(resolve(expandTilde(params.root)));
  const target = resolve(base, ...parts);
  const within = relative(base, target);
  if (within === '..' || within.startsWith(`..${sep}`) || isAbsolute(within)) {
    throw accessError('Path traversal outside root is not allowed');
  }
  let current = base;
  for (const part of parts) {
    current = join(current, part);
    if ((await lstat(current)).isSymbolicLink()) {
      throw accessError('Workspace symlinks are not readable');
    }
  }
  return target;
}
