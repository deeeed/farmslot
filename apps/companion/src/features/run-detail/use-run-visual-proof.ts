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
  snapshotOnly,
  attemptsLoading,
}: {
  run: Run | null;
  runArtifacts: readonly ArtifactManifestEntry[];
  recipeRuns: readonly RecipeRunArtifactGroup[];
  selectedRecipeRunId: string | null;
  model: EvidenceReviewModel;
  /** The manifest is a pinned snapshot's. */
  snapshotOnly: boolean;
  attemptsLoading: boolean;
}): { evidence: CompanionVisualEvidence; loading: boolean } {
  const evidence = useMemo(
    () =>
      selectCompanionVisualEvidence({
        runArtifacts,
        recipeRuns,
        selectedRecipeRunId,
        model,
        snapshotOnly,
      }),
    [model, recipeRuns, runArtifacts, selectedRecipeRunId, snapshotOnly],
  );
  return { evidence, loading: attemptsLoading || Boolean(run && runHasTrimmedDetail(run)) };
}
