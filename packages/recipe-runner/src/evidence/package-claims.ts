import {
  digestRecipeDocument,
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
  supportedProofRule,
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
  const proofRule = supportedProofRule(input.invocation);
  const plan = planRecipeEvidence(input.recipe as ProofDocument, documents, registered, proofRule);
  if (proofRule === 0) plan.nodes = new LegacyProofNodes(plan.nodes);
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
      recordingStatus: input.claims!.recording.status,
      recordingReason: input.claims!.recording.reason,
      // The provider's declaration comes from the digest-bound invocation, not the ledger.
      recordingUnsupportedReason:
        isRecord(input.invocation) &&
        typeof input.invocation.recordingUnsupportedReason === 'string'
          ? input.invocation.recordingUnsupportedReason
          : undefined,
      judgments,
      timelines: indexRecordingTimelines(Object.values(input.timelines)),
      codeReviewCertified,
      proofRule,
    },
    qualifiedJudgments,
  );
}

/** With no recorded moment, a visual judgment rests on the claim's files, so they must be exact. */
const judgedByFilesAlone = ({ verdict, proofMode, moments }: RecipeClaimEvidence) =>
  verdict === 'awaiting-review' && proofMode !== 'review' && !moments.length;

const sameFiles = (left: readonly string[], right: readonly string[]) =>
  digestRecipeDocument([...left].sort()) === digestRecipeDocument([...right].sort());

/** The stored ledger must state what the retained execution derives. */
export function compareStoredClaims(
  input: RecordedEvidencePackageInput,
  derived: readonly RecipeClaimEvidence[],
  issue: (path: string, message: string) => void,
): void {
  const stored = input.claims!.criteria;
  for (const actual of derived)
    if (!stored.some((claim) => claim.id === actual.id))
      issue(`claims.${actual.id}`, 'Registered claim is missing from the stored ledger.');
  for (const claim of stored) {
    const actual = derived.find((entry) => entry.id === claim.id);
    if (!actual || actual.verdict !== claim.verdict)
      issue(
        `claims.${claim.id}.verdict`,
        'Stored verdict does not match the executed expectations.',
      );
    if (!actual) continue;
    // Unversioned packages were never checked for this, so they still open.
    if (recordedProofRule(input.invocation) !== 0 && actual.proofMode !== claim.proofMode)
      issue(
        `claims.${claim.id}.proofMode`,
        `Stored proof mode ${claim.proofMode} differs from derived mode ${actual.proofMode}. Verify the original package or rerun the recipe.`,
      );
    // Packages recorded before rule 4 state no class, so they still open.
    if (
      (claim.evidenceClass !== undefined ||
        recordedProofRule(input.invocation) === PROOF_INFERENCE_VERSION) &&
      actual.evidenceClass !== claim.evidenceClass
    )
      issue(
        `claims.${claim.id}.evidenceClass`,
        `Stored evidence class ${claim.evidenceClass ?? 'none'} differs from derived class ${actual.evidenceClass ?? 'none'}. Verify the original package or rerun the recipe.`,
      );
    if (
      digestRecipeDocument(actual.assertionIndices) !==
        digestRecipeDocument(claim.assertionIndices) ||
      digestRecipeDocument(actual.moments) !== digestRecipeDocument(claim.moments)
    )
      issue(
        `claims.${claim.id}.moments`,
        'Stored assertion/moment references do not match execution.',
      );
    if (judgedByFilesAlone(actual) && !sameFiles(actual.evidence, claim.evidence))
      issue(
        `claims.${claim.id}.evidence`,
        'Stored evidence files differ from the files this execution bound to the claim.',
      );
  }
}
