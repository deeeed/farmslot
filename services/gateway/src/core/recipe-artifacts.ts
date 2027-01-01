import type { RecipeArtifactType } from '@farmslot/protocol';
import { inferArtifactPurpose } from '@farmslot/run-bundle';

export {
  type LatestValidRecipeRunPointer,
  sanitizeLatestValidRecipeRunPointer,
} from '@farmslot/protocol';
export { inferArtifactPurpose };

const TYPED_ARTIFACT_PURPOSES = new Map<RecipeArtifactType, string>([
  ['screenshot', 'screenshot'],
  ['log', 'log'],
  ['trace', 'trace'],
  ['summary', 'summary'],
  ['json', 'json'],
  ['report', 'report'],
  ['metric', 'metric'],
  ['diff', 'diff'],
  ['recipe', 'recipe'],
  ['other', 'other'],
]);

export function inferTypedArtifactPurpose(type: string, relativePath: string): string {
  if (type === 'video') {
    const inferred = inferArtifactPurpose(relativePath);
    return inferred.startsWith('video') ? inferred : 'video';
  }
  return TYPED_ARTIFACT_PURPOSES.get(type as RecipeArtifactType) ?? 'other';
}
