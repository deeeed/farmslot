import {
  type FamilyObservabilityArtifact,
  isRecord,
  type RunArtifactBundleRef,
} from '@farmslot/protocol';

export function isRunArtifactBundleRef(value: unknown): value is RunArtifactBundleRef {
  return (
    isRecord(value) &&
    typeof value.storeId === 'string' &&
    typeof value.bundleDigest === 'string' &&
    typeof value.taskKey === 'string' &&
    typeof value.manifestDigest === 'string'
  );
}

/** Extract and validate the retained bundle reference embedded in `first-output.proof.json`. */
export function proofBundleRefFromProofJson(
  text: string | undefined,
): RunArtifactBundleRef | undefined {
  if (!text) return undefined;
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed) || parsed.bundle === undefined) return undefined;
  if (!isRunArtifactBundleRef(parsed.bundle)) {
    throw new Error('Frozen proof bundle reference is invalid');
  }
  return parsed.bundle;
}

/** Extract verified artifact inventory entries from `first-output.proof.json`. */
export function proofArtifactsFromProofJson(
  text: string | undefined,
  inferPurpose: (relativeArtifactPath: string) => string,
): FamilyObservabilityArtifact[] | undefined {
  if (!text) return undefined;
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed) || !Array.isArray(parsed.artifacts)) return undefined;
  const artifacts: FamilyObservabilityArtifact[] = [];
  for (const entry of parsed.artifacts) {
    if (
      !isRecord(entry) ||
      typeof entry.runId !== 'string' ||
      typeof entry.familyId !== 'string' ||
      typeof entry.path !== 'string' ||
      !entry.path.startsWith('artifacts/') ||
      typeof entry.sha256 !== 'string' ||
      typeof entry.sizeBytes !== 'number'
    ) {
      throw new Error('Frozen proof artifact inventory entry is invalid');
    }
    artifacts.push({
      runId: entry.runId,
      familyId: entry.familyId,
      path: entry.path,
      purpose: inferPurpose(entry.path.slice('artifacts/'.length)),
      source: 'task-artifact',
      sizeBytes: entry.sizeBytes,
      sha256: entry.sha256,
    });
  }
  return artifacts.sort((a, b) => a.path.localeCompare(b.path));
}
