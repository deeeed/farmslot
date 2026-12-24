import { copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

import type {
  EvalMedia,
  FamilyObservabilityArtifact,
  ResultPackageManifest,
} from '@farmslot/protocol';

import { EVAL_WORKER_EVIDENCE_DIR } from '../core/artifact-copy-policy.js';

/** Task files the judge rewrites after the freeze: the recipe harness record and review learnings. */
const JUDGE_SHARED = new Set(['artifacts/provider-execution.json', 'artifacts/learnings.md']);
const WORKER_COPY_DIR = `artifacts/${EVAL_WORKER_EVIDENCE_DIR}`;
export const FIRST_OUTPUT_DIFF_COPY = `${WORKER_COPY_DIR}/first-output.diff`;
export const FINAL_OUTPUT_DIFF_COPY = `${WORKER_COPY_DIR}/final-output.diff`;

/**
 * Copies the worker's bytes of each judge-shared file to a gateway-owned path only the freeze
 * writes, and points the frozen entry there, so its path and digest keep naming the same bytes.
 */
export async function pinJudgeSharedWorkerEvidence(
  taskDir: string,
  evidence: FamilyObservabilityArtifact[],
  resolveSource?: (relativePath: string) => Promise<string | null>,
): Promise<FamilyObservabilityArtifact[]> {
  return Promise.all(
    evidence.map(async (entry) => {
      if (!JUDGE_SHARED.has(entry.path)) return entry;
      const copy = `${WORKER_COPY_DIR}/${path.posix.basename(entry.path)}`;
      const source = (await resolveSource?.(entry.path)) ?? path.join(taskDir, entry.path);
      await mkdir(path.join(taskDir, WORKER_COPY_DIR), { recursive: true });
      await copyFile(source, path.join(taskDir, copy));
      return { ...entry, path: copy };
    }),
  );
}

/**
 * Throws unless every frozen entry still names its bytes, and returns the entries that do. A
 * package frozen before the copies existed names the shared files, whose worker bytes the judge
 * may have replaced; those entries are dropped and reported missing rather than advertised with
 * digests nothing serves. A worker fix turn can rewrite any task file, so after one an entry the
 * frozen bundle cannot serve is dropped the same way.
 */
export function verifyFrozenEvidence(
  frozen: { validationEvidence: FamilyObservabilityArtifact[]; missingData: string[] },
  actual: FamilyObservabilityArtifact[],
  afterFixTurn = false,
): { validationEvidence: FamilyObservabilityArtifact[]; missingData: string[] } {
  const validationEvidence = frozen.validationEvidence.filter((expected) => {
    const found = actual.find(({ path: file }) => file === expected.path);
    const same =
      !!found && found.sha256 === expected.sha256 && found.sizeBytes === expected.sizeBytes;
    if (!same && !afterFixTurn && !JUDGE_SHARED.has(expected.path))
      throw new Error(`Frozen eval worker evidence changed: ${expected.path}`);
    return same;
  });
  const dropped = validationEvidence.length < frozen.validationEvidence.length;
  return {
    validationEvidence,
    missingData: dropped
      ? [...new Set([...frozen.missingData, 'frozen-worker-evidence-unavailable'])]
      : frozen.missingData,
  };
}

/**
 * The first output's package once a fix turn ran: its diff at a path the fix cannot
 * rewrite, and no visual or requirement that names a dropped entry.
 */
export function firstOutputAfterFixTurn(
  frozen: ResultPackageManifest,
  kept: FamilyObservabilityArtifact[],
): ResultPackageManifest {
  const dropped = new Set(frozen.validationEvidence.map(({ path: file }) => file));
  for (const { path: file } of kept) dropped.delete(file);
  const served = ({ artifact }: EvalMedia) => !dropped.has(artifact.path);
  const { rejectedVisualEvidence, ...rest } = frozen;
  const rejected = rejectedVisualEvidence?.filter(served);
  const sharedDiff = frozen.diff.artifactPath;
  return {
    ...rest,
    diff: sharedDiff ? { ...frozen.diff, artifactPath: FIRST_OUTPUT_DIFF_COPY } : frozen.diff,
    visualEvidence: frozen.visualEvidence.filter(served),
    ...(rejected?.length ? { rejectedVisualEvidence: rejected } : {}),
    evidenceRequirements: frozen.evidenceRequirements?.map((requirement) => {
      if (!requirement.artifactPaths) return requirement;
      const artifactPaths = requirement.artifactPaths
        .filter((file) => !dropped.has(file))
        .map((file) => (file === sharedDiff ? FIRST_OUTPUT_DIFF_COPY : file));
      if (artifactPaths.length || !requirement.artifactPaths.length)
        return { ...requirement, artifactPaths };
      return {
        ...requirement,
        artifactPaths,
        state: 'missing',
        note: 'The fix turn rewrote this evidence and no frozen copy is retained.',
      };
    }),
  };
}
