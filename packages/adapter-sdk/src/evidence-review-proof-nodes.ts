import {
  isRecord,
  type RecipeClaimDeclaration,
  type RecordedEvidencePackageInput,
} from '@farmslot/protocol';
import {
  planRecipeEvidence,
  proofDocument,
  recordedProofRule,
} from '@farmslot/recipe-runner/evidence';

/** The proof nodes of a saved package, planned under the rule its run was recorded with. */
export function recordedProofNodes(
  pkg: RecordedEvidencePackageInput,
): ReturnType<typeof planRecipeEvidence>['nodes'] {
  return planRecipeEvidence(
    proofDocument(pkg.recipe),
    new Map(
      isRecord(pkg.recipeResolution) && Array.isArray(pkg.recipeResolution.dependencies)
        ? pkg.recipeResolution.dependencies
            .filter(isRecord)
            .map((dependency) => [
              String(dependency.ref),
              proofDocument(pkg.resolvedRecipes?.[String(dependency.digest)]),
            ])
        : [],
    ),
    isRecord(pkg.invocation)
      ? (pkg.invocation.claims as RecipeClaimDeclaration[] | undefined)
      : undefined,
    recordedProofRule(pkg.invocation),
  ).nodes;
}
