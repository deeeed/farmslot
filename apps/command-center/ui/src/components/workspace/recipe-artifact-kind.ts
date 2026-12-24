import type { ArtifactRef } from '@farmslot/protocol';
import { isRunArtifactImagePath } from '@farmslot/protocol';

function artifactMimeType(artifact: ArtifactRef): string {
  return artifact.mimeType?.toLowerCase().trim() ?? '';
}

function artifactType(artifact: ArtifactRef): string {
  return artifact.type?.toLowerCase().trim() ?? '';
}

export function isVideoRecipeArtifact(artifact: ArtifactRef): boolean {
  const mimeType = artifactMimeType(artifact);
  return (
    artifactType(artifact) === 'video' ||
    mimeType.startsWith('video/') ||
    /\.(mp4|mov|webm)$/i.test(artifact.path)
  );
}

export function isImageRecipeArtifact(artifact: ArtifactRef): boolean {
  const mimeType = artifactMimeType(artifact);
  return (
    artifactType(artifact) === 'screenshot' ||
    mimeType.startsWith('image/') ||
    isRunArtifactImagePath(artifact.path)
  );
}

export function isVisualRecipeArtifact(artifact: ArtifactRef): boolean {
  return isImageRecipeArtifact(artifact) || isVideoRecipeArtifact(artifact);
}
