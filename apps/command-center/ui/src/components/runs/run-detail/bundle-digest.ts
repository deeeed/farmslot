import type { RunArtifactBundleRef } from '@farmslot/protocol';

export function normalizeBundleDigest(digest: string | null | undefined): string | undefined {
  return digest
    ?.trim()
    .toLowerCase()
    .replace(/^sha256:/, '');
}

type BundleDigest = Pick<RunArtifactBundleRef, 'bundleDigest'>;

/** Whether a loaded snapshot is the bundle the gateway serves as the run's current evidence. */
export function isCurrentBundle(
  run: { artifactBundle?: BundleDigest; output?: { artifactBundle?: BundleDigest } | null },
  digest: string | undefined,
): boolean {
  const current = normalizeBundleDigest(
    (run.artifactBundle ?? run.output?.artifactBundle)?.bundleDigest,
  );
  return !digest || !current || digest === current;
}
