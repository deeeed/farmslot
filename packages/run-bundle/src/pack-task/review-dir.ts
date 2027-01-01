// Optional external blind review outputs (`--review-dir`), strictly allowlisted (ADR-039 A14).
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';

import { isRecord } from '@farmslot/protocol';

import type { TaskTreeFile } from './task-tree.js';
import { decodeText, parseJson, refusePack } from './types.js';

export const REVIEW_DIR_ALLOWLIST = ['feedback.md', 'result.json', 'REVIEW.md'] as const;

export interface ExternalReviewDir {
  root: string;
  files: TaskTreeFile[];
}

/** Validates that `--review-dir` is a real, non-symlink directory strictly outside `taskDir`. */
export function resolveExternalReviewDirRoot(reviewDir: string, canonicalTaskDir: string): string {
  // Strip trailing separators so POSIX lstat inspects the symlink itself rather than its target.
  const target = path.resolve(reviewDir);
  const dirStats = lstatSync(target, { throwIfNoEntry: false });
  if (!dirStats) refusePack('--review-dir does not name a directory.');
  if (dirStats.isSymbolicLink()) refusePack('--review-dir must not be a symbolic link.');
  if (!dirStats.isDirectory()) refusePack('--review-dir does not name a directory.');
  const root = realpathSync(target);
  if (
    root === canonicalTaskDir ||
    root.startsWith(`${canonicalTaskDir}${path.sep}`) ||
    canonicalTaskDir.startsWith(`${root}${path.sep}`)
  ) {
    refusePack('--review-dir must be outside the task directory.');
  }
  return root;
}

export function readReviewDir(
  reviewDir: string,
  canonicalTaskDir: string,
  existingTaskFiles: readonly TaskTreeFile[],
): ExternalReviewDir {
  const root = resolveExternalReviewDirRoot(reviewDir, canonicalTaskDir);
  const existingRelatives = new Set(existingTaskFiles.map((file) => file.relative));
  const files: TaskTreeFile[] = [];

  for (const name of REVIEW_DIR_ALLOWLIST) {
    const source = path.join(root, name);
    const stats = lstatSync(source, { throwIfNoEntry: false });
    if (!stats) continue;
    const relative = `artifacts/review/${name}`;
    if (stats.isSymbolicLink()) refusePack(`${relative} is a symbolic link.`);
    if (!stats.isFile()) refusePack(`${relative} is not a regular file.`);
    if (existingRelatives.has(relative))
      refusePack(`${relative} already exists in the task directory.`);
    const raw = decodeText(readFileSync(source));
    if (raw === undefined) refusePack(`${relative} is not UTF-8 text.`);
    if (name.endsWith('.json') && !isRecord(parseJson(raw)))
      refusePack(`${relative} is not a JSON object.`);
    files.push({ source, original: relative, relative });
  }

  if (files.length === 0) {
    refusePack(`--review-dir contains none of ${REVIEW_DIR_ALLOWLIST.join(', ')}.`);
  }
  return { root, files };
}
