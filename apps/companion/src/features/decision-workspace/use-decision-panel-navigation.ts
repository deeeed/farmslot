import { type useRouter } from 'expo-router';
import { useCallback, useMemo } from 'react';

import { type Run } from '@farmslot/protocol';

import {
  type ArtifactManifestEntry,
  classifyArtifact,
  DECISION_EVIDENCE_RECIPE_RUN_PARAM,
  type VisualArtifactPair,
} from '../../lib/artifact-url';
import { type DecisionPresentation } from '../../lib/decision-presentation';
import { type targetWorkspaceRouteContextParams } from '../../lib/workspace-navigation';

import { type DecisionRouteContext } from './decision-workspace-model';
import {
  buildDecisionCompareFilesHref,
  buildDecisionEvidenceFilesHref,
  buildDecisionFamilyHref,
  buildDecisionFocusedFileHref,
  buildDecisionPRHref,
  buildDecisionRecipeFilesHref,
  buildDecisionRunEvidenceHref,
  buildDecisionSlotWorkspaceHref,
  buildDecisionTerminalHref,
} from './decision-workspace-routes';

type RouterInstance = ReturnType<typeof useRouter>;
type DiffRouteContext = ReturnType<typeof targetWorkspaceRouteContextParams>;

export interface UseDecisionPanelNavigationInput {
  router: RouterInstance;
  presentation: DecisionPresentation | null;
  sourceRun: Run | null;
  decisionRouteContext: DecisionRouteContext;
  diffRouteContext: DiffRouteContext;
  workspaceRecipeRunId: string | null;
  requestedArtifactPath: string;
  focusedArtifactPath: string | null;
  diffArtifact: ArtifactManifestEntry | undefined;
  diffAvailable: boolean;
  recipeAvailable: boolean | undefined;
  primaryPair: VisualArtifactPair | null;
  primaryPairIsRecipeFallback: boolean;
  priorityCompareRecipeRunId: string;
  openDiffArtifact: (path: string, replace?: boolean) => void;
  openArtifactWorkspaceForDecision: (artifact: ArtifactManifestEntry) => void;
  openVisualArtifact: (uri: string) => void;
}

export function useDecisionPanelNavigation({
  router,
  presentation,
  sourceRun,
  decisionRouteContext,
  diffRouteContext,
  workspaceRecipeRunId,
  requestedArtifactPath,
  focusedArtifactPath,
  diffArtifact,
  diffAvailable,
  recipeAvailable,
  primaryPair,
  primaryPairIsRecipeFallback,
  priorityCompareRecipeRunId,
  openDiffArtifact,
  openArtifactWorkspaceForDecision,
  openVisualArtifact,
}: UseDecisionPanelNavigationInput) {
  const openPR = useCallback(() => {
    if (!presentation?.prNumber) return;
    router.push(
      buildDecisionPRHref({
        prNumber: presentation.prNumber,
        repo: presentation.repo,
        decisionRouteContext,
      }),
    );
  }, [decisionRouteContext, presentation?.prNumber, presentation?.repo, router]);

  const openCompareForPrimaryPair = useCallback(() => {
    if (!presentation?.runId || !primaryPair) return;
    router.push(
      buildDecisionCompareFilesHref({
        runId: presentation.runId,
        decisionRouteContext,
        recipeRunId: priorityCompareRecipeRunId,
        artifactPath: primaryPair.after.path,
      }),
    );
  }, [decisionRouteContext, presentation?.runId, primaryPair, priorityCompareRecipeRunId, router]);

  const focusedArtifactHandlers = useMemo(
    () => ({
      onOpenArtifact: () => {
        if (!presentation?.runId) return;
        router.push(
          buildDecisionFocusedFileHref({
            runId: presentation.runId,
            decisionRouteContext,
            workspaceRecipeRunId,
            artifactPath: requestedArtifactPath,
          }),
        );
      },
      onOpenRecipe: () => {
        if (!presentation?.runId || recipeAvailable === false) return;
        router.push(
          buildDecisionRecipeFilesHref({
            runId: presentation.runId,
            decisionRouteContext,
            workspaceRecipeRunId,
            artifactPath: requestedArtifactPath,
          }),
        );
      },
      onOpenDiff: () => openDiffArtifact(requestedArtifactPath),
      onOpenCompare: openCompareForPrimaryPair,
      onOpenRun: () => {
        if (!presentation?.runId) return;
        router.push(
          buildDecisionRunEvidenceHref({
            runId: presentation.runId,
            decisionRouteContext,
            workspaceRecipeRunId,
            artifactPath: requestedArtifactPath,
          }),
        );
      },
      onOpenSlot: () => {
        if (!presentation?.terminalSlotId || !presentation.runId) return;
        router.push(
          buildDecisionSlotWorkspaceHref({
            slotId: presentation.terminalSlotId,
            runId: presentation.runId,
            decisionRouteContext,
            workspaceRecipeRunId,
            artifactPath: requestedArtifactPath,
          }),
        );
      },
      onOpenTerminal: () => {
        if (!presentation?.terminalSlotId || !presentation.runId) return;
        router.push(
          buildDecisionTerminalHref({
            slotId: presentation.terminalSlotId,
            runId: presentation.runId,
            decisionRouteContext,
            recipeRunId: workspaceRecipeRunId ?? DECISION_EVIDENCE_RECIPE_RUN_PARAM,
            artifactPath: requestedArtifactPath,
          }),
        );
      },
      onOpenFamily: () => {
        if (!presentation?.familyId || !presentation.runId) return;
        router.push(
          buildDecisionFamilyHref({
            familyId: presentation.familyId,
            runId: presentation.runId,
            project: sourceRun?.project ?? presentation.project,
            kind: presentation.kind,
            decisionRouteContext,
            workspaceRecipeRunId,
            artifactPath: requestedArtifactPath,
          }),
        );
      },
      onOpenPR: openPR,
    }),
    [
      decisionRouteContext,
      openCompareForPrimaryPair,
      openDiffArtifact,
      openPR,
      presentation?.familyId,
      presentation?.kind,
      presentation?.project,
      presentation?.runId,
      presentation?.terminalSlotId,
      recipeAvailable,
      requestedArtifactPath,
      router,
      sourceRun?.project,
      workspaceRecipeRunId,
    ],
  );

  const beforeAfterHandlers = useMemo(
    () => ({
      onOpenArtifact: (artifactPath: string) => {
        if (!presentation || !primaryPair) return;
        const visualTarget = [primaryPair.before, primaryPair.after].find(
          (artifact) => artifact.path === artifactPath,
        );
        if (visualTarget && ['image', 'video'].includes(classifyArtifact(visualTarget))) {
          openVisualArtifact(visualTarget.url);
          return;
        }
        const target = presentation.artifactManifest.find(
          (artifact) => artifact.path === artifactPath,
        );
        if (target) {
          openArtifactWorkspaceForDecision(target);
          return;
        }
        if (!primaryPairIsRecipeFallback || !presentation.runId) return;
        const recipeTarget = [primaryPair.before, primaryPair.after].find(
          (artifact) => artifact.path === artifactPath,
        );
        if (!recipeTarget) return;
        router.push(
          buildDecisionCompareFilesHref({
            runId: presentation.runId,
            decisionRouteContext,
            recipeRunId: priorityCompareRecipeRunId,
            artifactPath: recipeTarget.path,
          }),
        );
      },
      onOpenCompare: openCompareForPrimaryPair,
      onOpenEvidence: () => {
        if (!presentation?.runId) return;
        router.push(
          buildDecisionEvidenceFilesHref({
            runId: presentation.runId,
            decisionRouteContext,
          }),
        );
      },
      onOpenRecipe: () => {
        if (!presentation?.runId || recipeAvailable === false) return;
        router.push(
          buildDecisionRecipeFilesHref({
            runId: presentation.runId,
            decisionRouteContext,
            workspaceRecipeRunId,
            artifactPath: focusedArtifactPath,
          }),
        );
      },
      onOpenDiff: () => {
        if (diffArtifact?.path) {
          openDiffArtifact(diffArtifact.path);
          return;
        }
        if (presentation?.runId && diffAvailable) {
          router.push({
            pathname: '/workspace/run/[runId]/diff',
            params: {
              runId: presentation.runId,
              ...diffRouteContext,
              recipeRun: workspaceRecipeRunId ?? DECISION_EVIDENCE_RECIPE_RUN_PARAM,
            },
          });
          return;
        }
        if (presentation?.terminalSlotId) {
          router.push({
            pathname: '/workspace/slot/[slotId]/diff',
            params: {
              slotId: presentation.terminalSlotId,
              ...diffRouteContext,
            },
          });
        }
      },
      onOpenRun: () => {
        if (!presentation?.runId) return;
        router.push(
          buildDecisionRunEvidenceHref({
            runId: presentation.runId,
            decisionRouteContext,
            workspaceRecipeRunId,
            artifactPath: focusedArtifactPath,
          }),
        );
      },
      onOpenFamily: () => {
        if (!presentation?.familyId || !presentation.runId) return;
        router.push(
          buildDecisionFamilyHref({
            familyId: presentation.familyId,
            runId: presentation.runId,
            project: sourceRun?.project ?? presentation.project,
            kind: presentation.kind,
            decisionRouteContext,
            workspaceRecipeRunId,
            artifactPath: focusedArtifactPath,
          }),
        );
      },
      onOpenTerminal: () => {
        if (!presentation?.terminalSlotId || !presentation.runId) return;
        router.push(
          buildDecisionTerminalHref({
            slotId: presentation.terminalSlotId,
            runId: presentation.runId,
            decisionRouteContext,
            recipeRunId: workspaceRecipeRunId ?? DECISION_EVIDENCE_RECIPE_RUN_PARAM,
            artifactPath: focusedArtifactPath,
          }),
        );
      },
      onOpenPR: openPR,
    }),
    [
      decisionRouteContext,
      diffArtifact?.path,
      diffAvailable,
      diffRouteContext,
      focusedArtifactPath,
      openArtifactWorkspaceForDecision,
      openCompareForPrimaryPair,
      openDiffArtifact,
      openPR,
      openVisualArtifact,
      presentation,
      primaryPair,
      primaryPairIsRecipeFallback,
      priorityCompareRecipeRunId,
      recipeAvailable,
      router,
      sourceRun?.project,
      workspaceRecipeRunId,
    ],
  );

  return {
    focusedArtifactHandlers,
    beforeAfterHandlers,
  };
}
