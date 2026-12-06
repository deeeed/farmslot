import {
  type FamilyChangeLedgerEntry,
  type FamilyObservabilityArtifact,
  type FamilyObservabilityRunSummary,
  type FamilyObservabilitySnapshot,
  type RecipeRunArtifactGroup,
  type RetrospectivePayload,
  type RunDecision,
} from '@farmslot/protocol';
import { formatBytes as formatBytesShared } from '@farmslot/protocol/format';

import {
  type ArtifactManifestEntry,
  artifactsForRecipeRun,
  artifactUrl,
  artifactUrlForEntry,
  CURRENT_ARTIFACTS_RECIPE_RUN_PARAM,
  groupVisualArtifactPairs,
  type VisualArtifactPair,
} from '../../../lib/artifact-url';
import { type DecisionPresentation, presentDecision } from '../../../lib/decision-presentation';
import { diffArtifactCandidate } from '../../../lib/diff';
import { familyArtifactKind } from '../../../lib/family-evidence';
import {
  selectSlotCompareTarget,
  selectSlotRecipeArtifactsForPreviewScope,
} from '../../../lib/slot-workspace';
import { colors } from '../../../lib/theme';
import { artifactFilterParamForArtifactPath } from '../../../lib/workspace-navigation';
import { type FamilyRecipeEvidenceSummary } from '../family-workspace-model';
import { familyWorkspaceStyles as styles } from '../styles/family-workspace.styles';

export function familyArtifactUrl(
  gatewayUrl: string,
  artifact: FamilyObservabilityArtifact,
): string {
  return artifactUrl(gatewayUrl, artifact.runId, artifact.path);
}

export function recipeRunIdForVisualPair(
  recipeRuns: RecipeRunArtifactGroup[],
  pair: VisualArtifactPair | null,
): string {
  if (!pair) return recipeRuns[0]?.id ?? CURRENT_ARTIFACTS_RECIPE_RUN_PARAM;
  const directRecipeRunId = pair.after.recipeRunId ?? pair.before.recipeRunId;
  if (directRecipeRunId) return directRecipeRunId;
  const sourceGroup = recipeRuns.find((group) => {
    const artifacts = artifactsForRecipeRun(group);
    return artifacts.some(
      (artifact) => artifact.path === pair.before.path || artifact.path === pair.after.path,
    );
  });
  return sourceGroup?.id ?? recipeRuns[0]?.id ?? CURRENT_ARTIFACTS_RECIPE_RUN_PARAM;
}

export function summarizeFamilyRecipeEvidence(
  recipeRuns: RecipeRunArtifactGroup[],
  gatewayUrl: string,
  runId: string,
): FamilyRecipeEvidenceSummary {
  const compareTarget = selectSlotCompareTarget({
    runArtifacts: [],
    recipeRuns,
    selectedRecipeRunId: null,
  });
  const recipeVisualPairSummary = groupVisualArtifactPairs(
    selectSlotRecipeArtifactsForPreviewScope(recipeRuns, null),
    (artifact) => artifactUrlForEntry(gatewayUrl, runId, artifact),
  );
  const primaryPair = recipeVisualPairSummary.pairs[0] ?? null;
  return {
    artifactCount: recipeRuns.reduce(
      (count, group) => count + artifactsForRecipeRun(group).length,
      0,
    ),
    pairCount: compareTarget?.pairCount ?? recipeVisualPairSummary.pairs.length,
    recipeRunId:
      compareTarget?.recipeRunId ??
      (primaryPair ? recipeRunIdForVisualPair(recipeRuns, primaryPair) : null),
    artifactPath: compareTarget?.artifactPath ?? primaryPair?.after.path ?? null,
    primaryPair,
  };
}

export function familyFocusedArtifactKindLabel(artifactPath: string): string {
  if (shouldOpenFamilyFocusedArtifactAsDiff(artifactPath)) return 'diff';
  const filter = artifactFilterParamForArtifactPath(artifactPath);
  if (filter === 'recipes') return 'recipe file';
  if (filter === 'visual') return 'visual evidence';
  return 'evidence file';
}

export function shouldOpenFamilyFocusedArtifactAsDiff(artifactPath: string): boolean {
  return Boolean(diffArtifactCandidate([{ path: artifactPath }]));
}

export function primaryLedgerDiffPath(entry: FamilyChangeLedgerEntry): string | undefined {
  return (
    entry.contributionDiff.artifactPath ??
    entry.inputDiff?.artifactPath ??
    entry.legacyDiffFallback?.artifactPath
  );
}

export function decisionPresentationForFamilyRun(
  run: FamilyObservabilityRunSummary,
  decision: RunDecision,
): DecisionPresentation {
  return presentDecision({
    ...decision,
    slotId: run.slotId,
    context: {
      ...(decision.context ?? {}),
      runId: run.runId,
      familyId: run.familyId,
      ticketOrPr: run.ticketOrPr,
      ...(run.slotId ? { slotId: run.slotId } : {}),
      artifactManifest: run.artifacts,
    },
    runMeta: {
      runId: run.runId,
      familyId: run.familyId,
      flowType: run.flowType,
      ticketOrPr: run.ticketOrPr,
      branch: run.branch ?? undefined,
      runner: run.metrics?.runner ?? undefined,
      model: run.metrics?.model ?? undefined,
      summary: run.summary ?? undefined,
    },
  });
}

export function familyArtifactFromManifest(
  run: FamilyObservabilityRunSummary,
  artifact: ArtifactManifestEntry,
): FamilyObservabilityArtifact {
  return {
    runId: run.runId,
    familyId: run.familyId,
    path: artifact.path,
    purpose: artifact.purpose ?? 'artifact',
    sizeBytes: artifact.sizeBytes,
    source: 'artifact-manifest',
  };
}

export function hasRecipeArtifacts(run: {
  artifacts: Array<{ path: string; purpose?: string | null }>;
}): boolean {
  return hasRecipeArtifactEntries(run.artifacts);
}

export function hasRecipeArtifactEntries(
  artifacts: Array<{ path: string; purpose?: string | null }>,
): boolean {
  return artifacts.some((artifact) => {
    const path = artifact.path.toLowerCase();
    const purpose = artifact.purpose?.toLowerCase() ?? '';
    return path.includes('recipe') || purpose.includes('recipe');
  });
}

export function recipeQualityColor(value: string): string {
  if (value === 'pass' || value === 'good' || value === 'PASS') return colors.statusOk;
  if (value === 'fail' || value === 'bad' || value === 'FAIL') return colors.statusFail;
  if (value === 'warn' || value === 'ok' || value === 'WARN') return colors.statusWarn;
  return colors.textMuted;
}

export function artifactKindStyle(kind: ReturnType<typeof familyArtifactKind>) {
  if (kind === 'before') return styles.artifactKindBefore;
  if (kind === 'after') return styles.artifactKindAfter;
  return styles.artifactKindSetup;
}

export function workflowStateColor(state: FamilyObservabilitySnapshot['workflowState']): string {
  if (state === 'complete') return colors.statusOk;
  if (state === 'failed') return colors.statusFail;
  return colors.statusWarn;
}

export function formatDateTime(value: string): string {
  return new Date(value).toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatBytes(bytes: number): string {
  return formatBytesShared(bytes, {
    maxUnit: 'GB',
    invalidFallback: '0 B',
    compactPrecision: true,
  });
}

export function extractRetrospectivePayload(
  decision: RunDecision | null | undefined,
): RetrospectivePayload | null {
  if (decision?.payload?.kind === 'retrospective') {
    return decision.payload;
  }
  return null;
}

export function decisionGateStateLabel(
  decision: RunDecision | null | undefined,
  resolvedLabel: string,
): string {
  if (!decision) return '-';
  return decision.resolvedAt ? resolvedLabel : 'pending';
}

export function formatRecipeMetricValue(
  recipeArtifactCount: number | null,
  recipeAvailable: boolean | undefined,
  loadingText: string,
): string {
  if (recipeArtifactCount === null) return loadingText;
  return recipeAvailable ? String(recipeArtifactCount) : '-';
}

export function formatRecipeCountFallbackValue(
  recipeArtifactCount: number | null,
  recipeAvailable: boolean | undefined,
): string {
  if (recipeArtifactCount !== null) return String(recipeArtifactCount);
  return recipeAvailable ? 'yes' : '-';
}

export function formatRunDiffValue(
  run: FamilyObservabilityRunSummary,
  mode: 'full' | 'additions' | 'files',
): string {
  if (run.diffStat.available) {
    if (mode === 'full') return `+${run.diffStat.additions} -${run.diffStat.deletions}`;
    if (mode === 'additions') return `+${run.diffStat.additions}`;
    return 'files';
  }
  return run.slotId ? 'workspace' : '-';
}

export function resolveRetroEvidenceState(
  run: FamilyObservabilityRunSummary,
  decision: RunDecision,
  gatewayUrl: string,
  recipePairCount: number,
) {
  const payload = extractRetrospectivePayload(decision);
  const presentation = decisionPresentationForFamilyRun(run, decision);
  const artifacts = presentation.artifactManifest;
  const primaryArtifactPath = artifacts[0]?.path ?? null;
  const visualPairs = groupVisualArtifactPairs(artifacts, (artifact) =>
    artifactUrl(gatewayUrl, run.runId, artifact.path),
  ).pairs;
  const primaryVisualPair = visualPairs[0] ?? null;
  const comparePairCount = visualPairs.length > 0 ? visualPairs.length : recipePairCount;
  return {
    payload,
    presentation,
    artifacts,
    primaryArtifactPath,
    visualPairCount: visualPairs.length,
    primaryVisualPair,
    comparePairCount,
  };
}
