import { useMemo } from 'react';

import type { EvidenceReviewModel } from '@farmslot/adapter-sdk/evidence';
import { type RecipeRunArtifactGroup, type Run, runHasTrimmedDetail } from '@farmslot/protocol';

import type { ArtifactManifestEntry } from '../../lib/artifact-url';

import { type CompanionVisualEvidence, selectCompanionVisualEvidence } from './run-visual-proof';

/** The shown manifest's captures with its recipe attempts', and whether more may still arrive. */
export function useRunVisualProof({
  run,
  runArtifacts,
  recipeRuns,
  selectedRecipeRunId,
  model,
  attemptsLoading,
}: {
  run: Run | null;
  runArtifacts: readonly ArtifactManifestEntry[];
  recipeRuns: readonly RecipeRunArtifactGroup[];
  selectedRecipeRunId: string | null;
  model: EvidenceReviewModel;
  attemptsLoading: boolean;
}): { evidence: CompanionVisualEvidence; loading: boolean } {
  const evidence = useMemo(
    () => selectCompanionVisualEvidence({ runArtifacts, recipeRuns, selectedRecipeRunId, model }),
    [model, recipeRuns, runArtifacts, selectedRecipeRunId],
  );
  return { evidence, loading: attemptsLoading || Boolean(run && runHasTrimmedDetail(run)) };
}
