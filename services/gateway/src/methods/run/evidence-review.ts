import path from 'node:path';

import { validateRecordedEvidencePackage } from '@farmslot/adapter-sdk/evidence';
import {
  decisionArtifactBundleRef,
  type ReadyGatePrPackage,
  type RecipeRunArtifactGroup,
  type RecordedEvidencePackageInput,
  RecordedEvidenceReadError,
  registeredAcceptanceCriteria,
  type Run,
  type RunArtifactBundleRef,
  type RunRecordedEvidenceReview,
  TERMINAL_RUN_STATUSES,
} from '@farmslot/protocol';

import { outputManifestDigest } from '../../run-completion/output.js';
import {
  readRetainedEvidencePackage,
  retainedRunArtifactManifest,
  retainedRunBundleRef,
  retainedRunTaskDirectory,
} from '../../run-completion/retained-artifacts.js';
import { claimOverrideAuthority } from '../../run-engine/claim-overrides.js';
import { readVisualReviewPolicy, visualReviewAuthority } from '../../run-engine/claim-reviews.js';
import { codeReviewCertifiesPackage } from '../../run-engine/gate-policy.js';
import { reviewsWithValidResults } from '../../run-engine/gate-prerequisites.js';
import {
  readFrozenRecordedEvidenceSources,
  readGateRecordedEvidenceSources,
  readVisualReviewSource,
  recordedEvidenceInventoryMismatch,
  visualReviewSnapshotIdentity,
} from '../../run-engine/recorded-evidence-sources.js';

/** A display snapshot, never publication/approval authority. Read the same source as its media route. */
export async function readRunRecordedEvidence(
  run: Run,
  group: RecipeRunArtifactGroup | undefined,
  frozen?: { decisionId: string; packageHash?: string },
  recordedRecipeRunId?: string,
  pinnedBundleRef?: RunArtifactBundleRef,
): Promise<RunRecordedEvidenceReview> {
  const artifactPrefix = 'artifacts/';
  const contractVersion = run.recordedEvidenceContractVersion ?? 0;
  const rootParts = group?.artifactRoot?.split(path.sep) ?? [];
  const artifactsIndex = rootParts.lastIndexOf('artifacts');
  const packagePath =
    artifactsIndex >= 0 ? rootParts.slice(artifactsIndex + 1).join('/') || '.' : undefined;
  if (contractVersion !== 0 && contractVersion !== 1)
    return {
      artifactPrefix,
      packagePath,
      contractVersion,
      failureCode: 'evidence-contract-unsupported',
      errors: ['The recorded run evidence contract is unsupported.'],
    };
  if (!frozen && !recordedRecipeRunId && !group?.artifactRoot)
    return missingSelectionReview(run, artifactPrefix, contractVersion);
  try {
    if (frozen || recordedRecipeRunId) {
      const requestedDecision = frozen?.decisionId
        ? run.decisions.find(({ id }) => id === frozen.decisionId)
        : undefined;
      const requestedOutputBundle =
        requestedDecision?.payload?.kind === 'output-review'
          ? (decisionArtifactBundleRef(run, requestedDecision.payload) ?? pinnedBundleRef)
          : undefined;
      const isHistoricalOutputReview = Boolean(
        requestedDecision?.payload?.kind === 'output-review' &&
        requestedOutputBundle &&
        (!run.output ||
          run.output.manifestDigest !== requestedDecision.payload.manifestDigest ||
          run.output.reportPath !== requestedDecision.payload.reportPath ||
          (run.output.artifactBundle?.bundleDigest &&
            requestedOutputBundle.bundleDigest !== run.output.artifactBundle.bundleDigest)),
      );
      const captured =
        recordedRecipeRunId && !isHistoricalOutputReview
          ? await readVisualReviewSource(run, frozen?.decisionId)
          : undefined;
      const decisionId = frozen?.decisionId ?? captured?.decisionId;
      const decision = requestedDecision ?? run.decisions.find(({ id }) => id === decisionId);
      const payload = decision?.payload;
      let sources;
      if (payload?.kind === 'ready' && payload.prPackage) {
        if (frozen && (!frozen.packageHash || payload.prPackage.packageHash !== frozen.packageHash))
          throw new Error('The displayed gate package changed. Refresh the decision.');
        sources =
          captured?.sources ?? (await readGateRecordedEvidenceSources(run, payload.prPackage));
      } else if (payload?.kind === 'output-review' || (run.output && captured && !frozen)) {
        if (payload?.kind === 'output-review') {
          if (frozen?.packageHash && frozen.packageHash !== payload.manifestDigest)
            throw new Error('The displayed QA output snapshot changed. Refresh the decision.');
          const savedBundle = decisionArtifactBundleRef(run, payload) ?? pinnedBundleRef;
          const isCurrentOutput =
            Boolean(run.output) &&
            run.output!.manifestDigest === payload.manifestDigest &&
            run.output!.reportPath === payload.reportPath &&
            (!savedBundle?.bundleDigest ||
              !run.output!.artifactBundle?.bundleDigest ||
              savedBundle.bundleDigest === run.output!.artifactBundle.bundleDigest);
          if (isCurrentOutput && run.output) {
            sources =
              captured?.sources ??
              (await readFrozenRecordedEvidenceSources(
                run,
                run.output.artifactManifest,
                [],
                savedBundle ?? run.output.artifactBundle,
              ));
          } else if (savedBundle) {
            const savedManifest = await retainedRunArtifactManifest(run, savedBundle);
            const savedDigest = outputManifestDigest(
              savedManifest.filter((artifact) => artifact.path.startsWith('artifacts/')),
            );
            if (payload.manifestDigest && savedDigest !== payload.manifestDigest)
              throw new Error('The displayed QA output snapshot changed. Refresh the decision.');
            sources = await readFrozenRecordedEvidenceSources(run, savedManifest, [], savedBundle);
          } else {
            throw new Error('The displayed QA output snapshot changed. Refresh the decision.');
          }
        } else if (run.output) {
          if (frozen && frozen.packageHash !== run.output.manifestDigest)
            throw new Error('The displayed QA output snapshot changed. Refresh the decision.');
          sources =
            captured?.sources ??
            (await readFrozenRecordedEvidenceSources(
              run,
              run.output.artifactManifest,
              [],
              run.output.artifactBundle,
            ));
        } else {
          throw new Error('The gate has no frozen recipe evidence package.');
        }
      } else throw new Error('The gate has no frozen recipe evidence package.');
      const retainedRunId =
        recordedRecipeRunId ??
        (payload?.kind === 'ready' && payload.acceptanceStatus?.schemaVersion === 2
          ? payload.acceptanceStatus.recipeRunId
          : group?.recipeRunId);
      const selectByExecution = Boolean(
        recordedRecipeRunId ||
        (payload?.kind === 'ready' && payload.acceptanceStatus?.schemaVersion === 2),
      );
      const prefix =
        !selectByExecution && group?.artifactRoot && run.taskFile
          ? `${path
              .relative(
                await retainedRunTaskDirectory(
                  run,
                  payload?.kind === 'ready'
                    ? payload.prPackage?.artifactBundle
                    : payload?.kind === 'output-review'
                      ? (decisionArtifactBundleRef(run, payload) ??
                        pinnedBundleRef ??
                        run.output?.artifactBundle)
                      : (pinnedBundleRef ?? run.output?.artifactBundle),
                ),
                group.artifactRoot,
              )
              .split(path.sep)
              .join('/')}/`
          : undefined;
      const source =
        (payload?.kind === 'ready' &&
        sources.length === 1 &&
        (!retainedRunId || sources[0]?.input.claims?.recipeRunId === retainedRunId)
          ? sources[0]
          : undefined) ??
        sources.find(({ input, artifactPrefix }) =>
          selectByExecution
            ? input.claims?.recipeRunId === retainedRunId
            : prefix
              ? artifactPrefix === prefix
              : input.claims?.recipeRunId === retainedRunId,
        ) ??
        (!retainedRunId && sources.length === 1 ? sources[0] : undefined);
      if (!source) throw new Error('Select a retained recipe execution from the gate package.');
      return {
        ...source,
        contractVersion,
        ...(payload?.kind === 'ready' && payload.prPackage?.reviewSnapshot
          ? { comparisonSnapshot: payload.prPackage.reviewSnapshot }
          : payload?.kind === 'output-review' && run.qaSource
            ? { comparisonSnapshot: run.qaSource }
            : {}),
        ...(source.input.claims
          ? {
              claimOverrideAuthority: claimOverrideAuthority(run, source.input),
              visualReviewAuthority: visualReviewAuthority(
                run,
                source.input,
                !frozen
                  ? undefined
                  : payload?.kind === 'ready'
                    ? (payload.prPackage?.visualJudgmentReceiptIds ?? [])
                    : payload?.kind === 'output-review'
                      ? (payload.visualJudgmentReceiptIds ?? [])
                      : [],
                await readVisualReviewPolicy(run),
                Boolean(frozen && decision?.resolvedAt),
                await codeReviewCertifies(
                  run,
                  payload?.kind === 'ready' ? payload.prPackage : undefined,
                ),
              ),
              // This hint fences a future write. Only the writer qualifies QA
              // registration; missing registration must not hide readable history.
              ...(isHistoricalOutputReview
                ? {}
                : {
                    visualReviewContext: {
                      snapshotIdentity:
                        captured?.snapshotIdentity ?? visualReviewSnapshotIdentity(run, decisionId),
                      decisionId,
                    },
                  }),
            }
          : {}),
        packagePath: source.artifactPrefix.replace(/^artifacts\//u, '').replace(/\/$/u, '') || '.',
        errors: reviewValidationErrors(source.input),
      };
    }
    if (!group?.artifactRoot) return { artifactPrefix, contractVersion, errors: [] };
    const root = packagePath && packagePath !== '.' ? `artifacts/${packagePath}` : 'artifacts';
    const result = await readRetainedEvidencePackage(
      run,
      root,
      group.artifactBundle ?? pinnedBundleRef ?? retainedRunBundleRef(run),
    );
    const errors = dedupePackageReadErrors(result.checks, reviewValidationErrors(result.input));
    const retained =
      errors.length === 0 ? retainedReadyPackage(run, result.input, packagePath) : undefined;
    return {
      input: result.input,
      contractVersion,
      ...(errors.length === 0 ? { comparisonSnapshot: retained?.reviewSnapshot } : {}),
      artifactPrefix,
      packagePath,
      errors,
      ...(errors.length ? { failureCode: 'evidence-package-unverifiable' as const } : {}),
      ...(errors.length === 0 && result.input.claims
        ? {
            claimOverrideAuthority: claimOverrideAuthority(run, result.input),
            visualReviewAuthority: visualReviewAuthority(
              run,
              result.input,
              undefined,
              await readVisualReviewPolicy(run),
              false,
              await codeReviewCertifies(run, retained),
            ),
          }
        : {}),
    };
  } catch (error) {
    // An unavailable/corrupt retained package stays visible; it never becomes timed proof.
    return {
      artifactPrefix,
      contractVersion,
      packagePath,
      failureCode:
        error instanceof RecordedEvidenceReadError ? error.code : 'evidence-package-unverifiable',
      errors: [error instanceof Error ? error.message : String(error)],
    };
  }
}

const NON_RECIPE_FOLLOW_UP_FLOWS = new Set(['pr-complete', 'review-pr', 'update-branch']);
const CORE_RECIPE_FILES = ['summary.json', 'trace.json', 'artifact-manifest.json'] as const;

async function hasQualifiedInheritedAcceptance(run: Run): Promise<boolean> {
  if (run.flowType !== 'pr-complete' && !run.parentRunId) return false;
  try {
    const { readInheritedAcceptanceSource } =
      await import('../../run-completion/inherited-acceptance.js');
    return Boolean(await readInheritedAcceptanceSource(run));
  } catch {
    return false;
  }
}

async function missingSelectionReview(
  run: Run,
  artifactPrefix: string,
  contractVersion: number,
): Promise<RunRecordedEvidenceReview> {
  if (
    contractVersion !== 1 ||
    !TERMINAL_RUN_STATUSES.includes(run.status) ||
    NON_RECIPE_FOLLOW_UP_FLOWS.has(run.flowType)
  )
    return { artifactPrefix, contractVersion, errors: [] };
  const criteria = registeredAcceptanceCriteria(
    run.ticketData?.acceptanceCriteria ?? [],
    run.acceptanceRegistration,
  );
  if (run.flowType !== 'qa' && criteria.length === 0)
    return { artifactPrefix, contractVersion, errors: [] };
  if (await hasQualifiedInheritedAcceptance(run))
    return { artifactPrefix, contractVersion, errors: [] };
  return {
    artifactPrefix,
    contractVersion,
    failureCode: 'evidence-selection-missing',
    errors: ['No retained recipe execution is available. Re-run the recipe.'],
  };
}

function dedupePackageReadErrors(
  checks: readonly { status: string; message: string }[],
  validationErrors: readonly string[],
): string[] {
  const errors: string[] = [];
  const seen = new Set<string>();
  const missingFiles = new Set<string>();
  for (const check of checks) {
    if (check.status !== 'fail' || seen.has(check.message)) continue;
    seen.add(check.message);
    errors.push(check.message);
    for (const file of CORE_RECIPE_FILES) {
      if (check.message === `Missing required Recipe v1 artifact ${file}.`) {
        missingFiles.add(file);
      }
    }
  }
  for (const message of validationErrors) {
    if (seen.has(message)) continue;
    const coveredByMissing = [...missingFiles].some(
      (file) =>
        message === `Recipe artifact package must include ${file}.` ||
        message.startsWith(`${file} must be `),
    );
    if (coveredByMissing) continue;
    seen.add(message);
    errors.push(message);
  }
  return errors;
}

function reviewValidationErrors(input: RecordedEvidencePackageInput): string[] {
  return validateRecordedEvidencePackage(input)
    .findings.filter((finding) => finding.severity === 'error')
    .map((finding) => finding.message);
}

/** A historical viewer can compare only the exact execution retained by a ready package. */
export function retainedComparisonSnapshot(
  run: Run,
  input: RecordedEvidencePackageInput,
  packagePath: string | undefined,
): RunRecordedEvidenceReview['comparisonSnapshot'] {
  return retainedReadyPackage(run, input, packagePath)?.reviewSnapshot;
}

/** The newest ready package that retained exactly this execution. */
function retainedReadyPackage(
  run: Run,
  input: RecordedEvidencePackageInput,
  packagePath: string | undefined,
): ReadyGatePrPackage | undefined {
  const recipeRunId = input.claims?.recipeRunId;
  const summaryDigest = input.artifactDigests['summary.json']?.replace(/^sha256:/u, '');
  if (!recipeRunId || !summaryDigest || !packagePath) return undefined;
  for (const decision of [...run.decisions].reverse()) {
    const payload = decision.payload;
    if (
      payload?.kind !== 'ready' ||
      payload.acceptanceStatus?.schemaVersion !== 2 ||
      payload.acceptanceStatus.recipeRunId !== recipeRunId
    )
      continue;
    const inventory = new Map(
      (payload.prPackage?.evidenceManifest ?? []).flatMap((artifact) =>
        artifact.sha256 ? [[artifact.path, artifact.sha256] as const] : [],
      ),
    );
    const root = `artifacts/${packagePath === '.' ? '' : packagePath}`;
    if (
      inventory.get(`${root.replace(/\/$/u, '')}/summary.json`)?.replace(/^sha256:/u, '') ===
        summaryDigest &&
      !recordedEvidenceInventoryMismatch(input, root, inventory)
    )
      return payload.prPackage;
  }
  return undefined;
}

/** The code-review fact gate readiness applies to this package (ADR-062 Amendment 18). */
async function codeReviewCertifies(
  run: Run,
  preparedPackage: ReadyGatePrPackage | undefined,
): Promise<boolean> {
  return (
    Boolean(preparedPackage) &&
    codeReviewCertifiesPackage(run, preparedPackage, await reviewsWithValidResults(run))
  );
}
