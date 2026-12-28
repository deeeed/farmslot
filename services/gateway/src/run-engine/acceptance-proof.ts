import { isDeepStrictEqual } from 'node:util';

import {
  selectedRecipeClaims,
  validateRecordedEvidencePackage,
} from '@farmslot/adapter-sdk/evidence';
import {
  acceptanceRowExecution,
  isAuthorizedOverride,
  isRecord,
  type ProjectVisualClaimReviewPolicy,
  type ReadyGatePrPackage,
  type RecipeClaimEvidence,
  recipeExecutionSourceIssue,
  type RecordedEvidencePackageInput,
  type RecordedEvidenceState,
  type Run,
  type RunGatePrerequisiteReason,
} from '@farmslot/protocol';

import { inheritedAcceptanceView } from '../run-completion/inherited-acceptance-view.js';

import {
  appliedClaimOverrideReceiptIds,
  claimOverrideAuthority,
  projectGateAcceptance,
} from './claim-overrides.js';
import {
  appliedVisualJudgmentReceiptIds,
  claimSourceInput,
  reviewedRecipeClaims,
  selectedSourceInputs,
} from './claim-reviews.js';
import type { GateAcceptanceRead } from './gate-prerequisites.js';

const DEFAULT_CLAIM_VERDICT_MESSAGE = 'Recorded claim verdicts do not satisfy publication policy.';
const MAX_LISTED_CLAIM_IDS = 4;

function isRecordingStatusSatisfied(status: RecordedEvidenceState['status']): boolean {
  return status === 'complete' || status === 'not-required';
}

function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function formatClaimIdList(ids: readonly string[]): string {
  if (ids.length === 0) return '';
  if (ids.length <= MAX_LISTED_CLAIM_IDS) return ` (${ids.join(', ')})`;
  const shown = ids.slice(0, MAX_LISTED_CLAIM_IDS).join(', ');
  return ` (${shown}, +${ids.length - MAX_LISTED_CLAIM_IDS} more)`;
}

export interface DescribeUnsatisfiedClaimVerdictPolicyInput {
  inputs: readonly RecordedEvidencePackageInput[];
  reviewed: readonly (readonly RecipeClaimEvidence[])[];
  sources?: (input: RecordedEvidencePackageInput) => readonly RecordedEvidencePackageInput[];
  isClaimSatisfied?: (input: RecordedEvidencePackageInput, claim: RecipeClaimEvidence) => boolean;
}

/**
 * Explain specifically why `claim-verdict` publication policy is unsatisfied so
 * operators immediately see whether claims are merely awaiting review, video
 * recording was disabled/incomplete, or recorded claims actually failed/missing.
 */
export function describeUnsatisfiedClaimVerdictPolicy({
  inputs,
  reviewed,
  sources = (input) => [input],
  isClaimSatisfied = (_input, claim) => claim.verdict === 'proven',
}: DescribeUnsatisfiedClaimVerdictPolicyInput): string {
  if (inputs.length === 0) return DEFAULT_CLAIM_VERDICT_MESSAGE;

  const recordingStatuses = new Set<RecordedEvidenceState['status']>();
  const failedIds = new Set<string>();
  const missingIds = new Set<string>();
  const weakIds = new Set<string>();
  const untestableIds = new Set<string>();
  const visualAwaitingIds = new Set<string>();
  const reviewAwaitingIds = new Set<string>();
  const otherAwaitingIds = new Set<string>();

  for (const [index, input] of inputs.entries()) {
    if (!input.claims) return DEFAULT_CLAIM_VERDICT_MESSAGE;
    for (const source of sources(input)) {
      if (!source.claims) return DEFAULT_CLAIM_VERDICT_MESSAGE;
      const status = source.claims.recording.status;
      if (!isRecordingStatusSatisfied(status)) recordingStatuses.add(status);
    }
    for (const claim of reviewed[index] ?? []) {
      if (isClaimSatisfied(input, claim)) continue;
      if (claim.verdict === 'awaiting-review') {
        if (claim.proofMode === 'visual' || claim.proofMode === 'mixed') {
          visualAwaitingIds.add(claim.id);
        } else if (claim.proofMode === 'review') {
          reviewAwaitingIds.add(claim.id);
        } else {
          otherAwaitingIds.add(claim.id);
        }
      } else if (claim.verdict === 'failed') {
        failedIds.add(claim.id);
      } else if (claim.verdict === 'missing') {
        missingIds.add(claim.id);
      } else if (claim.verdict === 'weak') {
        weakIds.add(claim.id);
      } else if (claim.verdict === 'untestable') {
        untestableIds.add(claim.id);
      }
    }
  }

  const claimClauses: string[] = [];
  if (failedIds.size > 0)
    claimClauses.push(
      `${pluralize(failedIds.size, 'recorded claim')} failed${formatClaimIdList([...failedIds])}`,
    );
  if (missingIds.size > 0)
    claimClauses.push(
      `${pluralize(missingIds.size, 'recorded claim')} missing${formatClaimIdList([...missingIds])}`,
    );
  if (weakIds.size > 0)
    claimClauses.push(
      `${pluralize(weakIds.size, 'recorded claim')} ${weakIds.size === 1 ? 'has' : 'have'} weak evidence${formatClaimIdList([...weakIds])}`,
    );
  if (untestableIds.size > 0)
    claimClauses.push(
      `${pluralize(untestableIds.size, 'untestable claim')} ${untestableIds.size === 1 ? 'lacks' : 'lack'} an override${formatClaimIdList([...untestableIds])}`,
    );
  if (visualAwaitingIds.size > 0)
    claimClauses.push(
      `${pluralize(visualAwaitingIds.size, 'visual claim')} awaiting human or vision review${formatClaimIdList([...visualAwaitingIds])}`,
    );
  if (reviewAwaitingIds.size > 0)
    claimClauses.push(
      `${pluralize(reviewAwaitingIds.size, 'review claim')} awaiting code review${formatClaimIdList([...reviewAwaitingIds])}`,
    );
  if (otherAwaitingIds.size > 0)
    claimClauses.push(
      `${pluralize(otherAwaitingIds.size, 'claim')} awaiting review${formatClaimIdList([...otherAwaitingIds])}`,
    );

  const badRecordings = [...recordingStatuses];
  if (claimClauses.length === 0) {
    if (badRecordings.length === 0) return DEFAULT_CLAIM_VERDICT_MESSAGE;
    if (badRecordings.length === 1 && badRecordings[0] === 'explicit-off')
      return 'Video recording was turned off (explicit-off); recording is required for publication.';
    return `Video recording is ${badRecordings.join(', ')}; complete recording is required for publication.`;
  }

  if (badRecordings.length > 0) {
    claimClauses.push(
      badRecordings.length === 1 && badRecordings[0] === 'explicit-off'
        ? 'video recording was turned off (explicit-off)'
        : `video recording is ${badRecordings.join(', ')}`,
    );
  }

  return `${claimClauses.join('; ')}.`;
}

interface RecordedAcceptanceContext {
  run: Run;
  /** The package under this gate; its head is the commit state proof must have run on. */
  evidencePackage?: ReadyGatePrPackage | null;
  acceptance: GateAcceptanceRead;
  inputs: readonly RecordedEvidencePackageInput[];
  visualPolicy?: ProjectVisualClaimReviewPolicy;
  claimOverrideReceiptIds?: readonly string[];
  visualJudgmentReceiptIds?: readonly string[];
  qaOutput?: boolean;
  /** Artifact-only output outside QA whose own output review judges its claims. */
  outputReview?: boolean;
  reviewBinding?: 'captured' | 'current' | 'approved';
  /** The gate's code review certifies the evidence package head (ADR-062 Amendment 18). */
  codeReviewCertified?: boolean;
  /** Only the already-qualified original rows, never worker-declared exemptions. */
  qualifiedInheritedCriterionIds?: readonly string[];
}

/** The package whose head the proof must match: a parent's approved one, else this gate's. */
function proofPackage({ run, reviewBinding, evidencePackage }: RecordedAcceptanceContext) {
  if (reviewBinding !== 'approved') return evidencePackage;
  const approved = run.engineState?.publishGate?.approvedPackageHash;
  return run.decisions
    .map(({ payload }) => (payload?.kind === 'ready' ? payload.prPackage : undefined))
    .find((prPackage) => prPackage && prPackage.packageHash === approved);
}

/**
 * Refuses state proof whose recipe ran with uncommitted changes or on another commit. Visual
 * captures carry their own source check, and a review claim rests on the code review. An output
 * without a package has no commit to match: its blind trial or QA case is judged elsewhere.
 */
function proofSourceReasons(
  context: RecordedAcceptanceContext,
  reviewed: readonly (readonly RecipeClaimEvidence[])[],
): RunGatePrerequisiteReason[] {
  const headSha = proofPackage(context)?.headSha;
  if (!headSha) return [];
  const target = {
    headSha,
    uncommittedOutput: Boolean(context.run.engineState?.evalExperiment?.blind),
  };
  const issues = context.inputs.flatMap((input, index) => {
    const proven = (reviewed[index] ?? []).filter(
      ({ id, verdict, proofMode }) =>
        verdict === 'proven' &&
        proofMode !== 'visual' &&
        proofMode !== 'review' &&
        !context.qualifiedInheritedCriterionIds?.includes(id),
    );
    return selectedSourceInputs(input).flatMap(({ input: source, claimIds }) => {
      const ids = proven.map(({ id }) => id).filter((id) => claimIds.has(id));
      if (!ids.length) return [];
      const retained =
        source === input
          ? undefined
          : { scope: input.repair?.scope, recipeRunId: source.claims?.recipeRunId ?? '' };
      const issue = recipeExecutionSourceIssue(source.summary, target, retained);
      return issue ? [`${issue.replace(/\.$/u, '')}${formatClaimIdList(ids)}.`] : [];
    });
  });
  // Not an evidence policy: a human attestation cannot vouch for what commit was tested.
  return issues.map((issue) => ({
    code: 'evidence-source-mismatch',
    prerequisite: 'evidence',
    message: `${issue} Run the recipe on the committed head and refresh the gate package.`,
    actionId: 'hold',
  }));
}

const overrideRefreshReason = (message: string): RunGatePrerequisiteReason => ({
  code: 'evidence-override-refresh-required',
  prerequisite: 'evidence',
  message,
  actionId: 'hold',
});

/** One evidence/claim assessment for completion, publication and inherited proof. */
export function assessRecordedAcceptance(context: RecordedAcceptanceContext): {
  acceptance: GateAcceptanceRead;
  reasons: RunGatePrerequisiteReason[];
} {
  const inherited = context.acceptance.inheritedOriginals;
  if (inherited) {
    const ids = new Set(inherited.acceptance.criteria.map(({ id }) => id));
    const fresh = {
      ...context.acceptance,
      criteria: context.acceptance.criteria.filter(({ id }) => !ids.has(id)),
      ledger: context.acceptance.ledger
        ? {
            ...context.acceptance.ledger,
            criteria: context.acceptance.ledger.criteria.filter(({ id }) => !ids.has(id)),
          }
        : null,
    };
    delete fresh.inheritedOriginals;
    const assessed = assessRecordedAcceptance({
      ...context,
      acceptance: fresh,
      qualifiedInheritedCriterionIds: [...ids],
    });
    return {
      reasons: assessed.reasons,
      acceptance: {
        ...assessed.acceptance,
        inheritedOriginals: inherited,
        criteria: context.acceptance.criteria,
        ledger: inheritedAcceptanceView(inherited, assessed.acceptance.ledger),
      },
    };
  }
  const { inputs, visualPolicy, qaOutput = false, outputReview = false } = context;
  const approved = context.reviewBinding === 'approved';
  const run = approved
    ? {
        ...context.run,
        claimOverrideReceipts: context.run.claimOverrideReceipts?.filter(({ id }) =>
          context.claimOverrideReceiptIds?.includes(id),
        ),
      }
    : context.run;
  const selection = {
    ...(approved ? { historical: true, capturedIds: context.visualJudgmentReceiptIds ?? [] } : {}),
    ...(context.codeReviewCertified ? { codeReviewCertified: true } : {}),
  };
  const acceptance = projectGateAcceptance(
    context.acceptance,
    run,
    inputs,
    visualPolicy,
    selection,
  );
  const reasons: RunGatePrerequisiteReason[] = [];
  if (
    context.reviewBinding !== 'current' &&
    !isDeepStrictEqual(
      appliedClaimOverrideReceiptIds(context.run, inputs),
      [...(context.claimOverrideReceiptIds ?? [])].sort(),
    )
  )
    reasons.push(
      overrideRefreshReason('Human claim overrides changed. Refresh and review the gate package.'),
    );
  if (
    context.reviewBinding !== 'current' &&
    !isDeepStrictEqual(
      appliedVisualJudgmentReceiptIds(
        context.run,
        inputs,
        visualPolicy,
        approved ? { historical: true } : selection,
      ),
      [...(context.visualJudgmentReceiptIds ?? [])].sort(),
    )
  )
    reasons.push(
      overrideRefreshReason(
        'Visual review or its delegation policy changed. Refresh and review the gate package.',
      ),
    );
  const valid =
    inputs.length > 0 &&
    inputs.every((input) => validateRecordedEvidencePackage(input).status === 'valid');
  const ledger = acceptance.ledger;
  const projectedRunId = ledger?.recipeRunId;
  // A QA ledger row names the case execution it came from; other rows belong to the projection.
  const rowExecution = (claimId: string) => {
    const row = ledger?.criteria.find(({ id }) => id === claimId);
    return row && ledger ? acceptanceRowExecution(ledger, row) : undefined;
  };
  const projectedIdentityMatches =
    (!qaOutput && acceptance.criteria.length === 0) ||
    (ledger?.schemaVersion === 2 &&
      typeof projectedRunId === 'string' &&
      projectedRunId.length > 0 &&
      [projectedRunId, ...ledger.criteria.map((row) => acceptanceRowExecution(ledger, row))].every(
        (runId) => inputs.some((input) => input.claims?.recipeRunId === runId),
      ));
  // A repair's fresh attempt and every retained original must each be a complete passing execution.
  const sources = (input: RecordedEvidencePackageInput) =>
    valid ? selectedSourceInputs(input).map((source) => source.input) : [input];
  const executionSatisfied = inputs.every((input) =>
    sources(input).every(
      (source) =>
        isRecord(source.summary) &&
        source.summary.status === 'pass' &&
        source.summary.stopAfterNode === undefined,
    ),
  );
  const overrideAuthority = (input: RecordedEvidencePackageInput, claimId: string) =>
    claimOverrideAuthority(run, claimSourceInput(input, claimId) ?? input);
  const selectedRaw = (input: RecordedEvidencePackageInput, claimId: string) =>
    (valid ? selectedRecipeClaims(input) : (input.claims?.criteria ?? [])).find(
      ({ id }) => id === claimId,
    );
  const reviewed = inputs.map((input) =>
    valid && input.claims
      ? reviewedRecipeClaims(run, input, visualPolicy, selection)
      : (input.claims?.criteria ?? []),
  );
  // A QA case package answers for the claims it addresses and the rows bound to it,
  // not for criteria another case proves. Any other output judges every claim.
  const judged = (input: RecordedEvidencePackageInput, claimId: string) => {
    const runId = rowExecution(claimId);
    return (
      !qaOutput ||
      runId === undefined ||
      runId === input.claims?.recipeRunId ||
      (selectedRaw(input, claimId)?.recipeNodes.length ?? 0) > 0
    );
  };
  const isClaimSatisfied = (input: RecordedEvidencePackageInput, claim: RecipeClaimEvidence) =>
    Boolean(
      context.qualifiedInheritedCriterionIds?.includes(claim.id) ||
      !judged(input, claim.id) ||
      claim.verdict === 'proven' ||
      // An output review retains unreviewed visual claims for its
      // reviewer. Completing execution never approves those claims.
      (qaOutput &&
        claim.verdict === 'awaiting-review' &&
        ['visual', 'mixed'].includes(claim.proofMode)) ||
      // Without a publication package no code review certifies a review
      // claim, so that output review judges those as well.
      (outputReview && claim.verdict === 'awaiting-review') ||
      acceptance.criteria.some(
        (criterion) =>
          criterion.id === claim.id &&
          input.claims?.recipeRunId === rowExecution(claim.id) &&
          input.claims &&
          acceptance.ledger?.criteria.some(
            (row) =>
              row.id === criterion.id &&
              isAuthorizedOverride(
                row,
                selectedRaw(input, claim.id)!,
                overrideAuthority(input, claim.id),
              ),
          ) &&
          acceptance.issues.length === 0,
      ),
    );
  const claimsSatisfied = inputs.every(
    (input, index) =>
      Boolean(input.claims) &&
      sources(input).every(
        (source) => source.claims && isRecordingStatusSatisfied(source.claims.recording.status),
      ) &&
      reviewed[index]!.every((claim) => isClaimSatisfied(input, claim)),
  );
  const bound = acceptance.criteria.every((criterion) =>
    inputs.some(
      (input, index) =>
        input.claims?.recipeRunId === rowExecution(criterion.id) &&
        reviewed[index]?.some(
          (claim) =>
            claim.id === criterion.id &&
            claim.text.trim() === criterion.text.trim() &&
            (!criterion.proofMode || claim.proofMode === criterion.proofMode) &&
            (claim.verdict ===
              acceptance.ledger?.criteria.find((row) => row.id === criterion.id)?.verdict ||
              acceptance.ledger?.criteria.some(
                (row) =>
                  row.id === criterion.id &&
                  isAuthorizedOverride(
                    row,
                    selectedRaw(input, claim.id)!,
                    overrideAuthority(input, claim.id),
                  ),
              )),
        ),
    ),
  );

  if (!valid || !projectedIdentityMatches || (qaOutput && (!executionSatisfied || !bound))) {
    reasons.push({
      code: valid && !projectedIdentityMatches ? 'evidence-execution-mismatch' : 'evidence-invalid',
      prerequisite: 'evidence',
      message:
        valid && !projectedIdentityMatches
          ? 'Task verdicts belong to another recipe execution. Run the recipe and refresh the gate package.'
          : 'Required claim evidence is structurally invalid or incomplete.',
      actionId: 'hold',
    });
  } else {
    reasons.push(...proofSourceReasons(context, reviewed));
    const policies: Array<[RunGatePrerequisiteReason['evidencePolicy'], boolean, string]> = [
      [
        'execution-verdict',
        executionSatisfied,
        'Selected execution results do not satisfy publication policy.',
      ],
      [
        'claim-verdict',
        claimsSatisfied,
        claimsSatisfied
          ? DEFAULT_CLAIM_VERDICT_MESSAGE
          : describeUnsatisfiedClaimVerdictPolicy({
              inputs,
              reviewed,
              sources,
              isClaimSatisfied,
            }),
      ],
      ['criterion-binding', bound, 'Recorded claims do not bind all registered criteria.'],
    ];
    for (const [evidencePolicy, satisfied, message] of policies) {
      if (!satisfied)
        reasons.push({
          code: 'evidence-policy-unsatisfied',
          prerequisite: 'evidence',
          evidencePolicy,
          message,
          actionId: 'hold',
        });
    }
  }
  return { acceptance, reasons };
}
