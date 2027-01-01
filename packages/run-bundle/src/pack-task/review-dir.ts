// Optional external blind review outputs (`--review-dir`), strictly allowlisted (ADR-039 A14).
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

import { isRecord } from '@farmslot/protocol';

import type { TaskTreeFile } from './task-tree.js';
import { decodeText, parseJson, refusePack } from './types.js';

export const REVIEW_DIR_ALLOWLIST = ['feedback.md', 'result.json', 'REVIEW.md'] as const;

export interface ExternalReviewDir {
  root: string;
  files: TaskTreeFile[];
}

export function readReviewDir(
  reviewDir: string,
  existingTaskFiles: readonly TaskTreeFile[],
): ExternalReviewDir {
  const dirStats = statSync(reviewDir, { throwIfNoEntry: false });
  if (!dirStats?.isDirectory()) refusePack('--review-dir does not name a directory.');
  const root = realpathSync(reviewDir);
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
