import {
  type RunVisual,
  type RunVisualEvidence,
  type RunVisualPair,
  selectRunVisualEvidence,
} from '@farmslot/review-dispatch';

import {
  type ArtifactManifestEntry,
  artifactUrlForEntry,
  type VisualArtifactPair,
} from '../../lib/artifact-url';

export type CompanionRunVisual = RunVisual<ArtifactManifestEntry>;
export type CompanionVisualEvidence = RunVisualEvidence<ArtifactManifestEntry>;

export const selectCompanionVisualEvidence = selectRunVisualEvidence<ArtifactManifestEntry>;

/** The capture as the viewers address it: an attempt's own file names its attempt. */
export function visualArtifactEntry(visual: CompanionRunVisual): ArtifactManifestEntry {
  // Unqualified, a task folder's path can resolve to the promoted attempt's same-named file.
  if (visual.source === 'run')
    return visual.rootGroup && !visual.artifact.recipeRunId
      ? { ...visual.artifact, recipeRunId: visual.rootGroup.id }
      : visual.artifact;
  const { artifact, group } = visual;
  return {
    ...artifact,
    bundleDigest: artifact.bundleDigest ?? group.artifactBundle?.bundleDigest,
    recipeRunId: group.id,
    sourceLabel: group.label,
    sourceStatus: group.status,
  };
}

export function visualUrl(gatewayUrl: string, runId: string, visual: CompanionRunVisual): string {
  return artifactUrlForEntry(gatewayUrl, runId, visualArtifactEntry(visual));
}

export function visualPairForPreview(
  pair: RunVisualPair<ArtifactManifestEntry>,
  urlFor: (visual: CompanionRunVisual) => string,
): VisualArtifactPair {
  return {
    before: { ...visualArtifactEntry(pair.before), url: urlFor(pair.before) },
    after: { ...visualArtifactEntry(pair.after), url: urlFor(pair.after) },
    stem: pair.claimId,
  };
}
