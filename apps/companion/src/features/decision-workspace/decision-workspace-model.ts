import type { EvidenceReviewModel } from '@farmslot/adapter-sdk/evidence';
import {
  extractRunArtifactManifest,
  type PendingDecision,
  type RecipeRunArtifactGroup,
  type Run,
  type RunDecision,
  type TaskProgressStructured,
} from '@farmslot/protocol';

import {
  type ArtifactManifestEntry,
  artifactsForRecipeRun,
  CURRENT_ARTIFACTS_RECIPE_RUN_PARAM,
  DECISION_EVIDENCE_RECIPE_RUN_PARAM,
  groupVisualArtifactPairs,
  type VisualArtifactPair,
} from '../../lib/artifact-url';
import { type DecisionPresentation } from '../../lib/decision-presentation';
import { recordedEvidenceArtifactUrl } from '../../lib/evidence-media-items';
import { hasRunWorkspaceDiff } from '../../lib/slot-workspace';
import {
  effectiveTaskProgressForRun,
  fallbackTaskProgressSummary,
  isWorkerProgressActive,
} from '../../lib/task-progress';
import {
  selectReadyWorkspaceDecision,
  selectRetrospectiveWorkspaceDecision,
  selectReviewGateWorkspaceDecision,
} from '../../lib/workspace-decisions';
import {
  artifactFilterParamForWorkspaceNav,
  type decisionWorkspaceRouteParams,
  targetWorkspaceRouteContextParams,
  workspaceSignalTargetForDecisionLabel,
} from '../../lib/workspace-navigation';

export type DecisionDetail = PendingDecision & {
  resolvedAction?: string;
  resolvedAt?: string;
};

export type DecisionSectionKey =
  | 'signals'
  | 'evidence'
  | 'reports'
  | 'progress'
  | 'terminal'
  | 'actions';

export type DecisionRouteContext = ReturnType<typeof decisionWorkspaceRouteParams>;

export type FallbackTaskProgressSummary = ReturnType<typeof fallbackTaskProgressSummary>;

const GATE_WORKSPACE_REDIRECT_KINDS = new Set<DecisionPresentation['kind']>([
  'ready',
  'review',
  'no-change',
  'retrospective',
]);

export function routeParamString(value: string | string[] | undefined): string {
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}

export function shortId(value: string | null | undefined): string {
  if (!value) return '-';
  return value.length <= 10 ? value : `${value.slice(0, 8)}…`;
}

export function decisionScreenTitle(kind: DecisionPresentation['kind']): string {
  if (kind === 'retrospective') return 'Retrospective';
  if (kind === 'ready') return 'Ready Gate';
  return 'Review Gate';
}

export function shouldRedirectToGateWorkspace(
  embedded: boolean,
  sourceRunId: string | null,
  kind: DecisionPresentation['kind'] | undefined,
): boolean {
  return (
    !embedded && Boolean(sourceRunId) && Boolean(kind && GATE_WORKSPACE_REDIRECT_KINDS.has(kind))
  );
}

export function decisionDetailFromRun(run: Run, decision: RunDecision): DecisionDetail {
  return {
    ...decision,
    slotId: run.slotId,
    context: {
      ...decision.context,
      runId: run.id,
      familyId: run.familyId,
      ticketOrPr: run.ticketOrPr,
      slotId: run.slotId,
      artifactManifest: extractRunArtifactManifest(run),
    },
    runMeta: {
      runId: run.id,
      familyId: run.familyId,
      flowType: run.flowType,
      ticketOrPr: run.ticketOrPr,
      ...(run.prNumber ? { prNumber: run.prNumber } : {}),
      ...(run.branch ? { branch: run.branch } : {}),
      ...(run.metrics?.runner ? { runner: run.metrics.runner } : {}),
      ...(run.metrics?.model ? { model: run.metrics.model } : {}),
      ...(run.summary ? { summary: run.summary } : {}),
    },
  };
}

export function groupArtifacts(
  manifest: ArtifactManifestEntry[],
  gatewayUrl: string,
  runId: string | null,
  model?: EvidenceReviewModel | null,
): VisualArtifactPair[] {
  if (!runId) return [];
  return groupVisualArtifactPairs(
    manifest,
    (artifact) => recordedEvidenceArtifactUrl(gatewayUrl, runId, model, artifact),
    model,
  ).pairs;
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

export function signalTarget(
  label: string,
  runId: string | null,
  diffPath?: string,
  compareArtifactPath?: string,
  compareRecipeRunId = DECISION_EVIDENCE_RECIPE_RUN_PARAM,
  decisionRouteContext: DecisionRouteContext = {},
) {
  if (!runId) return null;
  const target = workspaceSignalTargetForDecisionLabel(label);
  if (target === 'diff') {
    return {
      pathname: '/workspace/run/[runId]/diff' as const,
      params: {
        runId,
        ...targetWorkspaceRouteContextParams('diff', decisionRouteContext.decisionKind),
        path: diffPath ?? '',
        recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
      },
    };
  }
  if (target === 'artifacts' || target === 'compare') {
    return {
      pathname: '/workspace/run/[runId]/files' as const,
      params: {
        runId,
        ...decisionRouteContext,
        recipeRun: target === 'compare' ? compareRecipeRunId : DECISION_EVIDENCE_RECIPE_RUN_PARAM,
        filter:
          target === 'compare'
            ? artifactFilterParamForWorkspaceNav('compare')
            : artifactFilterParamForWorkspaceNav('review'),
        ...(target === 'compare' && compareArtifactPath ? { artifact: compareArtifactPath } : {}),
      },
    };
  }
  return null;
}

export function deriveDecisionDiffValue({
  diffStat,
  diffPath,
  diffAvailable,
  fallbackSlotId,
}: {
  diffStat?: { additions: number; deletions: number } | null;
  diffPath?: string | null;
  diffAvailable: boolean;
  fallbackSlotId?: string | null;
}): string {
  if (diffStat) return `+${diffStat.additions} -${diffStat.deletions}`;
  if (diffPath) return 'artifact';
  if (diffAvailable) return 'workspace';
  if (fallbackSlotId) return 'slot';
  return 'none';
}

export function deriveOutputReviewContext(decision: DecisionDetail | null, sourceRun: Run | null) {
  const outputReviewDecision =
    decision?.payload?.kind === 'result-decision'
      ? sourceRun?.decisions.find(
          (item) =>
            decision.payload?.kind === 'result-decision' &&
            item.id === decision.payload.outputReviewDecisionId,
        )
      : decision;
  const outputReviewPayload =
    outputReviewDecision?.payload?.kind === 'output-review'
      ? outputReviewDecision.payload
      : undefined;
  return { outputReviewDecision, outputReviewPayload };
}

export interface DeriveDecisionWorkspaceSummaryInput {
  decision: DecisionDetail;
  presentation: DecisionPresentation;
  sourceRun: Run | null;
  taskProgress: TaskProgressStructured | null;
  recipeArtifactCount: number | null;
  routeRecipeRun: string | string[] | undefined;
  requestedArtifactPath: string;
  diffArtifactPath?: string;
}

export interface DecisionWorkspaceSummary {
  readyDecisionId: string | null;
  reviewDecisionId: string | null;
  retroDecisionId: string | null;
  activeTaskProgress: TaskProgressStructured | null;
  fallbackTaskProgress: FallbackTaskProgressSummary | null;
  recipeAvailable: boolean | undefined;
  workspaceRecipeRunId: string | null;
  diffAvailable: boolean;
  decisionDiffValue: string;
  focusedArtifactPath: string | null;
}

export function deriveDecisionWorkspaceSummary({
  decision,
  presentation,
  sourceRun,
  taskProgress,
  recipeArtifactCount,
  routeRecipeRun,
  requestedArtifactPath,
  diffArtifactPath,
}: DeriveDecisionWorkspaceSummaryInput): DecisionWorkspaceSummary {
  const readyDecision = selectReadyWorkspaceDecision(sourceRun) ?? null;
  const reviewGateDecision = selectReviewGateWorkspaceDecision(sourceRun) ?? null;
  const retroDecision = selectRetrospectiveWorkspaceDecision(sourceRun) ?? null;
  const workerProgressActive = isWorkerProgressActive(sourceRun);
  const activeTaskProgress = workerProgressActive
    ? (effectiveTaskProgressForRun(sourceRun, taskProgress) ?? null)
    : null;
  const fallbackTaskProgress =
    !activeTaskProgress && workerProgressActive ? fallbackTaskProgressSummary(sourceRun) : null;
  const currentDecisionIsReady = presentation.kind === 'ready';
  const currentDecisionIsReview =
    presentation.kind === 'review' || presentation.kind === 'no-change';
  const currentDecisionIsRetro = presentation.kind === 'retrospective';
  const readyDecisionId = readyDecision?.id ?? (currentDecisionIsReady ? decision.id : null);
  const reviewDecisionId = reviewGateDecision?.id ?? (currentDecisionIsReview ? decision.id : null);
  const retroDecisionId = retroDecision?.id ?? (currentDecisionIsRetro ? decision.id : null);
  const recipeAvailable = recipeArtifactCount === null ? undefined : recipeArtifactCount > 0;
  const routeRecipeRunId = routeParamString(routeRecipeRun).trim();
  const workspaceRecipeRunId = presentation.runId
    ? routeRecipeRunId || DECISION_EVIDENCE_RECIPE_RUN_PARAM
    : null;
  const diffAvailable = Boolean(
    diffArtifactPath || presentation.diffStat || (sourceRun && hasRunWorkspaceDiff(sourceRun)),
  );
  const decisionDiffValue = deriveDecisionDiffValue({
    diffStat: presentation.diffStat,
    diffPath: diffArtifactPath,
    diffAvailable,
    fallbackSlotId: presentation.terminalSlotId,
  });
  const focusedArtifactPath = requestedArtifactPath || diffArtifactPath || null;

  return {
    readyDecisionId,
    reviewDecisionId,
    retroDecisionId,
    activeTaskProgress,
    fallbackTaskProgress,
    recipeAvailable,
    workspaceRecipeRunId,
    diffAvailable,
    decisionDiffValue,
    focusedArtifactPath,
  };
}
