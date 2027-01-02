import {
  digestRecipeDocument,
  isRecord,
  type QualifiedRecipeVisualJudgment,
  type RecipeArtifactManifestEntry,
  type RecipeClaimDeclaration,
  type RecipeClaimEvidence,
  type RecipeResolutionDocument,
  recipeTraceEntries,
  type RecipeValidationFinding,
  type RecipeVisualJudgment,
  type RecordedEvidencePackageInput,
} from '@farmslot/protocol';

import {
  type ProofDocument,
  type ProofTraceEntry,
  recordedProofRule,
  requiresEvidenceClassRule,
  supportedProofRule,
} from './assertions.js';
import { groupRecipeCaptureComparisons } from './capture-comparisons.js';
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
        requiresEvidenceClassRule(recordedProofRule(input.invocation))) &&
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

/**
 * A completed `call` keeps its trace and media but no recipe, so it states no claims to verify.
 * Its trace has to agree: the one node `call`, which ran the action the summary names, with
 * nothing beside it but the end and HUD steps. A run stripped of its claims does not qualify:
 * its summary has no call timings, and what is left of it still indexes a run's own records.
 */
function isSingleActionCall(input: RecordedEvidencePackageInput): boolean {
  if (!isRecord(input.summary) || !isRecord(input.summary.call)) return false;
  const { action, timings } = input.summary.call;
  if (typeof action !== 'string' || !action || input.summary.recipeSelection) return false;
  if (!isRecord(timings) || typeof timings.wallMs !== 'number' || indexesRunRecords(input.manifest))
    return false;
  if (input.recipe || input.recipeResolution || input.claims || input.invocation) return false;
  const steps = (recipeTraceEntries(input.trace) ?? [])
    .filter(isRecord)
    .filter(
      (entry) => entry.nodeId === 'call' || !['end', 'app.hud'].includes(String(entry.action)),
    );
  return steps.length > 0 && steps.every((e) => e.nodeId === 'call' && e.action === action);
}

/** Files a run indexes about itself; a trimmed call has none, and an action's own file names its node. */
const RUN_RECORDS: ReadonlySet<unknown> = new Set([
  'recipe.json',
  'recipe-resolution.json',
  'recipe-invocation.json',
  'execution-provenance.json',
  'evidence-manifest.json',
]);

function indexesRunRecords(manifest: unknown): boolean {
  return (
    isRecord(manifest) &&
    Array.isArray(manifest.artifacts) &&
    manifest.artifacts.some(
      (entry) => isRecord(entry) && entry.nodeId === undefined && RUN_RECORDS.has(entry.path),
    )
  );
}

/** Whether a capture's `ac` is a claim of its package; a single-action call has none to check. */
export function namesPackageClaim(input: RecordedEvidencePackageInput, ac: unknown): boolean {
  if (typeof ac !== 'string') return false;
  return isSingleActionCall(input) || !!input.claims?.criteria.some((claim) => claim.id === ac);
}

/** What to report about a package without claims; nothing when it is a single-action call. */
export function missingClaims(
  input: RecordedEvidencePackageInput,
  indexed: readonly Record<string, unknown>[],
  recipeRunId: string | undefined,
): Pick<RecipeValidationFinding, 'message' | 'severity'> | undefined {
  const indexesClaims = indexed.some(
    ({ path, nodeId }) => path === 'acceptance-status.json' && nodeId === undefined,
  );
  if (recipeRunId && !indexesClaims && isSingleActionCall(input)) return undefined;
  return indexesClaims || recipeRunId
    ? {
        severity: 'error',
        message: 'The retained claim package must be supplied for validation.',
      }
    : {
        severity: 'warning',
        message:
          'Legacy package has no automatic claim identity; media remains explicitly untimed.',
      };
}

/**
 * Proof without an after capture (state-only, transcript) follows the capture rule: a recorded
 * product checkout must be the clean frozen head, or the transcript proves another commit. As for
 * captures, an unrecorded source is unavailable rather than a mismatch.
 */
export function stateProofSourceMismatch(
  input: RecordedEvidencePackageInput,
  indexed: readonly Record<string, unknown>[],
  headSha: string,
): RecipeValidationFinding | undefined {
  // Only a qualified after capture (clean, on this head) of the selected execution's own claim
  // stands in for the check; an unknown or retained capture does not.
  const compared = groupRecipeCaptureComparisons(input, input.claims?.criteria ?? [], {
    headSha,
  }).rows.some((row) => row.after.some((media) => media.root === '' && media.eligible));
  const product = indexed.find((entry) => entry.path === 'product-provenance.json')?.metadata;
  if (compared || !isRecord(product)) return undefined;
  const message =
    product.dirty === true
      ? 'Proof source has tracked changes'
      : typeof product.git_ref === 'string' && product.git_ref !== headSha
        ? `Proof ran on ${product.git_ref}, not the frozen review revision ${headSha}`
        : undefined;
  return message
    ? {
        severity: 'error',
        code: 'comparison-source-mismatch',
        path: 'product-provenance.json',
        message,
      }
    : undefined;
}
