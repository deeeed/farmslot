import { useMemo } from 'react';

import type { EvidenceReviewModel } from '@farmslot/adapter-sdk/evidence';
import { type RunRecipeRunsForRunResult } from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { useResourceQuery } from '../../hooks/useResourceQuery';
import {
  artifactsForRecipeRun,
  artifactUrlForEntry,
  DECISION_EVIDENCE_RECIPE_RUN_PARAM,
  groupVisualArtifactPairs,
} from '../../lib/artifact-url';
import { type DecisionPresentation } from '../../lib/decision-presentation';
import { diffArtifactCandidate } from '../../lib/diff';
import { readErrorMessage } from '../../lib/resource-read-status';
import { selectSlotRecipeArtifactsForPreviewScope } from '../../lib/slot-workspace';
import { findVisualReviewSourceArtifacts } from '../../lib/visual-review';
import { heldConnectionCurrent } from '../../store/held-connection';

import { groupArtifacts, recipeRunIdForVisualPair } from './decision-workspace-model';

export interface UseDecisionArtifactsInput {
  sourceRunId: string | null;
  gatewayUrl: string;
  presentation: DecisionPresentation | null;
  checkedEvidenceModel: EvidenceReviewModel | null | undefined;
}

export function useDecisionArtifacts({
  sourceRunId,
  gatewayUrl,
  presentation,
  checkedEvidenceModel,
}: UseDecisionArtifactsInput) {
  const pairs = useMemo(
    () =>
      presentation?.runId
        ? groupArtifacts(
            presentation.artifactManifest,
            gatewayUrl,
            presentation.runId,
            checkedEvidenceModel,
          )
        : [],
    [gatewayUrl, presentation?.artifactManifest, presentation?.runId, checkedEvidenceModel],
  );

  const diffArtifact = useMemo(
    () => (presentation ? diffArtifactCandidate(presentation.artifactManifest) : undefined),
    [presentation],
  );

  const recipeQuery = useMemo(
    () =>
      sourceRunId
        ? resourceQuery<RunRecipeRunsForRunResult>('run.recipeRunsForRun', { runId: sourceRunId })
        : undefined,
    [sourceRunId],
  );
  const recipeObservation = useResourceQuery(recipeQuery);
  const recipeRuns = recipeObservation.data?.recipeRuns ?? [];
  const recipeArtifactCount = recipeObservation.data
    ? recipeObservation.data.recipeRuns.reduce(
        (count, group) => count + artifactsForRecipeRun(group).length,
        0,
      )
    : null;
  const recipeAvailabilityError =
    readErrorMessage(recipeObservation, heldConnectionCurrent()) ?? null;

  const recipeScopedArtifacts = useMemo(
    () => selectSlotRecipeArtifactsForPreviewScope(recipeRuns, null),
    [recipeRuns],
  );
  const recipeFallbackPairs = useMemo(
    () =>
      presentation?.runId && pairs.length === 0
        ? groupVisualArtifactPairs(
            recipeScopedArtifacts,
            (artifact) => artifactUrlForEntry(gatewayUrl, presentation.runId!, artifact),
            checkedEvidenceModel,
          ).pairs
        : [],
    [gatewayUrl, pairs.length, presentation?.runId, recipeScopedArtifacts, checkedEvidenceModel],
  );
  const visualReviewSource = useMemo(
    () =>
      findVisualReviewSourceArtifacts([
        ...(presentation?.artifactManifest ?? []),
        ...recipeRuns.flatMap(artifactsForRecipeRun),
      ])[0] ?? null,
    [presentation?.artifactManifest, recipeRuns],
  );
  const recipePreviewArtifacts = useMemo(
    () => recipeScopedArtifacts.slice(0, 4),
    [recipeScopedArtifacts],
  );
  const recipeVisualPairs = useMemo(
    () =>
      presentation?.runId
        ? groupVisualArtifactPairs(
            recipeScopedArtifacts,
            (artifact) => artifactUrlForEntry(gatewayUrl, presentation.runId!, artifact),
            checkedEvidenceModel,
          ).pairs
        : [],
    [gatewayUrl, presentation?.runId, recipeScopedArtifacts, checkedEvidenceModel],
  );

  const priorityPairs = pairs.length > 0 ? pairs : recipeFallbackPairs;
  const primaryPair = priorityPairs[0] ?? null;
  const primaryPairIsRecipeFallback = pairs.length === 0 && recipeFallbackPairs.length > 0;
  const priorityCompareRecipeRunId = primaryPairIsRecipeFallback
    ? recipeRunIdForVisualPair(recipeRuns, primaryPair)
    : DECISION_EVIDENCE_RECIPE_RUN_PARAM;

  return {
    pairs,
    diffArtifact,
    recipeRuns,
    recipeArtifactCount,
    recipeAvailabilityError,
    recipeFallbackPairs,
    visualReviewSource,
    recipePreviewArtifacts,
    recipeVisualPairs,
    priorityPairs,
    primaryPair,
    primaryPairIsRecipeFallback,
    priorityCompareRecipeRunId,
  };
}
