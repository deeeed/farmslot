import type { ProjectConfig } from '../contracts/index.js';

export const DEFAULT_RECIPE_PLAYBACK_SLOW_MS = 2000;

export type RecipeRunnerProjectCapabilities = Pick<
  ProjectConfig,
  'recipeRunSupportsPlaybackSlow' | 'recipeRunSupportsVideoRecording'
>;

export interface RecipeRunnerUiOptions {
  playbackSlowMs: number;
  showPlayback: boolean;
  showRecordVideo: boolean;
  recordVideo: boolean;
}

export function recipeRunnerUiOptions(
  project?: RecipeRunnerProjectCapabilities | null,
): RecipeRunnerUiOptions {
  const supportsPlayback = project?.recipeRunSupportsPlaybackSlow === true;
  const supportsVideo = project?.recipeRunSupportsVideoRecording === true;
  return {
    playbackSlowMs: supportsPlayback ? DEFAULT_RECIPE_PLAYBACK_SLOW_MS : 0,
    showPlayback: supportsPlayback,
    showRecordVideo: supportsVideo,
    recordVideo: supportsVideo,
  };
}

export function recipeRunnerUiOptionsForProject(
  projectName: string,
  configs: readonly (RecipeRunnerProjectCapabilities & { name: string })[],
): RecipeRunnerUiOptions {
  if (!projectName) return recipeRunnerUiOptions(null);
  return recipeRunnerUiOptions(configs.find((entry) => entry.name === projectName));
}
