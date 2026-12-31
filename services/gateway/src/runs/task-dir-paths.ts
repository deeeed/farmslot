import { readlinkSync, realpathSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import path from 'node:path';

export const UNRESOLVED_TASK_PIN_PATH = Symbol('unresolved task pin path');
export type TaskPinPathResolution = string | null | typeof UNRESOLVED_TASK_PIN_PATH;

export function hasPathErrorCode(error: unknown): error is Error & { code: string } {
  return error instanceof Error && 'code' in error && typeof error.code === 'string';
}

function failedTaskPinPath(error: unknown): TaskPinPathResolution {
  if (!hasPathErrorCode(error)) throw error;
  // A missing alias has no target now. Other filesystem errors leave its target unknown.
  return error.code === 'ENOENT' ? null : UNRESOLVED_TASK_PIN_PATH;
}

/** Read a live owner's path in the same turn as the staging decision. */
export function readTaskPinPathNow(dir: string): TaskPinPathResolution {
  try {
    return realpathSync.native(dir);
  } catch (error) {
    return failedTaskPinPath(error);
  }
}

/**
 * A pin records its task directory's real path; a run may record it through a symlink. `cache`
 * resolves each directory once per pass however many candidates ask.
 */
export async function withRealPaths(
  dirs: Iterable<string>,
  cache: Map<string, TaskPinPathResolution>,
): Promise<{ paths: Set<string>; unresolved: boolean }> {
  const paths = new Set<string>();
  let unresolved = false;
  for (const dir of dirs) {
    const resolved = path.resolve(dir);
    if (!cache.has(resolved)) {
      try {
        cache.set(resolved, await realpath(resolved));
      } catch (error) {
        cache.set(resolved, failedTaskPinPath(error));
      }
    }
    const real = cache.get(resolved);
    if (real === UNRESOLVED_TASK_PIN_PATH) {
      unresolved = true;
      continue;
    }
    paths.add(resolved);
    if (real) paths.add(real);
  }
  return { paths, unresolved };
}

/** Whether a held run reads `dir` through another path; `held` has both forms of its dirs. */
export function isHeldThroughAlias(
  dir: string,
  held: ReadonlySet<string>,
  realPaths: ReadonlyMap<string, TaskPinPathResolution>,
): boolean {
  const real = realPaths.get(path.resolve(dir));
  return typeof real === 'string' && held.has(real);
}

const errorCode = (error: unknown) => (hasPathErrorCode(error) ? error.code : undefined);

/** Where `file` points, or undefined when it is not a link or nothing is there. */
function linkTarget(file: string): string | undefined {
  try {
    const target = readlinkSync(file);
    // A relative target starts at the directory holding the link, not at the path taken to it.
    return path.resolve(realStoragePath(path.dirname(file)), target);
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR', 'EINVAL'].includes(errorCode(error) ?? '')) throw error;
    return undefined;
  }
}

/**
 * The real path `file` has, or had before it was moved away: links on the way to a missing
 * directory are still followed. A path behind a link loop or an unreadable directory is returned as
 * written, since no run of this gateway reads storage through it. Other errors throw.
 */
export function realStoragePath(file: string): string {
  const resolved = path.resolve(file);
  try {
    return realpathSync.native(resolved);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ELOOP' || code === 'EACCES' || code === 'EPERM') return resolved;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
  }
  const target = linkTarget(resolved);
  if (target) return realStoragePath(target);
  const parent = path.dirname(resolved);
  return parent === resolved
    ? resolved
    : path.join(realStoragePath(parent), path.basename(resolved));
}
