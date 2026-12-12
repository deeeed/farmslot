import { copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

import type { FamilyObservabilityArtifact } from '@farmslot/protocol';

/** Task files the judge rewrites after the freeze: the recipe harness record and review learnings. */
const JUDGE_SHARED = new Set(['artifacts/provider-execution.json', 'artifacts/learnings.md']);
const WORKER_COPY_DIR = 'artifacts/eval-first-output/worker';

/**
 * Copies the worker's bytes of each judge-shared file to a path only the freeze writes,
 * and points the frozen entry there, so its path and digest keep naming the same bytes.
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
