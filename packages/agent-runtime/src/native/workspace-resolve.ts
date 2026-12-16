import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';

import type { NativeWorkspaceResolveResult } from '@farmslot/protocol';

import { workspacePath } from './workspace-files.js';

// A root that lacks the path, is unreadable, or reaches it through a symlink only rules out that
// root; the next one is tried.
const MISSING_CODES = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP', 'ENAMETOOLONG']);

// The path is reported under the root as the caller wrote it, not its realpath, so a target under
// the session cwd stays inside the workspace even when the cwd is reached through a symlink.
async function existingTarget(
  root: string,
  relative: string,
  kind: 'file' | 'directory',
): Promise<string | null> {
  try {
    const stats = await stat(await workspacePath(root, relative));
    const match = kind === 'file' ? stats.isFile() : stats.isDirectory();
    return match ? path.resolve(root, relative) : null;
  } catch (error) {
    if (MISSING_CODES.has(String((error as NodeJS.ErrnoException).code))) return null;
    throw error;
  }
}

/**
 * A base directory is searched only as the gateway approved it: one reached through a symlink
 * could lead outside the slot or directory that was allowed.
 */
async function directBaseDir(dir: string): Promise<boolean> {
  try {
    return (await realpath(dir)) === path.resolve(dir);
  } catch (error) {
    if (MISSING_CODES.has(String((error as NodeJS.ErrnoException).code))) return false;
    throw error;
  }
}

/**
 * The file (else directory) each relative path names: tried under the session cwd, then under each base directory
 * in order, with the same confinement and symlink rules as workspace reads.
 */
export async function nativeWorkspaceResolve(
  cwd: string,
  paths: readonly string[],
  baseDirs: readonly string[] = [],
): Promise<NativeWorkspaceResolveResult> {
  const direct = await Promise.all(baseDirs.map(directBaseDir));
  const roots = [cwd, ...baseDirs.filter((_, index) => direct[index])];
  const resolved = await Promise.all(
    paths.map(async (relative) => {
      // Files win in every root before a directory of the same path; the preview lists folders.
      for (const kind of ['file', 'directory'] as const) {
        for (const root of roots) {
          const target = await existingTarget(root, relative, kind);
          if (target) return target;
        }
      }
      return null;
    }),
  );
  return { resolved };
}
