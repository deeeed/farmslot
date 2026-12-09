import { closeSync, constants, lstatSync, openSync, statSync } from 'node:fs';
import path from 'node:path';

export const SPOTLIGHT_EXCLUDE_FILENAME = '.metadata_never_index';

export interface ExcludeFromSpotlightOptions {
  /** Override `process.platform` for deterministic cross-platform testing. */
  platform?: NodeJS.Platform;
  /**
   * Allow writing the marker inside a subdirectory whose ancestor is a git repository
   * (for example, Farmslot's own gitignored `.runs/` root in legacy checkout layout).
   * A directory that directly contains `.git` is always refused.
   */
  allowAncestorGit?: boolean;
}

function hasGitEntry(dir: string): boolean {
  try {
    lstatSync(path.join(dir, '.git'));
    return true;
  } catch (error) {
    // Only ENOENT/ENOTDIR confirm `.git` is absent; fail closed on any other stat error.
    const code = (error as NodeJS.ErrnoException).code;
    return code !== 'ENOENT' && code !== 'ENOTDIR';
  }
}

function isInsideGitWorktree(dir: string, allowAncestorGit: boolean): boolean {
  if (hasGitEntry(dir)) return true;
  if (allowAncestorGit) return false;
  let current = path.dirname(dir);
  let previous = dir;
  while (current !== previous) {
    if (hasGitEntry(current)) return true;
    previous = current;
    current = path.dirname(current);
  }
  return false;
}

function isMountPoint(dir: string, dirDev: number): boolean {
  const parent = path.dirname(dir);
  if (parent === dir) return true;
  try {
    return statSync(parent).dev !== dirDev;
  } catch {
    // Unreadable parent: fail closed rather than risk writing to a volume root.
    return true;
  }
}

/**
 * Best-effort macOS Spotlight suppression for a Farmslot-managed non-git state/scratch directory.
 *
 * Writes an empty `.metadata_never_index` marker inside `dir` so macOS `mds_stores` / `mdworker`
 * skip indexing high-churn runtime state.
 *
 * Guarantees:
 * - No-op on non-macOS platforms (`platform !== 'darwin'`).
 * - Idempotent: never modifies or re-touches an existing marker file.
 * - Never follows symlinks (strips trailing slashes on `dir` before `lstat`, uses `O_NOFOLLOW`).
 * - Never writes to a filesystem root or volume mount point.
 * - Never writes inside a git working tree (refuses if `.git` exists at `dir` or any ancestor,
 *   unless `allowAncestorGit` is set for an explicitly gitignored subdirectory).
 * - Best-effort: never throws on missing dirs, permission errors, or read-only filesystems.
 *
 * Returns `true` when the marker file was created or already exists as a regular file,
 * and `false` when skipped or unable to write.
 */
export function excludeDirFromSpotlight(
  dir: string,
  options?: ExcludeFromSpotlightOptions,
): boolean {
  const platform = options?.platform ?? process.platform;
  if (platform !== 'darwin') return false;
  if (!dir) return false;

  // Resolve to strip any trailing path separators so lstat inspects the final entry itself
  // instead of following a trailing slash through a symlink.
  const normalized = path.resolve(dir);

  let dirStat;
  try {
    dirStat = lstatSync(normalized);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false;
  } catch {
    // Missing, unreadable, or inaccessible target directory: best-effort no-op.
    return false;
  }

  if (isMountPoint(normalized, dirStat.dev)) return false;
  if (isInsideGitWorktree(normalized, options?.allowAncestorGit === true)) return false;

  const markerPath = path.join(normalized, SPOTLIGHT_EXCLUDE_FILENAME);
  const noFollow = constants.O_NOFOLLOW ?? 0;
  try {
    const fd = openSync(
      markerPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow,
      0o644,
    );
    try {
      return true;
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') {
      try {
        const markerStat = lstatSync(markerPath);
        return !markerStat.isSymbolicLink() && markerStat.isFile();
      } catch {
        // Concurrent removal or permission change on existing marker: best-effort no-op.
        return false;
      }
    }
    // Read-only FS (EROFS), permissions (EACCES/EPERM), symlink loops (ELOOP), or races:
    // Spotlight suppression is best-effort and must never break runtime state initialization.
    return false;
  }
}
