// Where a trial keeps the diffs of its first and post-fix outputs.
import { copyFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import type { Run } from '@farmslot/protocol';

import { EVAL_WORKER_EVIDENCE_DIR } from '../core/artifact-copy-policy.js';
import { atomicWriteTextFile } from '../run-engine/diff-artifact-utils.js';

// A fix turn rewrites the shared `artifacts/diff.txt`, so each output gets a path of its own.
export const FIRST_OUTPUT_DIFF_COPY = `artifacts/${EVAL_WORKER_EVIDENCE_DIR}/first-output.diff`;
export const FINAL_OUTPUT_DIFF_COPY = `artifacts/${EVAL_WORKER_EVIDENCE_DIR}/final-output.diff`;

/** The first output's checkpoint, or undefined before one is written. */
export async function readCheckpoint(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    // No checkpoint yet: the caller captures the output now.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

/** Writes an output's diff beside the package, and to the task when its provenance names a copy. */
export async function writeOutputDiff(
  run: Run,
  file: string,
  text: string,
  artifactPath: string | undefined,
): Promise<void> {
  await atomicWriteTextFile(file, text);
  if (artifactPath !== FIRST_OUTPUT_DIFF_COPY && artifactPath !== FINAL_OUTPUT_DIFF_COPY) return;
  const copy = path.join(path.dirname(run.taskFile!), artifactPath);
  await mkdir(path.dirname(copy), { recursive: true });
  await copyFile(file, copy);
}
