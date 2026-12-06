import type { ProjectConfig } from '@farmslot/protocol';
import {
  DEFAULT_RECIPE_PLAYBACK_SLOW_MS,
  type RecipeRunnerProjectCapabilities,
  recipeRunnerUiOptions as recipeRunnerUiOptionsShared,
  recipeRunnerUiOptionsForProject as recipeRunnerUiOptionsForProjectShared,
} from '@farmslot/protocol/recipe/runner-ui-options';

export { DEFAULT_RECIPE_PLAYBACK_SLOW_MS };

export interface RecipeRunnerUiOptions {
  playbackSlowMs: number;
  showPlayback: boolean;
  showArtifactAction: boolean;
  recordVideo: boolean;
}

function toCommandCenterOptions(
  shared: ReturnType<typeof recipeRunnerUiOptionsShared>,
): RecipeRunnerUiOptions {
  return {
    playbackSlowMs: shared.playbackSlowMs,
    showPlayback: shared.showPlayback,
    showArtifactAction: shared.showRecordVideo,
    recordVideo: shared.recordVideo,
  };
}

export function recipeRunnerUiOptions(
  project?: RecipeRunnerProjectCapabilities | null,
): RecipeRunnerUiOptions {
  return toCommandCenterOptions(recipeRunnerUiOptionsShared(project));
}

export function recipeRunnerUiOptionsForProject(
  projectName: string,
  configs: readonly ProjectConfig[],
): RecipeRunnerUiOptions {
  return toCommandCenterOptions(recipeRunnerUiOptionsForProjectShared(projectName, configs));
}

export async function loadRecipeRunnerUiOptionsForProject(
  projectName: string,
  requestConfigs: () => Promise<readonly ProjectConfig[]>,
): Promise<RecipeRunnerUiOptions> {
  if (!projectName) return recipeRunnerUiOptions(null);
  try {
    const configs = await requestConfigs();
    return recipeRunnerUiOptionsForProject(projectName, configs);
  } catch {
    return recipeRunnerUiOptions(null);
  }
}
