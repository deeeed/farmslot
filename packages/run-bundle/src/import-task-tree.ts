import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';

import type { RunBundleEntryMeta, RunBundleManifest } from '@farmslot/protocol';
import {
  assertApprovedTaskRestoreRelativePath,
  resolveTaskFileAbsolute,
} from '@farmslot/protocol/runs/portable-bundle';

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
  bundleDir: string;
  manifest: RunBundleManifest;
  taskKey: string;
  destDir: string;
}): void {
  const prefix = `tasks/${input.taskKey}/`;
  const bundleRoot = path.resolve(input.bundleDir);
  mkdirSync(input.destDir, { recursive: true });
  for (const [key, meta] of Object.entries(input.manifest.entries)) {
    assertManifestEntryPathMatchesKey(key, meta);
    if (!key.startsWith(prefix)) continue;
    const suffix = key.slice(prefix.length);
    const sourcePath = resolvePathInsideRoot(bundleRoot, key);
    const destPath = path.join(input.destDir, suffix);
    mkdirSync(path.dirname(destPath), { recursive: true });
    cpSync(sourcePath, destPath);
  }
}

export interface RestoredTaskTree {
  taskFile: string;
  /** Set when this call created the task directory (and owns rolling it back on import failure). */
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
  const existedBefore = existsSync(destDir);
  try {
    copyListedTaskTreeFiles({
      bundleDir: input.bundleDir,
      manifest: input.manifest,
      taskKey: input.taskKey,
      destDir,
    });
  } catch (error) {
    if (!existedBefore) rmSync(destDir, { recursive: true, force: true });
    throw error;
  }
  const taskFileRelative = taskRelative ?? `${relativeDir}/TASK.md`;
  return {
    taskFile: resolveTaskFileAbsolute(input.farmslotRoot, taskFileRelative),
    ...(existedBefore ? {} : { createdDir: destDir }),
  };
}
