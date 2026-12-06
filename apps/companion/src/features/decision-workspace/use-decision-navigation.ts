import { type useRouter } from 'expo-router';
import { useCallback, useMemo } from 'react';
import { type LayoutChangeEvent, type ScrollViewInstance } from 'react-native';

import { type Run } from '@farmslot/protocol';

import { type useRunAcceptance } from '../../hooks/useRunAcceptance';
import { acceptanceEvidenceHref } from '../../lib/acceptance-evidence';
import {
  type ArtifactManifestEntry,
  DECISION_EVIDENCE_RECIPE_RUN_PARAM,
  type VisualArtifactPair,
} from '../../lib/artifact-url';
import {
  buildCompanionDecisionCopilotDraft,
  companionCopilotWorkspaceKey,
  copilotHandoffRoute,
} from '../../lib/copilot-handoff';
import { type DecisionPresentation } from '../../lib/decision-presentation';
import { diffArtifactCandidate } from '../../lib/diff';
import { gateReviewHref } from '../../lib/gate-review';
import { spacing } from '../../lib/theme';
import { type findVisualReviewSourceArtifacts } from '../../lib/visual-review';
import {
  type artifactFilterParamForWorkspaceNav,
  buildDecisionWorkspaceArtifactHref,
  type targetWorkspaceRouteContextParams,
} from '../../lib/workspace-navigation';
import { useConnectionStore } from '../../store/connection';

import {
  type DecisionDetail,
  type DecisionRouteContext,
  type DecisionSectionKey,
  routeParamString,
} from './decision-workspace-model';
import {
  buildDecisionCurrentRecipeFilesHref,
  buildDecisionRecipeArtifactHref,
  buildDecisionTerminalHref,
} from './decision-workspace-routes';
import { useDecisionPanelNavigation } from './use-decision-panel-navigation';

type RouterInstance = ReturnType<typeof useRouter>;
type RunAcceptanceResult = ReturnType<typeof useRunAcceptance>;
type DiffRouteContext = ReturnType<typeof targetWorkspaceRouteContextParams>;
type VisualReviewSource = ReturnType<typeof findVisualReviewSourceArtifacts>[number];

export interface UseDecisionNavigationInput {
  router: RouterInstance;
  scrollRef: React.RefObject<ScrollViewInstance | null>;
  sectionOffsetsRef: React.RefObject<Partial<Record<DecisionSectionKey, number>>>;
  decision: DecisionDetail | null;
  decisionWithRunContext: DecisionDetail | null;
  presentation: DecisionPresentation | null;
  sourceRun: Run | null;
  sourceRunId: string | null;
  outputReviewDecisionId: string | undefined;
  outputAcceptance: RunAcceptanceResult;
  decisionRouteContext: DecisionRouteContext;
  diffRouteContext: DiffRouteContext;
  pin: { evidenceDecision: string; bundleDigest: string };
  routeRecipeRun: string | string[] | undefined;
  workspaceRecipeRunId: string | null;
  requestedArtifactPath: string;
  focusedArtifactPath: string | null;
  diffArtifact: ArtifactManifestEntry | undefined;
  diffAvailable: boolean;
  recipeAvailable: boolean | undefined;
  primaryPair: VisualArtifactPair | null;
  primaryPairIsRecipeFallback: boolean;
  priorityCompareRecipeRunId: string;
  visualReviewSource: VisualReviewSource | null;
  openVisualArtifact: (uri: string) => void;
}

export function useDecisionNavigation({
  router,
  scrollRef,
  sectionOffsetsRef,
  decision,
  decisionWithRunContext,
  presentation,
  sourceRun,
  sourceRunId,
  outputReviewDecisionId,
  outputAcceptance,
  decisionRouteContext,
  diffRouteContext,
  pin,
  routeRecipeRun,
  workspaceRecipeRunId,
  requestedArtifactPath,
  focusedArtifactPath,
  diffArtifact,
  diffAvailable,
  recipeAvailable,
  primaryPair,
  primaryPairIsRecipeFallback,
  priorityCompareRecipeRunId,
  visualReviewSource,
  openVisualArtifact,
}: UseDecisionNavigationInput) {
  const scrollToSection = useCallback(
    (section: DecisionSectionKey) => {
      const sectionOffset = sectionOffsetsRef.current[section];
      if (typeof sectionOffset !== 'number') return;
      scrollRef.current?.scrollTo({
        y: Math.max(0, sectionOffset - spacing.md),
        animated: true,
      });
    },
    [scrollRef, sectionOffsetsRef],
  );

  const sectionLayoutHandlers = useMemo(() => {
    const createHandler = (section: DecisionSectionKey) => (event: LayoutChangeEvent) => {
      sectionOffsetsRef.current[section] = event.nativeEvent.layout.y;
    };
    return {
      signals: createHandler('signals'),
      evidence: createHandler('evidence'),
      reports: createHandler('reports'),
      progress: createHandler('progress'),
      terminal: createHandler('terminal'),
      actions: createHandler('actions'),
    };
  }, [sectionOffsetsRef]);

  const jumpHandlers = useMemo(
    () => ({
      onJumpSignals: () => scrollToSection('signals'),
      onJumpEvidence: () => scrollToSection('evidence'),
      onJumpReports: () => scrollToSection('reports'),
      onJumpProgress: () => scrollToSection('progress'),
      onJumpTerminal: () => scrollToSection('terminal'),
      onJumpActions: () => scrollToSection('actions'),
    }),
    [scrollToSection],
  );

  const focusEvidenceClaimOffset = useCallback(
    (offset: number) => {
      const section = sectionOffsetsRef.current.evidence;
      if (typeof section === 'number') {
        scrollRef.current?.scrollTo({
          y: Math.max(0, section + offset - spacing.md),
          animated: true,
        });
      }
    },
    [scrollRef, sectionOffsetsRef],
  );

  const focusGateClaim = useCallback(
    (claimId: string) => {
      if (!sourceRunId || !decision) return;
      const href = gateReviewHref(sourceRunId, decision.id);
      router.push({ ...href, params: { ...href.params, ac: claimId } });
    },
    [decision, router, sourceRunId],
  );

  const openGateReview = useCallback(() => {
    if (!sourceRunId || !decision) return;
    router.push(gateReviewHref(sourceRunId, decision.id));
  }, [decision, router, sourceRunId]);

  const openDiffArtifact = useCallback(
    (path: string, replace = false) => {
      if (!presentation?.runId) return;
      const href = buildDecisionWorkspaceArtifactHref({
        kind: 'diff',
        runId: presentation.runId,
        routeContext: diffRouteContext,
        path,
        recipeRunId: routeParamString(routeRecipeRun),
        ...pin,
      });
      if (replace) router.replace(href);
      else router.push(href);
    },
    [diffRouteContext, pin, presentation?.runId, routeRecipeRun, router],
  );

  const openArtifactWorkspaceForDecision = useCallback(
    (artifact: ArtifactManifestEntry) => {
      if (!presentation?.runId) return;
      if (diffArtifactCandidate([artifact])?.path === artifact.path) {
        openDiffArtifact(artifact.path);
        return;
      }
      router.push(
        buildDecisionWorkspaceArtifactHref({
          kind: 'files',
          runId: presentation.runId,
          routeContext: decisionRouteContext,
          path: artifact.path,
          decisionId: decision?.id,
          ...pin,
        }),
      );
    },
    [decision?.id, decisionRouteContext, openDiffArtifact, pin, presentation?.runId, router],
  );

  const openVisualReview = useCallback(() => {
    if (!presentation?.runId || !visualReviewSource) return;
    router.push({
      pathname: '/visual-review/[runId]',
      params: {
        runId: presentation.runId,
        source: visualReviewSource.path,
        ...(visualReviewSource.recipeRunId ? { recipeRun: visualReviewSource.recipeRunId } : {}),
      },
    });
  }, [presentation?.runId, router, visualReviewSource]);

  const openAskCopilot = useCallback(() => {
    if (!decision || !presentation) return;
    router.push(
      copilotHandoffRoute(
        buildCompanionDecisionCopilotDraft({
          id: decision.id,
          type: decision.type,
          title: decision.title,
          runId: sourceRunId,
          slotId: decision.slotId ?? sourceRun?.slotId ?? null,
          runMeta: decisionWithRunContext?.runMeta,
          actions: presentation.actions,
          resolvedAt: decision.resolvedAt,
          resolvedAction: decision.resolvedAction,
        }),
        companionCopilotWorkspaceKey(useConnectionStore.getState()),
      ),
    );
  }, [
    decision,
    decisionWithRunContext?.runMeta,
    presentation,
    router,
    sourceRun?.slotId,
    sourceRunId,
  ]);

  const openTerminalSection = useCallback(() => {
    if (!presentation?.terminalSlotId) return;
    router.push(
      buildDecisionTerminalHref({
        slotId: presentation.terminalSlotId,
        runId: presentation.runId,
        decisionRouteContext,
        recipeRunId: presentation.runId ? DECISION_EVIDENCE_RECIPE_RUN_PARAM : null,
        artifactPath: focusedArtifactPath,
      }),
    );
  }, [
    decisionRouteContext,
    focusedArtifactPath,
    presentation?.runId,
    presentation?.terminalSlotId,
    router,
  ]);

  const openRecipeArtifacts = useCallback(() => {
    if (!presentation?.runId) return;
    router.push(
      buildDecisionCurrentRecipeFilesHref({
        runId: presentation.runId,
        decisionRouteContext,
      }),
    );
  }, [decisionRouteContext, presentation?.runId, router]);

  const openRecipeArtifact = useCallback(
    (
      artifactPath: string,
      recipeRunId: string,
      filter?: ReturnType<typeof artifactFilterParamForWorkspaceNav>,
    ) => {
      if (!presentation?.runId) return;
      router.push(
        buildDecisionRecipeArtifactHref({
          runId: presentation.runId,
          decisionRouteContext,
          diffRouteContext,
          artifactPath,
          recipeRunId,
          filter,
        }),
      );
    },
    [decisionRouteContext, diffRouteContext, presentation?.runId, router],
  );

  const openOutputAcceptanceEvidence = useCallback(
    (criterionId: string, path: string) => {
      if (!presentation?.runId) return;
      router.push(
        acceptanceEvidenceHref(
          presentation.runId,
          criterionId,
          path,
          outputAcceptance.recipeRunId,
          outputReviewDecisionId,
        ),
      );
    },
    [outputAcceptance.recipeRunId, outputReviewDecisionId, presentation?.runId, router],
  );

  const openOutputReportEvidence = useCallback(
    (criterionId: string, path: string) => {
      if (!sourceRunId) return;
      router.push(
        acceptanceEvidenceHref(
          sourceRunId,
          criterionId,
          path,
          outputAcceptance.recipeRunId,
          decision?.id,
        ),
      );
    },
    [decision?.id, outputAcceptance.recipeRunId, router, sourceRunId],
  );

  const openOutputReportArtifact = useCallback(
    (path: string) => {
      openArtifactWorkspaceForDecision(
        outputAcceptance.evidenceModel?.report?.artifactManifest.find(
          (file) => file.path === path,
        ) ?? { path, purpose: 'artifact' },
      );
    },
    [openArtifactWorkspaceForDecision, outputAcceptance.evidenceModel],
  );

  const { focusedArtifactHandlers, beforeAfterHandlers } = useDecisionPanelNavigation({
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
  });

  return {
    sectionLayoutHandlers,
    jumpHandlers,
    focusEvidenceClaimOffset,
    focusGateClaim,
    openGateReview,
    openDiffArtifact,
    openArtifactWorkspaceForDecision,
    openVisualReview,
    openAskCopilot,
    openTerminalSection,
    openRecipeArtifacts,
    openRecipeArtifact,
    openOutputAcceptanceEvidence,
    openOutputReportEvidence,
    openOutputReportArtifact,
    focusedArtifactHandlers,
    beforeAfterHandlers,
  };
}
