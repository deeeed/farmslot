import { createRequire } from 'node:module';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { type RecordedEvidencePackageInput } from '@farmslot/adapter-sdk/evidence';
import {
  acceptanceCriteriaMatch,
  type AcceptanceStatusLedger,
  acceptReviewFindingsAvailable,
  APPROVE_PUBLISH_EVIDENCE_ATTESTED_ACTION,
  COMBINED_FINDINGS_EVIDENCE_APPROVAL_ACTION,
  completesWithoutPublication,
  type DecisionAction,
  type DeterministicChecklistCheck,
  digestRecipeDocument,
  EVIDENCE_ATTESTATION_ACTION,
  evidenceAttestationAvailable,
  gateActionsForReadiness,
  gateReasonsForAction,
  type GateReviewFinding,
  isArtifactOnlyScriptedCommandRun,
  isPrerequisiteGatePayload,
  isRecord,
  isTerminalRunStatus,
  qualifyingPassingReviews,
  qualifyingTerminalReviewInputs,
  type ReadyGatePrPackage,
  reasonWithoutRemedy,
  RecordedEvidenceReadError,
  reviewEndsWithAcceptedFix,
  reviewFindingIsSettled,
  type ReviewStatus,
  type Run,
  type RunDecision,
  type RunGatePrerequisiteReason,
  type RunGateReadiness,
  runOutputReviewEnabled,
  selectsNoRecipes,
  ticketCriteriaAsRegistered,
} from '@farmslot/protocol';
import { reviewFindingEntries, reviewFixInProgress } from '@farmslot/review-dispatch';

import { findingsDigest } from '../core/findings-digest.js';
import { lazyImport } from '../core/lazy-import.js';
import { GatewayMethodError } from '../core/method-error.js';
import { ORCHESTRATOR_LOCALITY } from '../core/slot-io.js';
import { evalWorkerBlockedReason } from '../evals/blocked-first-output.js';
import { assertQaCompletion } from '../qa/completion.js';
import { loadReviewApprovalPolicy, reviewPolicyFindings } from '../review/approval-policy.js';
import { parseStructuredReviewFeedback } from '../review/feedback.js';
import {
  reviewAttemptPolicyRound,
  reviewBudgetExtensionRefusal,
  runReviewRoundBudget,
} from '../review/review-round-budget.js';
import { reviewedInputsAwaitingReview } from '../review/reviewed-inputs.js';
import {
  acceptedReviewFixPredecessor,
  reviewResultArtifactPath,
  reviewResultAttempt,
} from '../review/terminal-result.js';
import { relocateReviewArtifactComments } from '../review-publication/validate-comments.js';
import type { InheritedAcceptanceCandidate } from '../run-completion/inherited-acceptance.js';
import { selectsRecipeEvidence } from '../run-completion/no-rerun-evidence.js';
import { verifyRunOutputReview } from '../run-completion/output.js';
import {
  assertPublicationTextSafe,
  PublicationSecretError,
} from '../run-completion/publication-secrets.js';
import {
  computeReadyGatePackageHash,
  readReadyGatePreparedPackage,
  verifyReadyGateSelectedEvidenceFiles,
} from '../run-completion/ready-gate-package.js';
import {
  qualifyRetainedRunMetadata,
  retainedRunArtifactManifest,
  retainedRunTaskDirectory,
} from '../run-completion/retained-artifacts.js';
import {
  readRunProgress,
  runDecisionWaitingStatus,
  type RunProgressObservation,
} from '../runners/run-progress.js';
import { getRun, updateRun } from '../runs/store.js';
import {
  type AcceptanceStatusRead,
  readAcceptanceStatusForDisplay,
  readHandoffAcceptanceCriteria,
} from '../tasks/acceptance-status.js';
import { isNoCodeTerminalDisposition } from '../tasks/worker-signals.js';
import {
  readFrozenWorkerTerminalContractForRun,
  validateDeterministicChecksForRun,
} from '../tasks/worker-terminal-contract.js';

import { assessRecordedAcceptance } from './acceptance-proof.js';
import { reasonsBlockedWorkerOwes } from './blocked-output-reasons.js';
import { baseMergeConflictMessage } from './branch-freshness.js';
import { readVisualReviewPolicy } from './claim-reviews.js';
import { heldGateCheckout, readGateDeterministicChecks } from './deterministic-gate-read.js';
import { readReviewInputSnapshot } from './diff-artifacts.js';
import {
  APPROVE_PUBLISH_EVIDENCE_REFRESH_ACTION,
  APPROVE_PUBLISH_SNAPSHOT_UNAVAILABLE_ACTION,
  APPROVE_PUBLISH_UNRESOLVED_ACTION,
  assertPublicationReviewPolicySatisfied,
  buildEvidenceRefreshAction,
  buildUnavailableSnapshotAction,
  codeReviewCertifiesPackage,
  publicationReviewBlockingReason,
  publicationReviewMatchesPreparedPackage,
} from './gate-policy.js';
import { requiresPublicationApproval } from './publication-policy.js';
import {
  assertRecordedEvidenceRevision,
  readFrozenPublicationRecipeSources,
  readFrozenRecordedEvidenceSources,
  readGateRecordedEvidenceSources,
} from './recorded-evidence-sources.js';
import {
  readReviewArtifacts,
  reviewCommitFromMarkdown,
  reviewRecommendationFromMarkdown,
} from './review-artifacts.js';
import { projectClaimFindingSettlements } from './review-finding-settlements.js';
import { runSupersededSince } from './run-generation.js';
import { readTaskArtifactText } from './task-artifacts.js';
import { visualRepairEvidenceReasons } from './visual-repair.js';

// Tests mock the inherited-acceptance module.
const loadInheritedAcceptance = lazyImport(
  () => import('../run-completion/inherited-acceptance.js'),
);

interface GateAcceptanceOptions {
  allowMissingLedger?: true;
}

export interface GatePrerequisiteReaders {
  deterministic(run: Run): Promise<DeterministicChecklistCheck[] | void>;
  /** The checkout a refused deterministic read may repeat from; null refuses the repeat. */
  heldCheckout(run: Run, generation: number): Promise<string | null>;
  acceptance(run: Run, options?: GateAcceptanceOptions): Promise<GateAcceptanceRead>;
  progress(run: Run): Promise<RunProgressObservation>;
  qaCompletion(run: Run): ReturnType<typeof assertQaCompletion>;
  /** Retained ADR-062 inputs, bound to the publication or output inventory. */
  recordedEvidence?: (
    run: Run,
    preparedPackage: ReadyGatePrPackage | null,
    qa?: Awaited<ReturnType<typeof assertQaCompletion>>,
    headSha?: string,
  ) => Promise<RecordedEvidencePackageInput[]>;
  reviewResult(run: Run, relativePath: string): Promise<string | undefined>;
  selectedEvidence(run: Run, preparedPackage: ReadyGatePrPackage): Promise<void>;
  /** Publication's secret scan over the package's text and frozen evidence (ADR-065 Amendment 9). */
  publicationSecrets(run: Run, preparedPackage: ReadyGatePrPackage): Promise<void>;
  reviewDocument(run: Run): Promise<boolean>;
  reviewedInputsAwaitingReview: typeof reviewedInputsAwaitingReview;
}

export interface GateAcceptanceRead extends AcceptanceStatusRead {
  /** Refusals from the existing completion guard, never a display-count verdict. */
  issues: readonly string[];
  inheritedSource?: InheritedAcceptanceCandidate;
  /** Qualified original rows alongside independent fresh child obligations. */
  inheritedOriginals?: import('../run-completion/inherited-acceptance.js').InheritedAcceptanceSource;
}

const require = createRequire(import.meta.url);
const { acceptanceContractIssues } =
  require('@farmslot/agent-runtime/scripts/acceptance-ledger.cjs') as {
    acceptanceContractIssues(
      taskDir: string,
      options: { allowWeak: boolean; deferClaimVerdicts?: boolean; requireFresh?: boolean },
    ): string[];
  };

/**
 * A scripted command run has no worker to record verdicts; its command result is its whole proof
 * (ADR-043 Amendment 2). A no-recipe trial's worker has no recipe tooling to record them with.
 */
const recordsNoAcceptanceVerdicts = (run: Run) =>
  isArtifactOnlyScriptedCommandRun(run) || selectsNoRecipes(run.engineState?.evalExperiment);

export async function readGateAcceptance(
  run: Run,
  options?: GateAcceptanceOptions,
): Promise<GateAcceptanceRead> {
  if (recordsNoAcceptanceVerdicts(run)) return { criteria: [], ledger: null, issues: [] };
  const expected = ticketCriteriaAsRegistered(
    run.ticketData?.acceptanceCriteria ?? [],
    run.acceptanceRegistration,
  );
  const pending = run.acceptanceRegistration?.units.filter(({ result }) => !result) ?? [];
  if (pending.length)
    return {
      criteria: expected,
      ledger: null,
      issues: pending.map(
        ({ id, error }) => `Acceptance derivation ${id} is pending${error ? `: ${error}` : ''}`,
      ),
    };
  if (!run.taskFile)
    return {
      criteria: [],
      ledger: null,
      issues: [],
      error: 'Task registration is missing',
    };
  try {
    const inheritedSource = run.parentRunId
      ? await loadInheritedAcceptance().then(({ readInheritedAcceptanceSource }) =>
          readInheritedAcceptanceSource(run),
        )
      : null;
    if (inheritedSource && acceptanceCriteriaMatch(expected, inheritedSource.acceptance.criteria)) {
      const taskDir = await retainedRunTaskDirectory(run);
      await qualifyRetainedRunMetadata(run);
      const registered = await readHandoffAcceptanceCriteria(ORCHESTRATOR_LOCALITY, taskDir);
      const acceptance = inheritedSource.acceptance;
      if (
        (expected.length && !acceptanceCriteriaMatch(expected, registered)) ||
        !acceptanceCriteriaMatch(registered, acceptance.criteria)
      )
        throw new Error('Parent acceptance criteria differ from the follow-up task');
      return { ...acceptance, inheritedSource };
    }
    if (run.reviewWorkspace) {
      // Completion captures and validates this package before the gate opens.
      // Refresh and publication own live rereads; readiness must not recopy it.
      const result = run.reviewResult;
      return {
        criteria: [],
        ledger: null,
        issues: [],
        ...(!result ? { error: 'Workspace review completion is unavailable' } : {}),
      };
    }
    const taskDir = await retainedRunTaskDirectory(run);
    await qualifyRetainedRunMetadata(run);
    const acceptance = await readAcceptanceStatusForDisplay(ORCHESTRATOR_LOCALITY, taskDir);
    if (acceptance.error) return { ...acceptance, issues: [] };
    if (
      (expected.length || run.acceptanceRegistration) &&
      !acceptanceCriteriaMatch(expected, acceptance.criteria)
    )
      return {
        ...acceptance,
        issues: [],
        error: 'Original acceptance registration is missing or changed',
      };
    if (
      expected.some((criterion) => {
        const row = acceptance.ledger?.criteria.find(({ id }) => id === criterion.id);
        return row && criterion.proofMode && row.proofMode !== criterion.proofMode;
      })
    )
      return {
        ...acceptance,
        issues: [],
        error: 'Acceptance proof mode differs from the registered obligation',
      };
    if (!acceptance.criteria.length) return { ...acceptance, issues: [] };
    const contractText = await readFrozenWorkerTerminalContractForRun({
      ...run,
      taskFile: path.join(taskDir, path.basename(run.taskFile)),
    });
    const contract: unknown = contractText ? JSON.parse(contractText) : null;
    if (options?.allowMissingLedger && !acceptance.ledger) return { ...acceptance, issues: [] };
    const ledgerOptions = {
      allowWeak:
        isRecord(contract) &&
        isRecord(contract.acceptance) &&
        contract.acceptance.allowWeak === true,
      deferClaimVerdicts: true,
      requireFresh:
        isRecord(contract) &&
        isRecord(contract.acceptance) &&
        contract.acceptance.requireFresh === true,
    };
    return {
      ...acceptance,
      issues: acceptanceContractIssues(taskDir, ledgerOptions),
      ...(inheritedSource ? { inheritedOriginals: inheritedSource } : {}),
    };
  } catch (error) {
    // Unreadable authority is an explicit refusal; it never erases the task's ACs.
    return {
      criteria: [],
      ledger: null,
      issues: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Preserve the prerequisite consumer's canonical input array. */
function capturedOutputReviewDecision(run: Run): RunDecision | undefined {
  return run.decisions
    .slice()
    .reverse()
    .find((candidate) => candidate.payload?.kind === 'output-review');
}

export async function readGateRecordedEvidence(
  run: Run,
  preparedPackage: ReadyGatePrPackage | null,
  qa?: Awaited<ReturnType<typeof assertQaCompletion>>,
  headSha?: string,
): Promise<RecordedEvidencePackageInput[]> {
  if (!preparedPackage && run.flowType === 'pr-complete') {
    const inventory = await retainedRunArtifactManifest(run);
    const sources = await readFrozenPublicationRecipeSources(
      run,
      inventory,
      [],
      run.artifactBundle,
      headSha,
    );
    if (run.acceptanceContractVersion === 1) {
      if (!headSha) throw new Error('PR completion pushed head is unavailable');
      assertRecordedEvidenceRevision(sources, { headSha });
    }
    return sources.map(({ input }) => input);
  }
  if (preparedPackage || !completesWithoutPublication(run))
    return (await readGateRecordedEvidenceSources(run, preparedPackage)).map(({ input }) => input);
  if (completesWithoutPublication(run) && !runOutputReviewEnabled(run)) {
    const output = run.output;
    if (!output || output.captureError)
      throw new Error(
        output?.captureError ?? 'A captured output is required. Refresh the artifact mirror.',
      );
    return (
      await readFrozenPublicationRecipeSources(
        run,
        output.artifactManifest,
        [],
        output.artifactBundle,
      )
    ).map(({ input }) => input);
  }
  const decision = capturedOutputReviewDecision(run);
  if (!decision)
    throw new Error('A captured output review is required. Refresh the artifact mirror.');
  const captured = await verifyRunOutputReview(run.id, decision.id, true);
  const inventory = qa
    ? captured.output!.artifactManifest.filter((file) =>
        qa.packages.some((selected) => file.path.startsWith(`artifacts/${selected.path}/`)),
      )
    : captured.output!.artifactManifest;
  if (qa && !inventory.length)
    throw new Error(
      'A required QA case is absent from the captured output. Refresh the artifact mirror.',
    );
  // QA selects its own cases below. Other output reviews read the worker's selected
  // attempt, as a publication gate does, never the failing baseline it also retains.
  const sources = qa
    ? await readFrozenRecordedEvidenceSources(
        captured,
        inventory,
        [],
        captured.output?.artifactBundle,
      )
    : await readFrozenPublicationRecipeSources(
        captured,
        inventory,
        [],
        captured.output?.artifactBundle,
      );
  let applicable = sources;
  if (run.flowType === 'qa') {
    // QA owns case selection and revision checks. Retained failed attempts are
    // inspectable history, not additional cases that this execution must pass.
    if (!qa) throw new Error('Current QA case validation is unavailable.');
    applicable = qa.packages.map((selected) => {
      const source = sources.find(
        ({ artifactPrefix }) => artifactPrefix === `artifacts/${selected.path}/`,
      );
      if (!source || digestRecipeDocument(source.input.recipe) !== selected.digest)
        throw new Error(
          'A required QA case is absent or different in the captured output. Refresh the artifact mirror.',
        );
      return source;
    });
  }
  // The reader and QA validation await I/O. Keep the same captured decision and
  // bytes authoritative through their completion, including refresh races.
  const current = await verifyRunOutputReview(run.id, decision.id, true);
  if (current.output?.manifestDigest !== captured.output?.manifestDigest)
    throw new Error('Output review changed while evidence was being checked.');
  return applicable.map(({ input }) => input);
}

const readers: GatePrerequisiteReaders = {
  reviewedInputsAwaitingReview,
  deterministic: validateDeterministicChecksForRun,
  heldCheckout: heldGateCheckout,
  acceptance: readGateAcceptance,
  progress: readRunProgress,
  qaCompletion: (run) => assertQaCompletion(run, { retained: true }),
  recordedEvidence: readGateRecordedEvidence,
  reviewDocument: async (run) => {
    if (run.reviewWorkspace) return Boolean(run.reviewResult);
    const taskDir = await retainedRunTaskDirectory(run);
    await qualifyRetainedRunMetadata(run);
    const [review, input] = await Promise.all([
      readReviewArtifacts(run.id, run.artifactBundle),
      readReviewInputSnapshot(path.join(taskDir, path.basename(run.taskFile ?? 'TASK.md'))),
    ]);
    const snapshot = input.snapshot;
    await relocateReviewArtifactComments(run, review, snapshot);
    return (
      review.hasReview &&
      Boolean(snapshot?.headSha) &&
      snapshot?.source !== 'unavailable' &&
      reviewCommitFromMarkdown(review.reviewMd) === snapshot?.headSha &&
      reviewRecommendationFromMarkdown(review.reviewMd) !== null
    );
  },
  reviewResult: (run, relativePath) =>
    readTaskArtifactText(run, relativePath.slice('artifacts/'.length)),
  selectedEvidence: (run, preparedPackage) =>
    verifyReadyGateSelectedEvidenceFiles(
      run,
      preparedPackage,
      preparedPackage.selectedEvidenceKeys ?? [],
    ),
  publicationSecrets: async (run, preparedPackage) => {
    // Keyed by the package's content, not its stored hash field.
    const identity = computeReadyGatePackageHash(preparedPackage);
    const known = publicationSecretVerdicts.get(identity);
    if (known) throw known;
    if (known === null) return;
    try {
      await scanPackageForPublicationSecrets(run, preparedPackage);
      rememberPublicationSecretVerdict(identity, null);
    } catch (error) {
      if (error instanceof PublicationSecretError)
        rememberPublicationSecretVerdict(identity, error);
      throw error;
    }
  },
};

// The scan is seconds of detector work on a worker thread, and readiness is
// evaluated on every presentation and resolve. The package content (its draft, evidence
// digests, selection and bundle) covers every scanned input, so a verdict, a refusal
// included, holds for that content.
const publicationSecretVerdicts = new Map<string, PublicationSecretError | null>();
const MAX_PUBLICATION_SECRET_VERDICTS = 128;

function rememberPublicationSecretVerdict(
  identity: string,
  verdict: PublicationSecretError | null,
): void {
  publicationSecretVerdicts.set(identity, verdict);
  if (publicationSecretVerdicts.size <= MAX_PUBLICATION_SECRET_VERDICTS) return;
  const oldest = publicationSecretVerdicts.keys().next();
  if (!oldest.done) publicationSecretVerdicts.delete(oldest.value);
}

/** Publication's own scans of what this package publishes, its completed pairs included. */
async function scanPackageForPublicationSecrets(
  run: Run,
  preparedPackage: ReadyGatePrPackage,
): Promise<void> {
  await assertPublicationTextSafe(preparedPackage.draftTitle, preparedPackage.draftBody);
  const inventory = preparedPackage.evidenceManifest ?? [];
  const selected = preparedPackage.selectedEvidenceKeys ?? [];
  if (!inventory.length && !selected.length) return;
  const { readFrozenPublicationManifest, scanFrozenPublicationEvidence } =
    await import('../run-completion/recorded-publication-evidence.js');
  const { expandEvidenceSelectionForManifest } =
    await import('../run-completion/publication-artifacts.js');
  // Publication uploads both halves of a half-selected before/after or video pair.
  const manifest = await readFrozenPublicationManifest(
    run,
    inventory,
    preparedPackage.artifactBundle,
  );
  await scanFrozenPublicationEvidence(
    run,
    inventory,
    expandEvidenceSelectionForManifest(manifest, selected) ?? selected,
    preparedPackage.artifactBundle,
    preparedPackage.headSha,
    preparedPackage.reviewSnapshot,
  );
}

/** Validate reviewer artifacts, including the original verdict an accepted fix extends. */
export async function reviewsWithValidResults(
  run: Run,
  readReviewResult: GatePrerequisiteReaders['reviewResult'] = readers.reviewResult,
): Promise<ReviewStatus[]> {
  const valid: ReviewStatus[] = [];
  for (const review of qualifyingTerminalReviewInputs(
    run.engineState?.publishGate?.reviews ?? [],
  )) {
    const input = acceptedReviewFixPredecessor(review) ?? review;
    const reviewRound = reviewAttemptPolicyRound(run, review, input === review ? undefined : input);
    const artifact = reviewResultArtifactPath(input);
    const raw = artifact ? await readReviewResult(run, artifact) : undefined;
    if (raw) {
      const result = parseStructuredReviewFeedback(
        raw,
        artifact!,
        await loadReviewApprovalPolicy(run.project),
        undefined,
        reviewRound,
      );
      if (result.incomplete) continue;
      if (result.verdict === input.verdict) valid.push(review);
      else if (
        input.verdict === 'issues' &&
        result.verdict === 'pass' &&
        reviewPolicyFindings(result.issues, reviewRound).advisoriesOnly
      ) {
        // Re-read old mapper output from its exact artifact. Keep the original
        // artifact and earlier attempts; the current projection follows policy.
        if (input !== review) valid.push(review);
        else
          valid.push({
            ...review,
            verdict: 'pass',
            unresolvedCount: 0,
            issues: result.issues,
            recoveryContinuationPending: false,
            maxRetriesExhausted: false,
            ...(review.attempts?.length
              ? {
                  attempts: review.attempts.map((attempt) =>
                    attempt === reviewResultAttempt(review)
                      ? { ...attempt, verdict: 'pass', unresolvedCount: 0, issues: result.issues }
                      : attempt,
                  ),
                }
              : {}),
          });
      }
    }
  }
  return valid;
}

/** Only artifact-validated rows can replace recorded policy projections. */
export function applyValidatedReviewResults(
  reviews: ReviewStatus[],
  validated: ReviewStatus[],
): ReviewStatus[] {
  const byId = new Map(validated.map((review) => [review.id, review]));
  return reviews.map((review) => byId.get(review.id) ?? review);
}

/**
 * Checked current-package findings after at least one valid review and no running work.
 * The configured count is overridable; every completed current-package result and every
 * open finding must remain verifiable (ADR-065 Amendment 8).
 */
async function acceptableHeadFindings(
  run: Run,
  preparedPackage: ReadyGatePrPackage,
  validInputs: ReviewStatus[],
  source: Pick<GatePrerequisiteReaders, 'reviewResult'>,
): Promise<GateReviewFinding[] | undefined> {
  const reviews = run.engineState?.publishGate?.reviews ?? [];
  const validIds = new Set(validInputs.map(({ id }) => id));
  if (
    reviews.some(
      (review) =>
        (review.verdict === 'pass' || review.verdict === 'issues') &&
        publicationReviewMatchesPreparedPackage(review, preparedPackage) &&
        !validIds.has(review.id),
    ) ||
    // The override accepts findings a reviewer recorded on this head; a gateway-accepted
    // fix has none, since no reviewer saw it.
    validInputs.filter(
      (review) =>
        !reviewEndsWithAcceptedFix(review) &&
        publicationReviewMatchesPreparedPackage(review, preparedPackage),
    ).length === 0 ||
    reviewFixInProgress(run) ||
    reviews.some((review) => review.verdict === 'pending')
  )
    return undefined;
  const findings: GateReviewFinding[] = [];
  const seen = new Set<string>();
  for (const { review, entry, findings: count, head } of reviewFindingEntries(reviews)) {
    if (head !== preparedPackage.headSha) continue;
    const artifact = reviewResultArtifactPath(
      entry === review ? review : { artifactPaths: entry.artifactPaths },
    );
    const raw = artifact ? await source.reviewResult(run, artifact) : undefined;
    const result = raw
      ? parseStructuredReviewFeedback(
          raw,
          artifact!,
          await loadReviewApprovalPolicy(run.project),
          undefined,
          reviewAttemptPolicyRound(run, review, entry === review ? undefined : entry),
        )
      : undefined;
    if (!result || result.incomplete || result.verdict !== 'issues' || result.issues.length < count)
      return undefined;
    for (const issue of result.issues) {
      if (reviewFindingIsSettled(review, entry, issue)) continue;
      const key = JSON.stringify([review.id, issue.file, issue.line ?? null, issue.description]);
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push({ reviewId: review.id, ...issue });
    }
  }
  return findings;
}

/** Compose owner validators; absent validation is a refusal, never a success. */
export async function collectRunGateReadiness(
  ...params: Parameters<typeof collectRunGateAssessment>
): Promise<RunGateReadiness> {
  return (await collectRunGateAssessment(...params)).readiness;
}

/**
 * Readiness plus the gate's projected ledger: receipts, authorized overrides and
 * satisfied `review` claims over the engine rows (ADR-062 Amendment 18). Absent when
 * no evidence assessment ran.
 */
export async function collectRunGateAssessment(
  run: Run,
  preparedPackage: ReadyGatePrPackage | null,
  overrides: Partial<GatePrerequisiteReaders> = {},
  phase: 'publication' | 'post-publication' = 'publication',
): Promise<{
  readiness: RunGateReadiness;
  acceptance?: AcceptanceStatusLedger;
  reviews?: ReviewStatus[];
  reviewPolicyRepairs?: ReviewStatus[];
  deterministicChecks?: DeterministicChecklistCheck[];
}> {
  const recordedReviews = run.engineState?.publishGate?.reviews ?? [];
  // Receipt-derived decorations are display data, never imported authority.
  if (run.engineState?.publishGate?.reviews?.some((review) => review.settledFindings?.length))
    run = {
      ...run,
      engineState: {
        ...run.engineState,
        publishGate: {
          ...run.engineState.publishGate,
          reviews: run.engineState.publishGate.reviews.map(
            ({ settledFindings: _settled, ...review }) => review,
          ),
        },
      },
    };
  const publicationFulfilled =
    phase === 'post-publication' && Boolean(run.engineState?.publishGate?.humanPublicationAdoption);
  if (phase === 'post-publication' && !publicationFulfilled)
    throw new Error('Post-publication readiness requires a durable human publication receipt');
  const generation = run.engineState?.generation ?? 0;
  const acceptanceRevision = run.acceptanceRegistration?.revision ?? 0;
  const acceptanceContractRevision = run.acceptanceExecutionContract?.revision ?? 0;
  const ticketRefreshRevision = run.ticketRefreshes?.length ?? 0;
  const outputDigest = completesWithoutPublication(run) ? run.output?.manifestDigest : undefined;
  const outputDecision = outputDigest ? capturedOutputReviewDecision(run) : undefined;
  const source = { ...readers, ...overrides };
  const reasons: RunGatePrerequisiteReason[] = [];
  const retainedPackageHash = run.engineState?.publishGate?.packageHash;
  if (!publicationFulfilled && !preparedPackage && retainedPackageHash) {
    try {
      const retained = await readReadyGatePreparedPackage(run);
      if (
        retained?.id !== run.engineState?.publishGate?.packageId ||
        retained?.packageHash !== retainedPackageHash
      )
        throw new Error('The retained package differs from the current gate identity.');
      preparedPackage = retained;
    } catch (error) {
      reasons.push({
        code: 'evidence-validation-unavailable',
        prerequisite: 'evidence',
        actionId: 'hold',
        message: `The retained gate package could not be read: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
  // Read once, before deriving blockers, so legacy minor-only ISSUES rows use
  // the same exact-round policy as fresh completion and publication validation.
  let validInputs =
    !publicationFulfilled && preparedPackage
      ? await reviewsWithValidResults(run, source.reviewResult)
      : [];
  const reviewPolicyRepairs = validInputs.filter(
    (review) =>
      review.verdict === 'pass' &&
      recordedReviews.some(
        (recorded) => recorded.id === review.id && recorded.verdict === 'issues',
      ),
  );
  if (validInputs.length)
    run = {
      ...run,
      engineState: {
        ...run.engineState,
        publishGate: {
          ...run.engineState?.publishGate,
          reviews: applyValidatedReviewResults(
            run.engineState?.publishGate?.reviews ?? [],
            validInputs,
          ),
        },
      },
    };
  const reviewBlock =
    !publicationFulfilled &&
    (preparedPackage || requiresPublicationApproval(run)) &&
    publicationReviewBlockingReason(run, preparedPackage);
  let reviewFixReason: RunGatePrerequisiteReason | undefined;
  if (reviewBlock) {
    // With the review rounds spent no fix can run: say so, and point at Hold as the
    // budget-bound reasons below do.
    const spent = (await runReviewRoundBudget(run)).remaining === 0;
    reviewFixReason = {
      code: 'review-fix-required',
      prerequisite: 'review',
      message: spent ? reasonWithoutRemedy(reviewBlock, true) : reviewBlock,
      actionId: spent ? 'hold' : 'continue-review-fix',
    };
    reasons.push(reviewFixReason);
  }
  let findings: GateReviewFinding[] | undefined;
  const artifactRun = preparedPackage?.artifactBundle
    ? { ...run, artifactBundle: preparedPackage.artifactBundle }
    : run;
  if (run.flowType === 'review-pr') {
    let valid = false;
    try {
      valid = await source.reviewDocument(artifactRun);
    } catch {
      // Invalid completion must remain inspectable with the refusal below.
      valid = false;
    }
    if (!valid)
      reasons.push({
        code: 'review-document-missing',
        prerequisite: 'review',
        message: 'The required reviewer result is missing or invalid.',
        actionId: 'dismiss',
      });
  }
  const { checks: deterministicChecks, reasons: deterministicReasons } =
    await readGateDeterministicChecks(
      run,
      phase,
      () => source.deterministic(artifactRun),
      () => source.heldCheckout(artifactRun, generation),
    );
  reasons.push(...deterministicReasons);
  // A clean no-change result is adjudicated from its report. There is no fix
  // package or new acceptance claim to prove when the worker recorded no ledger.
  const cleanNoChange =
    !preparedPackage &&
    isNoCodeTerminalDisposition(run.metrics.disposition) &&
    deterministicChecks?.some(
      (check) => check.reference === 'ci.local_check' && check.status === 'missing',
    );
  let projected: AcceptanceStatusLedger | undefined;
  let acceptance = await source.acceptance(
    artifactRun,
    cleanNoChange ? { allowMissingLedger: true } : undefined,
  );
  if (acceptance.error) {
    reasons.push({
      code: 'acceptance-unreadable',
      prerequisite: 'acceptance',
      // The reader's own words name what failed (a changed registration, an
      // invalid ledger, an unretained bundle); without them the hold says only
      // that something is unreadable and an operator cannot act on it.
      message: `The registered acceptance criteria or their verdicts could not be read: ${acceptance.error}`,
      actionId: 'hold',
    });
  } else if (acceptance.issues.length) {
    reasons.push({
      code: 'acceptance-incomplete',
      prerequisite: 'acceptance',
      message: 'The registered acceptance criteria have missing or disallowed verdicts.',
      actionId: 'hold',
    });
  }

  const hasSelectedMedia = selectsRecipeEvidence(preparedPackage);
  const qaOutput = run.flowType === 'qa' && completesWithoutPublication(run) && !preparedPackage;
  if (
    !publicationFulfilled &&
    run.flowType !== 'pr-complete' &&
    (acceptance.criteria.length || hasSelectedMedia) &&
    !(cleanNoChange && !acceptance.ledger)
  ) {
    if (!source.recordedEvidence) {
      reasons.push({
        code: 'evidence-validation-unavailable',
        prerequisite: 'evidence',
        message: 'Recorded evidence validation is unavailable for this execution.',
        actionId: 'hold',
      });
    } else {
      try {
        const qa = qaOutput ? await source.qaCompletion(artifactRun) : undefined;
        const evidenceRun = acceptance.inheritedSource?.run ?? run;
        const evidencePackage = acceptance.inheritedSource?.prPackage ?? preparedPackage;
        const inputs = await source.recordedEvidence(evidenceRun, evidencePackage, qa);
        if (!acceptance.inheritedSource && preparedPackage?.headSha) {
          const projection = projectClaimFindingSettlements(
            run,
            inputs.map((input) => ({ input })),
            preparedPackage.headSha,
            run.engineState?.publishGate?.reviews ?? [],
            new Set(validInputs.map((review) => review.id)),
          );
          run = {
            ...run,
            engineState: {
              ...run.engineState,
              publishGate: {
                ...run.engineState?.publishGate,
                reviews: projection.reviews,
              },
            },
          };
          const validIds = new Set(validInputs.map((review) => review.id));
          validInputs = projection.reviews.filter((review) => validIds.has(review.id));
          if (reviewFixReason) {
            const remaining = publicationReviewBlockingReason(run, preparedPackage);
            if (!remaining) {
              reasons.splice(reasons.indexOf(reviewFixReason), 1);
              reviewFixReason = undefined;
            } else
              reviewFixReason.message =
                reviewFixReason.actionId === 'hold'
                  ? reasonWithoutRemedy(remaining, true)
                  : remaining;
          }
        }
        const visualPolicy = await readVisualReviewPolicy(evidenceRun);
        const assessed = assessRecordedAcceptance({
          run: evidenceRun,
          evidencePackage,
          acceptance,
          inputs,
          visualPolicy,
          qaOutput,
          outputReview:
            !qaOutput &&
            !preparedPackage &&
            !acceptance.inheritedSource &&
            runOutputReviewEnabled(run),
          reviewBinding: acceptance.inheritedSource ? 'approved' : 'captured',
          claimOverrideReceiptIds:
            evidencePackage?.claimOverrideReceiptIds ??
            (outputDecision?.payload?.kind === 'output-review'
              ? outputDecision.payload.claimOverrideReceiptIds
              : undefined),
          visualJudgmentReceiptIds:
            evidencePackage?.visualJudgmentReceiptIds ??
            (outputDecision?.payload?.kind === 'output-review'
              ? outputDecision.payload.visualJudgmentReceiptIds
              : undefined),
          // Inherited proof uses the approved parent package and its recorded reviews.
          codeReviewCertified: acceptance.inheritedSource
            ? codeReviewCertifiesPackage(evidenceRun, evidencePackage)
            : codeReviewCertifiesPackage(run, preparedPackage, validInputs),
        });
        acceptance = assessed.acceptance;
        // An inherited ledger names the parent's execution; the payload keeps its own.
        projected = acceptance.inheritedSource ? undefined : (acceptance.ledger ?? undefined);
        reasons.push(
          ...assessed.reasons,
          ...visualRepairEvidenceReasons(evidenceRun, inputs, evidencePackage),
        );
      } catch (error) {
        // An unreadable frozen closure remains an explicit refusal. A self-blocked
        // eval output selected no recipe attempt; that absence is its outcome.
        if (
          !(
            error instanceof RecordedEvidenceReadError &&
            error.code === 'evidence-selection-missing' &&
            isSelfBlockedEvalOutput(run)
          )
        )
          reasons.push({
            code: 'evidence-validation-unavailable',
            prerequisite: 'evidence',
            message: `The selected frozen evidence package could not be read or validated: ${error instanceof Error ? error.message : String(error)}`,
            actionId: 'hold',
          });
      }
    }
  }
  if (!publicationFulfilled && preparedPackage) {
    try {
      await source.selectedEvidence(run, preparedPackage);
    } catch {
      reasons.push({
        code: 'evidence-selection-invalid',
        prerequisite: 'evidence',
        message: 'The selected evidence bytes no longer match this gate package.',
        actionId: 'hold',
      });
    }
    // Publication refuses a package carrying secret values, so the gate must not
    // offer to approve one. The message names fingerprints only.
    try {
      await source.publicationSecrets(run, preparedPackage);
    } catch (error) {
      reasons.push(
        error instanceof PublicationSecretError
          ? {
              code: 'publication-secret-values',
              prerequisite: 'evidence',
              message: error.message,
              actionId: 'hold',
            }
          : {
              code: 'evidence-validation-unavailable',
              prerequisite: 'evidence',
              message: `The publication secret scan could not read the frozen evidence: ${error instanceof Error ? error.message : String(error)}`,
              actionId: 'hold',
            },
      );
    }

    let recordedPolicySatisfied = false;
    try {
      assertPublicationReviewPolicySatisfied(run, preparedPackage);
      recordedPolicySatisfied = true;
    } catch {
      recordedPolicySatisfied = false;
    }
    const validReviews = qualifyingPassingReviews(validInputs);
    const policy = preparedPackage.reviewPolicy ?? {
      minimumReviews: 1,
      requestedBy: 'dispatch' as const,
    };
    const budget = await runReviewRoundBudget(run);
    const nextStep =
      budget.remaining !== 0
        ? 'Request reviews for the current head and package.'
        : reviewBudgetExtensionRefusal(run)
          ? budget.diagnosis!
          : `Review budget ${budget.used}/${budget.limit} is exhausted. Ask the lead for a scoped extension, then use farmslot run extend-review-budget ${run.id} and request current-head reviews.`;
    const allowedReviewOverrides: string[] = [];
    findings = await acceptableHeadFindings(run, preparedPackage, validInputs, source);
    if (findings) {
      if (reviewFixReason)
        reviewFixReason.allowedReviewOverrides = [APPROVE_PUBLISH_UNRESOLVED_ACTION];
      allowedReviewOverrides.push(APPROVE_PUBLISH_UNRESOLVED_ACTION);
    }
    if (buildEvidenceRefreshAction(validReviews, preparedPackage))
      allowedReviewOverrides.push(APPROVE_PUBLISH_EVIDENCE_REFRESH_ACTION);
    if (buildUnavailableSnapshotAction(validReviews, preparedPackage, policy))
      allowedReviewOverrides.push(APPROVE_PUBLISH_SNAPSHOT_UNAVAILABLE_ACTION);
    if (await source.reviewedInputsAwaitingReview(run)) {
      reasons.push({
        code: 'review-inputs-awaiting-review',
        prerequisite: 'lifecycle',
        message: `Source or evidence changed after review and has not been reviewed at the current head. ${nextStep}`,
        actionId: budget.remaining === 0 ? 'hold' : 'request-review',
      });
    }
    try {
      assertPublicationReviewPolicySatisfied(
        {
          ...run,
          engineState: {
            ...run.engineState,
            publishGate: { ...run.engineState?.publishGate, reviews: validReviews },
          },
        },
        preparedPackage,
      );
    } catch {
      reasons.push({
        code: recordedPolicySatisfied ? 'review-result-invalid' : 'review-result-required',
        prerequisite: 'review',
        message: `Required current-head reviews need valid structured result artifacts for this package. ${nextStep}`,
        actionId: budget.remaining === 0 ? 'hold' : 'request-review',
        allowedReviewOverrides,
      });
    }
  }
  const progress = await source.progress(run);
  let outputInvalidated = false;
  if (outputDigest && outputDecision) {
    try {
      const current = await verifyRunOutputReview(run.id, outputDecision.id, true);
      outputInvalidated =
        current.output?.manifestDigest !== outputDigest ||
        current.taskFile !== run.taskFile ||
        (current.engineState?.generation ?? 0) !== generation ||
        isTerminalRunStatus(current.status) ||
        current.status === 'paused';
    } catch {
      // Failed recapture preserves the digest but retires its decision. The
      // owning snapshot verifier must refuse it before completion can advance.
      outputInvalidated = true;
    }
  } else if (outputDigest) {
    const current = getRun(run.id);
    outputInvalidated =
      current?.output?.manifestDigest !== outputDigest || Boolean(current?.output?.captureError);
  }
  if (
    isTerminalRunStatus(run.status) ||
    run.status === 'paused' ||
    (run.engineState?.generation ?? 0) !== generation ||
    outputInvalidated ||
    (getRun(run.id) ?? run).acceptanceRegistration?.revision !==
      (acceptanceRevision || undefined) ||
    (getRun(run.id) ?? run).acceptanceExecutionContract?.revision !==
      (acceptanceContractRevision || undefined) ||
    ((getRun(run.id) ?? run).ticketRefreshes?.length ?? 0) !== ticketRefreshRevision ||
    run.engineState?.publishGate?.packageHash !== retainedPackageHash
  )
    reasons.push({
      code: 'run-gate-superseded',
      prerequisite: 'lifecycle',
      message: 'The run no longer owns this gate evaluation.',
      actionId: 'hold',
    });
  if (progress.kind === 'making-progress')
    reasons.push({
      code: 'run-work-progressing',
      prerequisite: 'lifecycle',
      message: 'Run work is still progressing.',
      actionId: 'hold',
    });
  if (progress.kind === 'unproven' || progress.kind === 'awaiting-input')
    reasons.push({
      code: 'run-progress-unconfirmed',
      prerequisite: 'lifecycle',
      message: 'The current runner operation cannot be confirmed idle.',
      actionId: 'hold',
    });
  return {
    readiness: {
      state:
        progress.kind === 'making-progress' ? 'collecting' : reasons.length ? 'not-ready' : 'ready',
      identity: {
        runId: run.id,
        generation,
        headSha: preparedPackage?.headSha,
        ...(run.acceptanceContractVersion === 1
          ? {
              acceptanceRevision,
              acceptanceContractRevision,
            }
          : {}),
        packageHash: preparedPackage?.packageHash,
      },
      reasons,
      ...(findings
        ? {
            findings,
            findingsDigest: findingsDigest(findings),
          }
        : {}),
    },
    ...(deterministicChecks && isNoCodeTerminalDisposition(run.metrics.disposition)
      ? { deterministicChecks }
      : {}),
    ...(projected ? { acceptance: projected } : {}),
    ...(preparedPackage ? { reviews: run.engineState?.publishGate?.reviews } : {}),
    ...(reviewPolicyRepairs.length ? { reviewPolicyRepairs } : {}),
  };
}

/** Retain the action-filtered refusal so completion does not duplicate gate policy. */
export class RunGateNotReadyError extends GatewayMethodError {
  readonly workProgressingOnly: boolean;

  constructor(readiness: RunGateReadiness, reasons: RunGatePrerequisiteReason[]) {
    super(
      'RUN_GATE_NOT_READY',
      reasons.map((reason) => reason.message).join(' ') || 'Run work is still progressing.',
      {
        details: { readiness, reasons },
        userAction: 'Resolve the listed prerequisites, then refresh the gate.',
      },
    );
    this.workProgressingOnly =
      reasons.length > 0 && reasons.every((reason) => reason.code === 'run-work-progressing');
  }
}

/** A worker that blocked its artifact-only eval output proved nothing (ADR-030 Amendment 2). */
function isSelfBlockedEvalOutput(run: Run): boolean {
  return (
    Boolean(run.engineState?.evalExperiment) &&
    completesWithoutPublication(run) &&
    evalWorkerBlockedReason(run) !== undefined
  );
}

export async function assertRunGateReady(
  run: Run,
  preparedPackage: ReadyGatePrPackage | null,
  actionId?: string,
  /** The gate decision's payload: its recorded base conflict applies here as in its projection. */
  payload?: RunDecision['payload'],
): Promise<RunGateReadiness & { deterministicChecks?: DeterministicChecklistCheck[] }> {
  const assessed = await collectRunGateAssessment(run, preparedPackage);
  const readiness = withBaseMergeConflict(assessed.readiness, payload);
  // Artifact-only comparison/eval settlement and QA completion retain unresolved claims as output.
  // This defers only their verdict policy, never package or execution integrity.
  const outputCompletion =
    ((actionId === 'complete' && run.flowType === 'qa') ||
      ((actionId === 'complete' || actionId === 'finalize') &&
        (Boolean(run.engineState?.evalExperiment) || run.lane === 'comparison'))) &&
    completesWithoutPublication(run) &&
    !preparedPackage &&
    !readiness.identity.packageHash;
  // Its missing verdicts and proof, under every evidence policy, are the measured
  // outcome, not prerequisites.
  const blockedOutput = outputCompletion && isSelfBlockedEvalOutput(run);
  const unmet = gateReasonsForAction(readiness, actionId).filter(
    (reason) =>
      !(
        outputCompletion &&
        reason.code === 'evidence-policy-unsatisfied' &&
        reason.evidencePolicy === 'claim-verdict'
      ),
  );
  const reasons = blockedOutput ? await reasonsBlockedWorkerOwes(run, unmet) : unmet;
  if (
    reasons.length ||
    readiness.state === 'collecting' ||
    (actionId === APPROVE_PUBLISH_EVIDENCE_ATTESTED_ACTION &&
      !evidenceAttestationAvailable(readiness)) ||
    (actionId === APPROVE_PUBLISH_UNRESOLVED_ACTION && !acceptReviewFindingsAvailable(readiness))
  )
    throw new RunGateNotReadyError(readiness, reasons);
  return assessed.deterministicChecks
    ? { ...readiness, deterministicChecks: assessed.deterministicChecks }
    : readiness;
}

/** Accepted findings bind to the head's open findings at approval (ADR-065 Amendment 8). */
export function assertAcceptedFindingsCurrent(
  decision: Pick<RunDecision, 'resolvedAction' | 'publicationApproval'> | undefined,
  readiness: RunGateReadiness | void,
): void {
  if (decision?.resolvedAction !== APPROVE_PUBLISH_UNRESOLVED_ACTION) return;
  const accepted = decision.publicationApproval?.acceptedFindings;
  if (!accepted || !readiness || readiness.findingsDigest !== accepted.digest)
    throw new GatewayMethodError(
      'RUN_GATE_NOT_READY',
      'The accepted review findings no longer match the open findings at the package head.',
    );
}

/** Assertions may omit a projection; attestation consumers require the checked identity. */
export type GatePrerequisiteAssertion = (
  ...params: Parameters<typeof assertRunGateReady>
) => Promise<RunGateReadiness | void>;

/**
 * The gate's own freshness probe found the publication package's branch conflicting with its
 * publication base: the push would refuse with PUBLICATION_MERGE_CONFLICT after approval
 * (ba397e2c), so no advancing action is offered until the conflict is resolved and the package
 * refreshed. Gates without a publication package are left to their own checks.
 */
export function withBaseMergeConflict(
  readiness: RunGateReadiness,
  payload: RunDecision['payload'] | undefined,
): RunGateReadiness {
  if (payload?.kind !== 'ready' || !payload.prPackage || payload.mergeConflicts !== true)
    return readiness;
  return {
    ...readiness,
    state: readiness.state === 'ready' ? 'not-ready' : readiness.state,
    reasons: [
      ...readiness.reasons,
      {
        code: 'base-merge-conflict',
        prerequisite: 'lifecycle',
        actionId: 'hold',
        message: baseMergeConflictMessage({
          paths: payload.mergeConflictPaths ?? [],
          hint: payload.branchFreshnessHint,
        }),
      },
    ],
  };
}

/** A prerequisite remedy is actionable only when the same gate offers it. */
export function projectRunGateActions(
  definitions: DecisionAction[],
  assessed: RunGateReadiness,
  payload?: RunDecision['payload'],
): { actions: DecisionAction[]; readiness: RunGateReadiness } {
  const readiness = withBaseMergeConflict(assessed, payload);
  const actions = gateActionsForReadiness(definitions, readiness).map((action) =>
    action.id === APPROVE_PUBLISH_UNRESOLVED_ACTION &&
    evidenceAttestationAvailable(readiness, action.id)
      ? { ...action, ...COMBINED_FINDINGS_EVIDENCE_APPROVAL_ACTION }
      : action,
  );
  const offered = new Set(actions.map(({ id }) => id));
  return {
    actions,
    readiness: {
      ...readiness,
      reasons: readiness.reasons.map((reason) => {
        if (!reason.actionId || offered.has(reason.actionId)) return reason;
        const { actionId: _unavailable, ...blocker } = reason;
        return blocker;
      }),
    },
  };
}

/** Definitions remain on the existing decision so a later receipt can restore its actions. */
export function runGateDefinitionActions(decision: RunDecision): DecisionAction[] {
  const actions = Array.isArray(decision.context?.gateActions)
    ? (decision.context.gateActions as DecisionAction[])
    : decision.actions;
  return decision.type === 'engine_human_gate' &&
    decision.payload?.kind === 'ready' &&
    decision.payload.prPackage &&
    !decision.resolvedAt &&
    !actions.some((action) => action.id === APPROVE_PUBLISH_EVIDENCE_ATTESTED_ACTION)
    ? [...actions, { ...EVIDENCE_ATTESTATION_ACTION }]
    : actions;
}

/** Refresh the existing projection; it is never approval authority. */
export async function refreshRunGateReadiness(
  run: Run,
  overrides: Partial<GatePrerequisiteReaders> = {},
): Promise<Run> {
  const generation = run.engineState?.generation ?? 0;
  const reviewPolicyGate = run.engineState?.publishGate;
  const pending = run.decisions.filter(
    (decision) => !decision.resolvedAt && isPrerequisiteGatePayload(decision.payload),
  );
  if (!pending.length || runSupersededSince(run, generation) || isTerminalRunStatus(run.status))
    return run;
  const progress = await (overrides.progress ?? readRunProgress)(run);
  const policyRepairsByDecision = new Map<string, ReviewStatus[]>();
  const updates = await Promise.all(
    pending.map(async (decision) => {
      const payload = decision.payload!;
      const prepared = payload.kind === 'ready' ? (payload.prPackage ?? null) : null;
      const {
        readiness: assessment,
        acceptance,
        reviews,
        reviewPolicyRepairs,
      } = await collectRunGateAssessment(run, prepared, {
        ...overrides,
        progress: async () => progress,
      });
      if (reviewPolicyRepairs) policyRepairsByDecision.set(decision.id, reviewPolicyRepairs);
      const definitions = runGateDefinitionActions(decision);
      const { actions, readiness } = projectRunGateActions(definitions, assessment, payload);
      return {
        ...decision,
        actions,
        context: { ...decision.context, gateActions: definitions },
        // Claim decorations stay on the decision; verified policy repairs also update the ledger.
        payload: {
          ...payload,
          gateReadiness: readiness,
          ...(payload.kind === 'ready' && acceptance ? { acceptanceStatus: acceptance } : {}),
          ...(payload.kind === 'ready' && reviews ? { reviews } : {}),
        },
      } as RunDecision;
    }),
  );
  const current = getRun(run.id);
  if (runSupersededSince(current, generation) || isTerminalRunStatus(current!.status))
    return current ?? run;
  // A resolution or package refresh that landed during I/O wins.
  const applicable = updates.filter((update) => {
    const before = pending.find((decision) => decision.id === update.id)!;
    const now = current!.decisions.find((decision) => decision.id === update.id);
    return now && !now.resolvedAt && now.payload === before.payload;
  });
  if (!applicable.length) return current!;
  const policyRepairs = applicable.flatMap(
    (decision) => policyRepairsByDecision.get(decision.id) ?? [],
  );
  // Policy repair and the offered gate actions must reach the same stored run.
  // A reviewer or package writer that changed the ledger during artifact IO wins.
  if (policyRepairs.length && current!.engineState?.publishGate !== reviewPolicyGate)
    return current!;
  const engineState = policyRepairs.length
    ? {
        ...current!.engineState,
        publishGate: {
          ...current!.engineState?.publishGate,
          reviews: applyValidatedReviewResults(
            current!.engineState?.publishGate?.reviews ?? [],
            policyRepairs,
          ),
        },
      }
    : undefined;
  const decisions = current!.decisions.map(
    (decision) => applicable.find((update) => update.id === decision.id) ?? decision,
  );
  const gate = applicable.at(-1)!;
  const readiness = (gate.payload as { gateReadiness: RunGateReadiness }).gateReadiness;
  const status = runDecisionWaitingStatus(
    current!,
    progress,
    gate.type === 'engine_review_posting' ? 'review_posting' : 'human_gate',
    readiness,
  );
  return !engineState &&
    current!.status === status &&
    isDeepStrictEqual(current!.decisions, decisions)
    ? current!
    : updateRun(run.id, { status, decisions, ...(engineState ? { engineState } : {}) });
}
