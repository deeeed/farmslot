import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import path from 'node:path';

import type { RunBundleEntryMeta, RunBundleManifest, RunBundleRunEntry } from '@farmslot/protocol';
import {
  assertApprovedTaskRestoreRelativePath,
  resolveTaskFileAbsolute,
} from '@farmslot/protocol/runs/portable-bundle';

import { withBundleLock } from './retained/locks.js';
import type { RunBundleStore } from './retained.js';
import {
  assertSafeBundleRelativePath,
  assertSafeBundleSegment,
  resolvePathInsideRoot,
} from './safe-paths.js';

export function assertManifestEntryPathMatchesKey(key: string, meta: RunBundleEntryMeta): void {
  assertSafeBundleRelativePath(key);
  if (meta.path !== key) {
    throw new Error(`Bundle entry path alias not allowed: ${key} -> ${meta.path}`);
  }
}

/**
 * Verifies no existing path segment between `farmslotRoot` and `destDir` is a symbolic link
 * and that the deepest existing ancestor resolves inside the canonical `farmslotRoot`.
 */
export function assertNoSymlinkAncestorsInsideRoot(farmslotRoot: string, destDir: string): void {
  const root = path.resolve(farmslotRoot);
  const canonicalRoot = realpathSync(root);
  const target = path.resolve(destDir);
  const relative = path.relative(root, target);
  if (!relative || relative === '.' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Refusing task tree path outside farmslot root: ${destDir}`);
  }
  let current = root;
  let deepestExisting: string | undefined;
  for (const segment of relative.split(path.sep)) {
    current = path.join(current, segment);
    const stats = lstatSync(current, { throwIfNoEntry: false });
    if (!stats) break;
    if (stats.isSymbolicLink()) {
      throw new Error(
        `Refusing task tree operation through symbolic link: ${path.relative(root, current)}`,
      );
    }
    deepestExisting = current;
  }
  if (deepestExisting) {
    const canonicalExisting = realpathSync(deepestExisting);
    if (
      canonicalExisting !== canonicalRoot &&
      !canonicalExisting.startsWith(`${canonicalRoot}${path.sep}`)
    ) {
      throw new Error(`Task tree path escapes farmslot root: ${destDir}`);
    }
  }
}

/** Destination relative directory for an ordinary bundle entry. */
export function plannedTaskRestoreRelativeDir(entry: RunBundleRunEntry): string | undefined {
  if (!entry.taskKey || entry.origin) return undefined;
  const taskRelative = entry.taskRelativePath?.replace(/\\/g, '/');
  if (taskRelative) {
    assertApprovedTaskRestoreRelativePath(taskRelative);
    return path.dirname(taskRelative);
  }
  assertSafeBundleSegment(entry.taskKey, 'task key');
  return path.join('.sandbox', 'imported', 'tasks', entry.taskKey).replace(/\\/g, '/');
}

/**
 * Rejects parent/child overlaps and conflicting exact/case-aliased ordinary task destinations
 * within a single bundle before any files are copied (allowing shared dirs only when all
 * overlapping files have identical content hashes, as in family exports).
 */
export function assertNoConflictingTaskRestoreDirs(
  manifest: RunBundleManifest,
  entries: readonly { entry: RunBundleRunEntry; relativeDir: string }[],
): void {
  const byDir = new Map<string, { rawDir: string; hashes: Map<string, string> }>();
  const fileHashesFor = (taskKey: string): Map<string, string> => {
    const prefix = `tasks/${taskKey}/`;
    const hashes = new Map<string, string>();
    for (const [key, meta] of Object.entries(manifest.entries)) {
      if (key.startsWith(prefix)) {
        const relFile = path.posix.normalize(key.slice(prefix.length).replace(/\\/g, '/'));
        hashes.set(relFile.toLowerCase(), meta.sha256);
      }
    }
    return hashes;
  };
  for (const { entry, relativeDir } of entries) {
    const normalized = path.posix
      .normalize(relativeDir.replace(/\\/g, '/'))
      .replace(/\/+$/u, '')
      .toLowerCase();
    const hashes = entry.taskKey ? fileHashesFor(entry.taskKey) : new Map<string, string>();
    const existing = byDir.get(normalized);
    if (existing) {
      for (const [file, sha] of hashes) {
        const prev = existing.hashes.get(file);
        if (prev !== undefined && prev !== sha) {
          throw new Error(
            `Bundle contains conflicting task restore destinations: ${existing.rawDir} and ${relativeDir}`,
          );
        }
        existing.hashes.set(file, sha);
      }
      continue;
    }
    byDir.set(normalized, { rawDir: relativeDir, hashes });
  }
  for (const [normalized, info] of byDir) {
    let cursor = normalized;
    while (cursor.includes('/')) {
      cursor = cursor.slice(0, cursor.lastIndexOf('/'));
      const ancestor = byDir.get(cursor);
      if (ancestor) {
        throw new Error(
          `Bundle contains overlapping task restore directories: ${ancestor.rawDir} and ${info.rawDir}`,
        );
      }
    }
  }
}

function assertNoUnlistedFilesInBundleSubtree(
  bundleDir: string,
  manifest: RunBundleManifest,
  relativeDir: string,
): void {
  const bundleRoot = path.resolve(bundleDir);
  const subtreeRoot = resolvePathInsideRoot(bundleRoot, relativeDir);
  if (!existsSync(subtreeRoot)) return;

  const walk = (currentDir: string): void => {
    for (const entry of readdirSync(currentDir)) {
      const sourcePath = path.join(currentDir, entry);
      const stats = statSync(sourcePath);
      if (stats.isDirectory()) {
        walk(sourcePath);
        continue;
      }
      if (!stats.isFile()) continue;
      const relative = path.relative(bundleRoot, sourcePath).replace(/\\/g, '/');
      if (!manifest.entries[relative]) {
        throw new Error(`Bundle contains unlisted file: ${relative}`);
      }
    }
  };
  walk(subtreeRoot);
}

function copyListedTaskTreeFiles(input: {
  farmslotRoot: string;
  bundleDir: string;
  manifest: RunBundleManifest;
  taskKey: string;
  destDir: string;
}): void {
  const prefix = `tasks/${input.taskKey}/`;
  const bundleRoot = path.resolve(input.bundleDir);
  const targets: Array<{ sourcePath: string; destPath: string }> = [];
  for (const [key, meta] of Object.entries(input.manifest.entries)) {
    assertManifestEntryPathMatchesKey(key, meta);
    if (!key.startsWith(prefix)) continue;
    const suffix = key.slice(prefix.length);
    const sourcePath = resolvePathInsideRoot(bundleRoot, key);
    const destPath = resolvePathInsideRoot(path.resolve(input.destDir), suffix);
    assertNoSymlinkAncestorsInsideRoot(input.farmslotRoot, destPath);
    targets.push({ sourcePath, destPath });
  }
  mkdirSync(input.destDir, { recursive: true });
  for (const { sourcePath, destPath } of targets) {
    assertNoSymlinkAncestorsInsideRoot(input.farmslotRoot, destPath);
    mkdirSync(path.dirname(destPath), { recursive: true });
    cpSync(sourcePath, destPath);
  }
}

export interface RestoredTaskTree {
  taskFile: string;
  /** Set when this call exclusively created the task directory and owns rollback on failure. */
  createdDir?: string;
}

export function restoreTaskTree(input: {
  bundleDir: string;
  farmslotRoot: string;
  manifest: RunBundleManifest;
  taskKey: string;
  taskRelativePath?: string;
  /** Names the restored directory when the bundle gives no path. */
  restoreKey: string;
}): RestoredTaskTree | null {
  assertSafeBundleSegment(input.taskKey, 'task key');
  const taskBundleDir = path.join('tasks', input.taskKey).replace(/\\/g, '/');
  const sourceTaskDir = resolvePathInsideRoot(path.resolve(input.bundleDir), taskBundleDir);
  if (!existsSync(sourceTaskDir)) return null;
  assertNoUnlistedFilesInBundleSubtree(input.bundleDir, input.manifest, taskBundleDir);
  const taskRelative = input.taskRelativePath?.replace(/\\/g, '/');
  if (taskRelative) {
    assertApprovedTaskRestoreRelativePath(taskRelative);
  }
  const relativeDir = taskRelative
    ? path.dirname(taskRelative)
    : path.join('.sandbox', 'imported', 'tasks', input.restoreKey).replace(/\\/g, '/');
  const destDir = resolvePathInsideRoot(path.resolve(input.farmslotRoot), relativeDir);
  assertNoSymlinkAncestorsInsideRoot(input.farmslotRoot, destDir);
  const existedBefore = existsSync(destDir);
  if (!existedBefore) {
    mkdirSync(path.dirname(destDir), { recursive: true });
    assertNoSymlinkAncestorsInsideRoot(input.farmslotRoot, destDir);
    mkdirSync(destDir);
  }
  try {
    copyListedTaskTreeFiles({
      farmslotRoot: input.farmslotRoot,
      bundleDir: input.bundleDir,
      manifest: input.manifest,
      taskKey: input.taskKey,
      destDir,
    });
  } catch (error) {
    if (!existedBefore) {
      try {
        assertNoSymlinkAncestorsInsideRoot(input.farmslotRoot, destDir);
        rmSync(destDir, { recursive: true, force: true });
      } catch (cleanupError) {
        console.error(
          `[run-bundle] task tree cleanup failed for ${destDir}: ${
            cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
          }`,
        );
      }
    }
    throw error;
  }
  const taskFileRelative = taskRelative ?? `${relativeDir}/TASK.md`;
  return {
    taskFile: resolveTaskFileAbsolute(input.farmslotRoot, taskFileRelative),
    ...(existedBefore ? {} : { createdDir: destDir }),
  };
}

/** Removes uncommitted task directories created by `restoreTaskTree` without masking the root error. */
export function rollbackCreatedTaskDirs(farmslotRoot: string, dirs: readonly string[]): void {
  for (const dir of dirs) {
    try {
      assertNoSymlinkAncestorsInsideRoot(farmslotRoot, dir);
      rmSync(dir, { recursive: true, force: true });
    } catch (cleanupError) {
      console.error(
        `[run-bundle] rollback cleanup failed for ${dir}: ${
          cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
        }`,
      );
    }
  }
}

/**
 * Serializes concurrent imports restoring ordinary task directories across exact matches,
 * case aliases on case-insensitive filesystems, parent/child overlaps, and mixed bundles.
 */
export async function withTaskTreeLocks<T>(
  store: RunBundleStore,
  manifest: RunBundleManifest,
  entries: readonly { entry: RunBundleRunEntry; relativeDir: string }[],
  fn: () => Promise<T>,
): Promise<T> {
  if (entries.length === 0) return fn();
  assertNoConflictingTaskRestoreDirs(manifest, entries);
  return withBundleLock(
    store,
    'import-task-tree-restore.lock',
    { label: 'import task tree restore' },
    fn,
  );
}
