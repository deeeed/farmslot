import type { RecipeRunArtifactGroup } from '@farmslot/protocol';

export type RecipeRunIdLike = Pick<RecipeRunArtifactGroup, 'id'> &
  Partial<Pick<RecipeRunArtifactGroup, 'promoted'>>;

export function recipeRunIdExists(
  recipeRuns: readonly RecipeRunIdLike[],
  recipeRunId: string | null | undefined,
): recipeRunId is string {
  return Boolean(recipeRunId && recipeRuns.some((group) => group.id === recipeRunId));
}

/** With no usable pick, the attempt the latest-valid pointer names; groups are not in run order. */
function fallbackRecipeRun<RecipeRun extends RecipeRunIdLike>(
  recipeRuns: readonly RecipeRun[],
): RecipeRun | undefined {
  return recipeRuns.find((group) => group.promoted) ?? recipeRuns[0];
}

export function firstAvailableRecipeRunId(recipeRuns: readonly RecipeRunIdLike[]): string {
  return fallbackRecipeRun(recipeRuns)?.id ?? '';
}

export function desiredRecipeRunId(
  recipeRuns: readonly RecipeRunIdLike[],
  candidateIds: readonly (string | null | undefined)[],
): string {
  return (
    candidateIds.find((recipeRunId) => recipeRunIdExists(recipeRuns, recipeRunId)) ??
    firstAvailableRecipeRunId(recipeRuns)
  );
}

export function selectedRecipeRun<RecipeRun extends RecipeRunIdLike>(
  recipeRuns: readonly RecipeRun[],
  selectedRecipeRunId: string,
): RecipeRun | null {
  return (
    recipeRuns.find((group) => group.id === selectedRecipeRunId) ??
    fallbackRecipeRun(recipeRuns) ??
    null
  );
}

/**
 * The attempt a replay made. The run lists it by the id its own summary gives, or by its folder
 * `recipe-runs/<request>` when the summary gives none.
 */
export function replayedRecipeRunId(
  recipeRuns: readonly Pick<RecipeRunArtifactGroup, 'id' | 'recipeRunId' | 'artifactRoot'>[],
  requestId: string,
): string | undefined {
  if (!requestId) return undefined;
  return recipeRuns.find(
    ({ recipeRunId, artifactRoot }) =>
      recipeRunId === requestId || artifactRoot?.endsWith(`/recipe-runs/${requestId}`),
  )?.id;
}
