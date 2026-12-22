import { isRecord, type RunArtifactBundleRef } from '@farmslot/protocol';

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
