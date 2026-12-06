import type { EvidenceReviewModel } from '@farmslot/adapter-sdk/evidence';
import {
  extractRunArtifactManifest,
  type RecipeRunArtifactGroup,
  type Run,
  type TaskProgressStructured,
} from '@farmslot/protocol';

import {
  type ArtifactHttpHeaders,
  type ArtifactManifestEntry,
  artifactsForRecipeRun,
  artifactUrlForEntry,
  CURRENT_ARTIFACTS_RECIPE_RUN_PARAM,
  groupVisualArtifactPairs,
  type VisualArtifactPair,
} from '../../../lib/artifact-url';
import type { SlotFamilyContextSummary } from '../../../lib/slot-family-context';
import {
  hasRunWorkspaceDiff,
  orderSlotWorkspaceGatesForFocus,
  runWorkspaceDiffValue,
  selectSlotCompareTarget,
  selectSlotRecipeArtifactsForPreviewScope,
  selectSlotRecipePreviewArtifacts,
  selectSlotRunEvidencePreviewArtifacts,
  type SlotCompareTarget,
  type SlotWorkspaceRunFocus,
  summarizeSlotRecipeEvidence,
  summarizeSlotWorkspaceGates,
  summarizeSlotWorkspaceRetro,
} from '../../../lib/slot-workspace';
import type { fallbackTaskProgressSummary } from '../../../lib/task-progress';
import {
  artifactFilterParamForWorkspaceNav,
  type workspaceRouteContextParams,
} from '../../../lib/workspace-navigation';
import { slotGateFocusForWorkspace } from '../slot-workspace-model';

export interface ActiveRunWorkspaceCardProps {
  run: Run;
  recipeRuns: RecipeRunArtifactGroup[];
  evidenceModel?: EvidenceReviewModel | null;
  recipeRunsLoaded: boolean;
  selectedRecipeRunId: string | null;
  familySummary: SlotFamilyContextSummary | null;
  focus: SlotWorkspaceRunFocus;
  gatewayUrl: string;
  artifactAuthHeaders: ArtifactHttpHeaders;
  activeTaskProgress?: TaskProgressStructured;
  fallbackTaskProgress?: ReturnType<typeof fallbackTaskProgressSummary> | null;
  taskProgressError?: string | null;
  routeWorkspace?: ReturnType<typeof workspaceRouteContextParams>['workspace'];
  onOpenTerminal: () => void;
  onOpenRun: () => void;
  onOpenArtifacts: () => void;
  onOpenGateArtifacts: (artifactPath?: string) => void;
  onOpenArtifact: (artifactPath: string) => void;
  onOpenRecipeArtifacts: (
    recipeRunId: string,
    artifactPath?: string,
    filter?: ReturnType<typeof artifactFilterParamForWorkspaceNav>,
  ) => void;
  onSelectRecipeRun: (recipeRunId: string | null) => void;
  onOpenRecipe: () => void;
  onOpenDiff: () => void;
  onOpenFamily: () => void;
  onOpenFamilyEvidence: (runId?: string) => void;
  onOpenFamilyCompare: (runId?: string) => void;
  onOpenFamilyLedger: (runId?: string) => void;
  onOpenFamilyRetros: () => void;
  onOpenPR: () => void;
  onOpenDecision: (decisionId: string, runId?: string, decisionKind?: string) => void;
  onOpenCurrentRun?: () => void;
}

export interface ActiveRunVisualState {
  runArtifacts: ArtifactManifestEntry[];
  artifactCount: number;
  runPreviewArtifacts: ArtifactManifestEntry[];
  visualPairSummary: ReturnType<typeof groupVisualArtifactPairs>;
  primaryVisualPair: VisualArtifactPair | null;
  recipeArtifactCount: number;
  recipeEvidence: ReturnType<typeof summarizeSlotRecipeEvidence>;
  recipeAvailable: boolean | undefined;
  recipeMetricCount: number | null;
  recipePreviewArtifacts: ArtifactManifestEntry[];
  recipeVisualPairSummary: ReturnType<typeof groupVisualArtifactPairs>;
  recipePrimaryVisualPair: VisualArtifactPair | null;
  priorityVisualPair: VisualArtifactPair | null;
  priorityVisualPairIsRecipe: boolean;
  priorityRecipeRunId: string | null;
  compareTarget: SlotCompareTarget | null;
}

function findPriorityRecipeRunId(
  recipeRuns: RecipeRunArtifactGroup[],
  recipePrimaryVisualPair: VisualArtifactPair | null,
  selectedRecipeRunId: string | null,
): string | null {
  if (!recipePrimaryVisualPair) return null;
  const matched = recipeRuns.find((group) =>
    artifactsForRecipeRun(group).some(
      (artifact) =>
        artifact.path === recipePrimaryVisualPair.before.path ||
        artifact.path === recipePrimaryVisualPair.after.path,
    ),
  );
  return (
    matched?.id ?? selectedRecipeRunId ?? recipeRuns[0]?.id ?? CURRENT_ARTIFACTS_RECIPE_RUN_PARAM
  );
}

export function deriveActiveRunVisualState({
  run,
  recipeRuns,
  evidenceModel,
  recipeRunsLoaded,
  selectedRecipeRunId,
  gatewayUrl,
}: {
  run: Run;
  recipeRuns: RecipeRunArtifactGroup[];
  evidenceModel?: EvidenceReviewModel | null;
  recipeRunsLoaded: boolean;
  selectedRecipeRunId: string | null;
  gatewayUrl: string;
}): ActiveRunVisualState {
  const runArtifacts = extractRunArtifactManifest(run);
  const artifactCount = runArtifacts.length;
  const runPreviewArtifacts = selectSlotRunEvidencePreviewArtifacts(runArtifacts);
  const visualPairSummary = groupVisualArtifactPairs(
    runArtifacts,
    (artifact) => artifactUrlForEntry(gatewayUrl, run.id, artifact),
    evidenceModel,
  );
  const primaryVisualPair = visualPairSummary.pairs[0] ?? null;
  const selectedRecipeRun = recipeRuns.find((group) => group.id === selectedRecipeRunId) ?? null;
  const recipeArtifactCount = selectedRecipeRun
    ? artifactsForRecipeRun(selectedRecipeRun).length
    : 0;
  const recipeEvidence = summarizeSlotRecipeEvidence(recipeRuns);
  const recipeAvailable = recipeRunsLoaded ? Boolean(recipeEvidence?.totalArtifacts) : undefined;
  const recipeMetricCount = recipeRunsLoaded
    ? (recipeEvidence?.totalArtifacts ?? recipeArtifactCount)
    : null;
  const recipePreviewArtifacts = selectSlotRecipePreviewArtifacts(recipeRuns, selectedRecipeRunId);
  const recipeVisualPairSummary = groupVisualArtifactPairs(
    selectSlotRecipeArtifactsForPreviewScope(recipeRuns, selectedRecipeRunId),
    (artifact) => artifactUrlForEntry(gatewayUrl, run.id, artifact),
    evidenceModel,
  );
  const recipePrimaryVisualPair = recipeVisualPairSummary.pairs[0] ?? null;
  const priorityVisualPair = primaryVisualPair ?? recipePrimaryVisualPair;
  const priorityVisualPairIsRecipe = !primaryVisualPair && Boolean(recipePrimaryVisualPair);
  const priorityRecipeRunId = findPriorityRecipeRunId(
    recipeRuns,
    recipePrimaryVisualPair,
    selectedRecipeRunId,
  );
  const compareTarget = selectSlotCompareTarget({
    runArtifacts,
    recipeRuns,
    selectedRecipeRunId,
    evidenceModel,
  });
  return {
    runArtifacts,
    artifactCount,
    runPreviewArtifacts,
    visualPairSummary,
    primaryVisualPair,
    recipeArtifactCount,
    recipeEvidence,
    recipeAvailable,
    recipeMetricCount,
    recipePreviewArtifacts,
    recipeVisualPairSummary,
    recipePrimaryVisualPair,
    priorityVisualPair,
    priorityVisualPairIsRecipe,
    priorityRecipeRunId,
    compareTarget,
  };
}

export function deriveActiveRunGateState({
  run,
  routeWorkspace,
  visual,
}: {
  run: Run;
  routeWorkspace?: ReturnType<typeof workspaceRouteContextParams>['workspace'];
  visual: ActiveRunVisualState;
}) {
  const pendingDecisions = (run.decisions ?? []).filter((decision) => !decision.resolvedAt);
  const workspaceGates = orderSlotWorkspaceGatesForFocus(
    summarizeSlotWorkspaceGates(run),
    slotGateFocusForWorkspace(routeWorkspace),
  );
  const readyGate = workspaceGates.find((gate) => gate.label === 'Ready workspace') ?? null;
  const reviewGate =
    workspaceGates.find(
      (gate) => gate.label === 'Review workspace' || gate.label === 'No-change review',
    ) ?? null;
  const focusedWorkspaceGate =
    routeWorkspace === 'ready' ? readyGate : routeWorkspace === 'review' ? reviewGate : null;
  const missingFocusedWorkspaceGate =
    (routeWorkspace === 'ready' && !readyGate) || (routeWorkspace === 'review' && !reviewGate);
  const listedWorkspaceGates = focusedWorkspaceGate
    ? workspaceGates.filter((gate) => gate.decision.id !== focusedWorkspaceGate.decision.id)
    : workspaceGates;
  const visualPairCount =
    visual.visualPairSummary.pairs.length > 0
      ? visual.visualPairSummary.pairs.length
      : (visual.compareTarget?.pairCount ?? 0);
  const diffValue = runWorkspaceDiffValue(run, workspaceGates[0] ?? null);
  const diffAvailable = hasRunWorkspaceDiff(run, workspaceGates[0] ?? null);
  const retroSummary = summarizeSlotWorkspaceRetro(run);
  return {
    pendingDecisions,
    workspaceGates,
    readyGate,
    reviewGate,
    focusedWorkspaceGate,
    missingFocusedWorkspaceGate,
    listedWorkspaceGates,
    visualPairCount,
    diffValue,
    diffAvailable,
    retroSummary,
  };
}

export type ActiveRunGateState = ReturnType<typeof deriveActiveRunGateState>;

export function buildActiveRunCompareHandlers({
  visual,
  onOpenArtifact,
  onOpenArtifacts,
  onOpenRecipeArtifacts,
}: {
  visual: ActiveRunVisualState;
  onOpenArtifact: (artifactPath: string) => void;
  onOpenArtifacts: () => void;
  onOpenRecipeArtifacts: (
    recipeRunId: string,
    artifactPath?: string,
    filter?: ReturnType<typeof artifactFilterParamForWorkspaceNav>,
  ) => void;
}) {
  const openPriorityVisualArtifact = (artifactPath: string) => {
    if (!visual.priorityVisualPairIsRecipe) {
      onOpenArtifact(artifactPath);
      return;
    }
    onOpenRecipeArtifacts(
      visual.priorityRecipeRunId ?? CURRENT_ARTIFACTS_RECIPE_RUN_PARAM,
      artifactPath,
      artifactFilterParamForWorkspaceNav('compare'),
    );
  };
  const openPriorityCompare = () => {
    if (visual.primaryVisualPair) {
      onOpenArtifact(visual.primaryVisualPair.after.path);
      return;
    }
    if (visual.recipePrimaryVisualPair) {
      onOpenRecipeArtifacts(
        visual.priorityRecipeRunId ?? CURRENT_ARTIFACTS_RECIPE_RUN_PARAM,
        visual.recipePrimaryVisualPair.after.path,
        artifactFilterParamForWorkspaceNav('compare'),
      );
    }
  };
  const openCompareTarget = () => {
    if (!visual.compareTarget) return;
    onOpenRecipeArtifacts(
      visual.compareTarget.recipeRunId ?? CURRENT_ARTIFACTS_RECIPE_RUN_PARAM,
      visual.compareTarget.artifactPath,
      artifactFilterParamForWorkspaceNav('compare'),
    );
  };
  const openBestAvailableCompare = () => {
    if (visual.primaryVisualPair || visual.recipePrimaryVisualPair) {
      openPriorityCompare();
      return;
    }
    openCompareTarget();
  };
  const openCompareFallbackArtifact = (artifactPath: string) => {
    if (visual.primaryVisualPair) {
      onOpenArtifact(artifactPath);
      return;
    }
    onOpenRecipeArtifacts(
      visual.priorityRecipeRunId ?? CURRENT_ARTIFACTS_RECIPE_RUN_PARAM,
      artifactPath,
      artifactFilterParamForWorkspaceNav('compare'),
    );
  };
  const openCockpitCompare = () => {
    if (visual.primaryVisualPair) onOpenArtifact(visual.primaryVisualPair.after.path);
    else if (visual.compareTarget?.recipeRunId) {
      onOpenRecipeArtifacts(
        visual.compareTarget.recipeRunId,
        visual.compareTarget.artifactPath,
        artifactFilterParamForWorkspaceNav('compare'),
      );
    }
  };
  const openDecisionSignalCompare = () => {
    if (visual.primaryVisualPair) onOpenArtifact(visual.primaryVisualPair.after.path);
    else if (visual.compareTarget?.recipeRunId) {
      onOpenRecipeArtifacts(
        visual.compareTarget.recipeRunId,
        visual.compareTarget.artifactPath,
        artifactFilterParamForWorkspaceNav('compare'),
      );
    } else onOpenArtifacts();
  };
  return {
    openPriorityVisualArtifact,
    openPriorityCompare,
    openCompareTarget,
    openBestAvailableCompare,
    openCompareFallbackArtifact,
    openCockpitCompare,
    openDecisionSignalCompare,
  };
}

export type ActiveRunCompareHandlers = ReturnType<typeof buildActiveRunCompareHandlers>;
