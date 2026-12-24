import type { RunArtifactBundleRef } from '@farmslot/protocol';

import type { LinkedEvidencePin } from './pinned-snapshot.js';

export function normalizeBundleDigest(digest: string | null | undefined): string | undefined {
  return digest
    ?.trim()
    .toLowerCase()
    .replace(/^sha256:/, '');
}

type BundleDigest = Pick<RunArtifactBundleRef, 'bundleDigest'>;

/** Whether a loaded snapshot is the bundle the gateway serves as the run's current evidence. */
function isCurrentBundle(
  run: { artifactBundle?: BundleDigest; output?: { artifactBundle?: BundleDigest } | null },
  digest: string | undefined,
): boolean {
  const current = normalizeBundleDigest(
    (run.artifactBundle ?? run.output?.artifactBundle)?.bundleDigest,
  );
  return !digest || !current || digest === current;
}

/** A decision that is settled keeps the evidence it was settled on. */
export function pinsSettledDecision(pin: LinkedEvidencePin): boolean {
  if (pin?.status !== 'ready' && pin?.status !== 'output-review' && pin?.status !== 'review')
    return false;
  return Boolean(pin.decision.resolvedAt);
}

/** Whether what a loaded pin names is the run's current evidence, and can stand in for it. */
export function pinsCurrentEvidence(
  run: Parameters<typeof isCurrentBundle>[0],
  pin: LinkedEvidencePin,
  loadedDigest: string | undefined,
): boolean {
  return !pinsSettledDecision(pin) && isCurrentBundle(run, loadedDigest);
}
