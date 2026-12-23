import {
  isRecord,
  type QualifiedRecipeVisualJudgment,
  type RecipeArtifactManifestEntry,
  type RecipeClaimDeclaration,
  type RecipeClaimEvidence,
  type RecipeResolutionDocument,
  type RecipeVisualJudgment,
  type RecordedEvidencePackageInput,
} from '@farmslot/protocol';

import {
  PROOF_INFERENCE_VERSION,
  type ProofDocument,
  type ProofTraceEntry,
  recordedProofRule,
} from './assertions.js';
import { deriveRecipeClaims } from './claims.js';
import { indexRecordingTimelines } from './moments.js';
import { planRecipeEvidence } from './plan.js';
import { LegacyProofNodes } from './proof-mode.js';

/** The same engine derivation serves stored validation and authenticated review. */
export function deriveClaimsFromInput(
  input: RecordedEvidencePackageInput,
  judgments: readonly RecipeVisualJudgment[] = [],
  qualifiedJudgments: readonly QualifiedRecipeVisualJudgment[] = [],
  codeReviewCertified = false,
): RecipeClaimEvidence[] {
  const resolution = input.recipeResolution as RecipeResolutionDocument;
  const documents = new Map(
    resolution.dependencies.map((dependency) => [
      dependency.ref,
      input.resolvedRecipes![dependency.digest] as ProofDocument,
    ]),
  );
  const registered =
    isRecord(input.invocation) && Array.isArray(input.invocation.claims)
      ? (input.invocation.claims as RecipeClaimDeclaration[])
      : undefined;
  // The invocation digest binds the inference rule independently of the stored verdict.
  const version = isRecord(input.invocation) ? input.invocation.proofInferenceVersion : undefined;
  if (version !== undefined && version !== 2 && version !== PROOF_INFERENCE_VERSION)
    throw new Error('Unsupported proof inference version.');
  const plan = planRecipeEvidence(
    input.recipe as ProofDocument,
    documents,
    registered,
    recordedProofRule(input.invocation),
  );
  if (version === undefined) plan.nodes = new LegacyProofNodes(plan.nodes);
  const trace = Array.isArray(input.trace)
    ? input.trace
    : isRecord(input.trace) && Array.isArray(input.trace.entries)
      ? input.trace.entries
      : [];
  return deriveRecipeClaims(
    {
      recipeRunId: input.claims!.recipeRunId,
      ...plan,
      trace: trace as ProofTraceEntry[],
      artifacts: (isRecord(input.manifest)
        ? input.manifest.artifacts
        : []) as RecipeArtifactManifestEntry[],
      segments: input.claims!.recording.segments,
      judgments,
      timelines: indexRecordingTimelines(Object.values(input.timelines)),
      codeReviewCertified,
    },
    qualifiedJudgments,
  );
}
