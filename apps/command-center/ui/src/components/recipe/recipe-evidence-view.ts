import {
  type ArtifactRef,
  type RecipeRunArtifactGroup,
  withArtifactBundleDigest,
} from '@farmslot/protocol';

import { colors } from '../../styles/theme-tokens.js';
import { gatewayResourceUrl } from '../../utils/gateway-origin.js';
import { artifactLightboxItems, artifactLightboxPairs } from '../shared/artifact-lightbox-model.js';
import type { LightboxItem, LightboxPair } from '../shared/media-lightbox-types.js';
import {
  isVideoRecipeArtifact,
  isVisualRecipeArtifact,
} from '../workspace/recipe-artifact-kind.js';

import { selectedRecipeRunRequestId } from './recipe-evidence-model.js';

export interface RecipeHostLike {
  artifactManifest?: ArtifactRef[] | null;
  recipeJson?: string | null;
  runId?: string;
}

export function recipeRunKindLabel(group: RecipeRunArtifactGroup): string {
  if (group.groupKind === 'latest-valid') return 'Promoted';
  if (group.groupKind === 'live-run') return 'Attempted';
  return 'Bundle';
}

export function recipeRunStatusLabel(group: RecipeRunArtifactGroup): string {
  if (group.status === 'pass') return 'Valid';
  if (group.status === 'fail') return 'Failed';
  return 'Info';
}

export function recipeRunStatusColor(group: RecipeRunArtifactGroup): string {
  if (group.status === 'pass') return colors.statusOk;
  if (group.status === 'fail') return colors.statusFail;
  return colors.textMuted;
}

export function recipeRunHelpText(group: RecipeRunArtifactGroup | null): string {
  if (!group) {
    return 'Recipe package = task-level definition and review assets. Latest passing evidence = promoted successful run proof.';
  }
  if (group.groupKind === 'latest-valid') {
    return 'Latest passing evidence = promoted successful run proof backing the current evidence view.';
  }
  if (group.groupKind === 'live-run') {
    return 'Attempted run = inspectable execution attempt, not promoted as default evidence until it passes.';
  }
  return 'Recipe package = task-level definition and review assets. Latest passing evidence = promoted successful run proof.';
}

export function recipeRunSourceDetail(
  group: RecipeRunArtifactGroup,
  taskFile?: string | null,
): string | null {
  if (!group.artifactRoot) return null;
  if (group.groupKind !== 'current-artifacts') return null;
  if (!taskFile) return null;
  const localArtifactsRoot = `${taskFile.slice(0, taskFile.lastIndexOf('/'))}/artifacts`;
  if (
    group.artifactRoot === localArtifactsRoot ||
    group.artifactRoot.startsWith(`${localArtifactsRoot}/`)
  ) {
    return 'Source: local cache';
  }
  return 'Source: worker bundle';
}

export function includedRecipes(recipeHost: RecipeHostLike | null) {
  return recipeHost?.artifactManifest?.filter(isResolvedRecipeArtifact) ?? [];
}

function isResolvedRecipeArtifact(artifact: ArtifactRef): boolean {
  return (
    artifact.purpose === 'recipe' &&
    /(?:^|\/)resolved-recipes\/[a-f0-9]{64}\.recipe\.json$/u.test(artifact.path)
  );
}

export function selectedIncludedRecipe(
  recipeHost: RecipeHostLike | null,
  selectedRecipeDependencyPath: string,
) {
  const dependencies = includedRecipes(recipeHost);
  if (dependencies.length === 0) return null;
  return dependencies.find((artifact) => artifact.path === selectedRecipeDependencyPath) ?? null;
}

export function includedRecipeLabel(
  recipeHost: RecipeHostLike | null,
  selectedRecipeDependencyPath: string,
): string {
  const selectedDependency = selectedIncludedRecipe(recipeHost, selectedRecipeDependencyPath);
  return selectedDependency
    ? selectedDependency.label || selectedDependency.path.split('/').at(-1) || 'Resolved recipe'
    : 'Main recipe';
}

export function recipeJsonFallbackWarning(input: {
  selectedRun: RecipeRunArtifactGroup | null;
  recipeHostRecipeJson?: string | null;
  packageRunRecipeJson?: string | null;
}): string | null {
  if (
    !input.selectedRun ||
    input.selectedRun.groupKind === 'current-artifacts' ||
    input.recipeHostRecipeJson ||
    !input.packageRunRecipeJson
  ) {
    return null;
  }
  return 'Selected recipe run does not include its own recipe.json. Showing the bundle recipe as fallback; verify the evidence still matches this definition.';
}

export function recipeArtifactUrl(input: {
  runId: string;
  artifactPath: string;
  artifactManifest?: ArtifactRef[] | null;
  selectedRun:
    | Pick<RecipeRunArtifactGroup, 'id' | 'groupKind' | 'artifactBundle'>
    | null
    | undefined;
}): string {
  const params = new URLSearchParams({
    runId: input.runId,
    path: input.artifactPath,
  });
  const recipeRunId = selectedRecipeRunRequestId(input.selectedRun);
  if (recipeRunId) params.set('recipeRunId', recipeRunId);
  const entry = input.artifactManifest?.find(
    (manifestEntry) => manifestEntry.path === input.artifactPath,
  );
  if (entry?.sha256) params.set('v', entry.sha256.slice(0, 12));
  else if (typeof entry?.sizeBytes === 'number') params.set('v', `s${entry.sizeBytes}`);
  if (typeof entry?.sizeBytes === 'number') params.set('vsize', String(entry.sizeBytes));
  return gatewayResourceUrl(
    withArtifactBundleDigest(
      `/api/run-artifact?${params.toString()}`,
      entry?.bundleDigest ?? input.selectedRun?.artifactBundle?.bundleDigest,
    ),
  );
}

/** The package's folder also holds the attempts; their files are shown with each attempt instead. */
export function ownRecipeFiles(
  attempt: Pick<RecipeRunArtifactGroup, 'groupKind'> | null,
  files: ArtifactRef[],
): ArtifactRef[] {
  return attempt?.groupKind === 'current-artifacts'
    ? files.filter(({ path }) => !path.startsWith('artifacts/recipe-runs/'))
    : files;
}

/** The run lists a file it no longer has: it was never saved, or cleaned up since. */
export function recipeFileKept({ availability }: Pick<ArtifactRef, 'availability'>): boolean {
  return !availability || availability === 'available';
}

/**
 * The file to preview: the one the address names, else the first on show. A named file the
 * evidence manifest leaves out still opens; one the attempt does not have is reported missing.
 */
export function shownRecipeArtifact(input: {
  requested: string;
  evidence: readonly ArtifactRef[];
  manifest: readonly ArtifactRef[] | null | undefined;
}): { artifact: ArtifactRef | null; missing: boolean } {
  if (!input.requested)
    return { artifact: input.evidence.find(recipeFileKept) ?? null, missing: false };
  const named = (artifact: ArtifactRef) => artifact.path === input.requested;
  const artifact = input.evidence.find(named) ?? input.manifest?.find(named) ?? null;
  return { artifact, missing: !artifact };
}

function opensInViewer(artifact: ArtifactRef): boolean {
  return (
    recipeFileKept(artifact) &&
    (isVisualRecipeArtifact(artifact) || /\.(md|markdown)$/i.test(artifact.path))
  );
}

/** What the full-screen viewer steps through. The previewed file is in it even if left out. */
export function recipeViewerFiles(input: {
  evidence: readonly ArtifactRef[];
  selected: ArtifactRef | null;
  artifactUrl: (artifact: ArtifactRef) => string;
}): { items: LightboxItem[]; pairs: LightboxPair[]; index: number } {
  const files = [...input.evidence];
  const { selected } = input;
  if (selected && !files.some((file) => file.path === selected.path)) files.unshift(selected);
  const items = artifactLightboxItems(files, input.artifactUrl, opensInViewer);
  return {
    items,
    pairs: artifactLightboxPairs(
      input.evidence.filter(recipeFileKept),
      input.artifactUrl,
      isVisualRecipeArtifact,
      isVideoRecipeArtifact,
    ),
    index: items.findIndex((item) => item.path === selected?.path),
  };
}
