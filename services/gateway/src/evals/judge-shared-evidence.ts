import { copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

import type { FamilyObservabilityArtifact } from '@farmslot/protocol';

import { EVAL_WORKER_EVIDENCE_DIR } from '../core/artifact-copy-policy.js';

/** Task files the judge rewrites after the freeze: the recipe harness record and review learnings. */
const JUDGE_SHARED = new Set(['artifacts/provider-execution.json', 'artifacts/learnings.md']);
const WORKER_COPY_DIR = `artifacts/${EVAL_WORKER_EVIDENCE_DIR}`;

/**
 * Copies the worker's bytes of each judge-shared file to a gateway-owned path only the freeze
 * writes, and points the frozen entry there, so its path and digest keep naming the same bytes.
 */
export async function pinJudgeSharedWorkerEvidence(
  taskDir: string,
  evidence: FamilyObservabilityArtifact[],
): Promise<FamilyObservabilityArtifact[]> {
  return Promise.all(
    evidence.map(async (entry) => {
      if (!JUDGE_SHARED.has(entry.path)) return entry;
      const copy = `${WORKER_COPY_DIR}/${path.posix.basename(entry.path)}`;
      await mkdir(path.join(taskDir, WORKER_COPY_DIR), { recursive: true });
      await copyFile(path.join(taskDir, entry.path), path.join(taskDir, copy));
      return { ...entry, path: copy };
    }),
  );
}

/**
 * Throws unless every frozen entry still names its bytes. A package frozen before the copies
 * existed names the shared files, whose worker bytes the judge may have replaced; those entries
 * keep their frozen digests unchecked.
 */
export function verifyFrozenEvidence(
  frozen: FamilyObservabilityArtifact[],
  actual: FamilyObservabilityArtifact[],
): void {
  for (const expected of frozen) {
    if (JUDGE_SHARED.has(expected.path)) continue;
    const found = actual.find(({ path: file }) => file === expected.path);
    if (!found || found.sha256 !== expected.sha256 || found.sizeBytes !== expected.sizeBytes)
      throw new Error(`Frozen eval worker evidence changed: ${expected.path}`);
  }
}
