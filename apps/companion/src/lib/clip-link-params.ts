/** The parameters of a link from outside the app, each checked before a screen gets it. */
import {
  isRecipeRunViewId,
  opensSlotRecipe,
  RECIPE_EVIDENCE_PARAMS,
} from '@farmslot/protocol/surfaces/view-links';

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const SAFE_DIGEST = /^(?:sha256:)?[a-f0-9]{16,128}$/i;
export const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export function safeId(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  return SAFE_ID.test(trimmed) ? trimmed : undefined;
}

export function safeRecipeRun(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  return isRecipeRunViewId(trimmed) ? trimmed : undefined;
}

export function safeDigest(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  return SAFE_DIGEST.test(trimmed) ? trimmed : undefined;
}

export function safeRelativeArtifactPath(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > 512 ||
    trimmed.startsWith('/') ||
    trimmed.includes('\\') ||
    CONTROL_CHARS.test(trimmed) ||
    /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ||
    trimmed.split('/').includes('..')
  ) {
    return undefined;
  }
  return trimmed;
}

export function firstNonEmptyParam(
  params: URLSearchParams,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = params.get(key)?.trim();
    if (value) return value;
  }
  return undefined;
}

/** What else a recipe link selects. Companion does not show it, but a link shared from there keeps it. */
function copyRecipeSelectors(params: URLSearchParams, result: Record<string, string>): void {
  for (const key of RECIPE_EVIDENCE_PARAMS) {
    // The screens take these two under their own names, checked.
    if (key === 'recipeRun' || key === 'recipeArtifact') continue;
    const value = params.get(key);
    if (value && value.length <= 512 && !CONTROL_CHARS.test(value)) result[key] = value;
  }
}

export function safeRunParams(
  runId: string,
  params: URLSearchParams,
): Record<string, string> | undefined {
  const result: Record<string, string> = { runId };
  const rawRecipeRun = firstNonEmptyParam(params, ['recipeRun']);
  if (rawRecipeRun) {
    const recipeRun = safeRecipeRun(rawRecipeRun);
    if (!recipeRun) return undefined;
    result.recipeRun = recipeRun;
  }
  const rawArtifact = firstNonEmptyParam(params, ['artifact', 'recipeArtifact']);
  if (rawArtifact) {
    const artifact = safeRelativeArtifactPath(rawArtifact);
    if (!artifact) return undefined;
    result.artifact = artifact;
  }
  copyRecipeSelectors(params, result);
  // Translate Command Center historical snapshot pins (`snapshotDecision` / `snapshotBundle`)
  // into Companion's explicit pin params; reject malformed pins rather than showing live evidence.
  const rawEvidenceDecision = firstNonEmptyParam(params, [
    'evidenceDecision',
    'snapshotDecision',
    'reviewDecision',
  ]);
  if (rawEvidenceDecision) {
    const evidenceDecision = safeId(rawEvidenceDecision);
    if (!evidenceDecision) return undefined;
    result.evidenceDecision = evidenceDecision;
  }
  const rawBundleDigest = firstNonEmptyParam(params, ['bundleDigest', 'snapshotBundle']);
  if (rawBundleDigest) {
    const bundleDigest = safeDigest(rawBundleDigest);
    if (!bundleDigest) return undefined;
    result.bundleDigest = bundleDigest;
  }
  const rawDecisionId = firstNonEmptyParam(params, ['decisionId', 'gate']);
  if (rawDecisionId) {
    const decisionId = safeId(rawDecisionId);
    if (!decisionId) return undefined;
    result.decisionId = decisionId;
  }
  return result;
}

export function safeSlotParams(
  slotId: string,
  params: URLSearchParams,
): Record<string, string> | undefined {
  const result: Record<string, string> = { slotId };
  const rawRunId = firstNonEmptyParam(params, ['runId']);
  if (rawRunId) {
    const runId = safeId(rawRunId);
    if (!runId) return undefined;
    result.runId = runId;
  }
  const rawRecipeRun = firstNonEmptyParam(params, ['recipeRun']);
  if (rawRecipeRun) {
    const recipeRun = safeRecipeRun(rawRecipeRun);
    if (!recipeRun) return undefined;
    result.recipeRun = recipeRun;
  }
  // Command Center's slot recipe viewer writes `recipeArtifact`; Companion reads `artifact`.
  const rawArtifact = firstNonEmptyParam(params, ['artifact', 'recipeArtifact']);
  if (rawArtifact) {
    const artifact = safeRelativeArtifactPath(rawArtifact);
    if (!artifact) return undefined;
    result.artifact = artifact;
  }
  // A slot shows its run's current evidence. A link to a saved snapshot of it never opens that.
  const pinned = ['snapshotDecision', 'snapshotBundle', 'evidenceDecision', 'bundleDigest'];
  const evidence = rawRecipeRun || rawArtifact || opensSlotRecipe(params);
  if (evidence && firstNonEmptyParam(params, pinned)) return undefined;
  copyRecipeSelectors(params, result);
  return result;
}
