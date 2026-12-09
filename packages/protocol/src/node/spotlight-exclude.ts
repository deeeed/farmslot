import { closeSync, constants, lstatSync, openSync } from 'node:fs';
import path from 'node:path';

export const SPOTLIGHT_EXCLUDE_FILENAME = '.metadata_never_index';

export interface ExcludeFromSpotlightOptions {
  /** Override `process.platform` for deterministic cross-platform testing. */
  platform?: NodeJS.Platform;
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

/**
 * Best-effort macOS Spotlight suppression for a Farmslot-managed non-git state/scratch directory.
 *
 * Writes an empty `.metadata_never_index` marker inside `dir` so macOS `mds_stores` / `mdworker`
 * skip indexing high-churn runtime state.
 *
 * Guarantees:
 * - No-op on non-macOS platforms (`platform !== 'darwin'`).
 * - Idempotent: never modifies or re-touches an existing marker file.
 * - Never follows symlinks (neither `dir` itself nor the marker file).
 * - Never writes inside a git working tree (refuses if `path.join(dir, '.git')` exists).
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

  try {
    const dirStat = lstatSync(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false;
  } catch {
    // Missing, unreadable, or inaccessible target directory: best-effort no-op.
    return false;
  }

  if (hasGitEntry(dir)) return false;

  const markerPath = path.join(dir, SPOTLIGHT_EXCLUDE_FILENAME);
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
