import type { RecipeScreenshotHud } from '../recipes/screenshot-hud.js';

import {
  addFinding,
  type createContext,
  isNonEmptyString,
  isRecord,
  isRelativeArtifactPath,
} from './common.js';

/** The recorded HUD of a manifest entry; undefined when it has none or it is malformed. */
export function readScreenshotHud(entry: unknown): RecipeScreenshotHud | undefined {
  const hud = isRecord(entry) ? entry.hud : undefined;
  return screenshotHudProblem(hud) ? undefined : (hud as RecipeScreenshotHud);
}

function screenshotHudProblem(hud: unknown): string | undefined {
  if (!isRecord(hud)) return 'hud must be an object when present.';
  const count = (value: unknown, minimum: number) =>
    Number.isSafeInteger(value) && Number(value) >= minimum;
  if (!count(hud.traceIndex, 0)) return 'hud.traceIndex must be a non-negative integer.';
  if (!count(hud.stepIndex, 1) || !count(hud.stepTotal, Number(hud.stepIndex)))
    return 'hud.stepIndex must be a positive integer no greater than hud.stepTotal.';
  if (!isNonEmptyString(hud.nodeId)) return 'hud.nodeId must be a non-empty string.';
  if (hud.intent !== undefined && typeof hud.intent !== 'string')
    return 'hud.intent must be a string when present.';
  if (typeof hud.ok !== 'boolean') return 'hud.ok must be a boolean.';
  if (typeof hud.durationMs !== 'number' || !Number.isFinite(hud.durationMs) || hud.durationMs < 0)
    return 'hud.durationMs must be a non-negative number.';
  if (
    hud.criteria !== undefined &&
    !(Array.isArray(hud.criteria) && hud.criteria.every(isNonEmptyString))
  )
    return 'hud.criteria must be an array of non-empty strings when present.';
  if (
    hud.previewPath !== undefined &&
    !(isNonEmptyString(hud.previewPath) && isRelativeArtifactPath(hud.previewPath))
  )
    return 'hud.previewPath must be a path inside the artifact package when present.';
  return undefined;
}

function validateScreenshotHud(
  ctx: ReturnType<typeof createContext>,
  artifact: Record<string, unknown>,
  path: string,
): void {
  if (artifact.hud === undefined) return;
  const problem =
    artifact.type === 'screenshot'
      ? screenshotHudProblem(artifact.hud)
      : 'hud belongs to a screenshot artifact.';
  if (problem)
    addFinding(ctx, 'error', 'artifact_manifest.invalid_screenshot_hud', `${path}.hud`, problem);
}

/** The manifest fields only a screenshot or a video may carry. */
export function validateArtifactMediaFields(
  ctx: ReturnType<typeof createContext>,
  artifact: Record<string, unknown>,
  path: string,
): void {
  validateScreenshotHud(ctx, artifact, path);
  if (artifact.interruption !== undefined) {
    if (artifact.type !== 'video' || !isRecord(artifact.interruption)) {
      addFinding(
        ctx,
        'error',
        'artifact_manifest.invalid_interruption',
        `${path}.interruption`,
        'interruption must be an object on a video artifact when present.',
      );
    } else {
      const interruption = artifact.interruption;
      if (
        typeof interruption.frames !== 'number' ||
        !Number.isSafeInteger(interruption.frames) ||
        interruption.frames < 0
      ) {
        addFinding(
          ctx,
          'error',
          'artifact_manifest.invalid_interruption_field',
          `${path}.interruption.frames`,
          'interruption.frames must be a non-negative safe integer; 0 means the count is unavailable.',
        );
      }
      if (
        typeof interruption.mediaTimeMs !== 'number' ||
        !Number.isFinite(interruption.mediaTimeMs) ||
        interruption.mediaTimeMs < 0
      ) {
        addFinding(
          ctx,
          'error',
          'artifact_manifest.invalid_interruption_field',
          `${path}.interruption.mediaTimeMs`,
          'interruption.mediaTimeMs must be a finite non-negative number.',
        );
      }
      if (!isNonEmptyString(interruption.cause)) {
        addFinding(
          ctx,
          'error',
          'artifact_manifest.invalid_interruption_field',
          `${path}.interruption.cause`,
          'interruption.cause must be a non-empty string.',
        );
      }
    }
  }
}
