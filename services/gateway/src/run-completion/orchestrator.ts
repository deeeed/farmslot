// run-completion.ts — Post-work completion pipeline
// Handles artifact copy, PR comments (with worker report), PR body sanitization, retrospective curation.
import { existsSync } from 'node:fs';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { createEvidenceReviewModel } from '@farmslot/adapter-sdk/evidence';
import {
  type ArtifactRef,
  DEFAULT_BRANCH,
  type DiffStat,
  effectiveRequiredReviewCount,
  type GatePolicy,
  type InheritedAcceptanceProvenance,
  modelsMatch,
  type PublicationStatus,
  type PublicationTarget,
  type ReadyGatePayload,
  type ReadyGatePrPackage,
  type ReviewDiffSnapshot,
  type ReviewPolicy,
  type ReviewStatus,
  type Run,
  type RunnerSessionUsage,
} from '@farmslot/protocol';

import { getProjectField, loadProjectVars, loadSlotVars, SlotConfigError } from '../core/config.js';
import { execOnSlot } from '../core/exec.js';
import { execLocal } from '../core/index.js';
import { GatewayMethodError } from '../core/method-error.js';
import { shellQuote } from '../core/tmux.js';
import {
  runPostPrCreateHook,
  verifyAdoptedPostPrCreateHead,
} from '../host-services/post-pr-create-hook.js';
import { github } from '../integrations/github-client.js';
import {
  findPRNumber,
  persistRunPrNumber,
  recordRunPRPublication,
} from '../integrations/pr-linkage.js';
import { inferReviewSourceKind } from '../quality/review-sources.js';
import { captureCurrentReviewSnapshot, unavailableReviewSnapshot } from '../review/snapshots.js';
import { appliedClaimOverrideReceiptIds } from '../run-engine/claim-overrides.js';
import {
  appliedVisualJudgmentReceiptIds,
  readVisualReviewPolicy,
  visualReviewAuthority,
} from '../run-engine/claim-reviews.js';
import { latestResolvedHumanGateDecision } from '../run-engine/decision-replay.js';
import { atomicWriteTextFile } from '../run-engine/diff-artifact-utils.js';
import { contributionStack } from '../run-engine/diff-artifacts.js';
import { publicationReviewPolicyForRun } from '../run-engine/publication-policy.js';
import { readFrozenPublicationRecipeSources } from '../run-engine/recorded-evidence-sources.js';
import { publicationBaseForRun } from '../run-engine/stack-base.js';
import { withRunTransition } from '../run-lifecycle/transition-coordinator.js';
import { resolveRunnerSessionForRun } from '../runners/session-process.js';
import { getRun, persistRunNow, updateRun } from '../runs/store.js';
import {
  contextChecklistMarks,
  extractRunnerSessionUsage,
  extractRunWorkerSessionUsage,
  receiptChecklistMarks,
  runnerUsageMetrics,
  usesReviewChainSessionTotal,
} from '../runtime/session-usage.js';
import {
  ACCEPTANCE_STATUS_FILENAME,
  acceptanceCoverageMarkdown,
  ledgerFromArtifactText,
} from '../tasks/acceptance-status.js';
import { isNoCodeTerminalDisposition } from '../tasks/worker-signals.js';
import { validateDeterministicChecksForRun } from '../tasks/worker-terminal-contract.js';

import { assertCommitSignatures } from './commit-signatures.js';
import {
  buildDraftPrBody,
  buildDraftPrTitle,
  isPackageSelectableEvidenceArtifact,
  mergeEvidenceManifestArtifactRefs,
} from './draft-pr.js';
import { withPublicationProvenance } from './evidence-attestation.js';
import type { EvidenceManifest } from './evidence-manifest.js';
import { evidenceKeyVariants } from './evidence-paths.js';
import { captureRunOutput, outputManifestDigest } from './output.js';
import {
  buildPackageEvidenceManifest,
  readCurrentPackageEvidence,
} from './package-evidence-manifest.js';
import { timeCompletePhase } from './phase-timing.js';
import { PR_PROSE_ARTIFACT } from './pr-body-render.js';
import {
  markPRReady,
  postPRComment,
  shouldPostWorkerReportComment,
  updatePRTitle,
} from './pr-publication.js';
import {
  conformPrBodyToTemplate,
  conformRunPrBodyToTemplate,
  readGitHubPrTemplate,
} from './pr-template.js';
import {
  capturedBeforeAttemptAttestations,
  postProcessPRBody,
  publicationBaselineContext,
  publishSelectedEvidence,
  readEvidenceManifest,
  scanArtifacts,
} from './publication-artifacts.js';
import {
  allSelectedEvidenceKeysForPublication,
  assertPublicationEvidenceSelection,
  defaultSelectedEvidenceKeysForPublication,
} from './publication-evidence-policy.js';
import { withPublicationPackageStorageWait } from './publication-package-wait.js';
import {
  assertPublicationRemoteHead,
  BRANCH_PUBLICATION_FLOWS,
  pushPublicationBranch,
} from './publication-push.js';
import { assertPublicationTextSafe, PublicationSecretError } from './publication-secrets.js';
import { publicationStatusForRun } from './publication-status.js';
import {
  computeReadyGatePackageHash,
  computeReadyGatePackageInputHash,
  computeReadyGateReviewSubjectHash,
  packageChangedError,
  readReadyGatePreparedPackage,
  refreshPackageStep,
  resolveSelectedEvidenceRef,
  sha256File,
  sha256Text,
  sortArtifactRefsForComparison,
  stableJson,
} from './ready-gate-package.js';
import {
  readFrozenPublicationManifest,
  verifyFrozenPublicationEvidence,
} from './recorded-publication-evidence.js';
import {
  retainCapturedRunArtifacts,
  retainedRunArtifactManifest,
  retainedRunBundleRef,
  retainedRunTaskDirectory,
} from './retained-artifacts.js';
import { augmentReviewAttemptsFromArtifacts, materializeReviewArtifacts } from './reviews.js';

export {
  ciRequiresPublishedPr,
  publicationReviewPolicyForRun,
  requiresPublicationApproval,
  shouldPrepareLocalFirstPackage,
} from '../run-engine/publication-policy.js';
export type {
  CaptionConfidence,
  EvidenceManifest,
  EvidenceManifestPair,
  EvidenceManifestVideo,
  LowCaption,
} from './evidence-manifest.js';
export {
  assertCaptionConfidence,
  autoDetectEvidenceManifest,
  buildEvidenceSection,
  captionConfidenceFor,
  collectLowCaptions,
  EvidenceCaptionError,
  validateEvidenceManifest,
} from './evidence-manifest.js';
export {
  defaultSelectedEvidenceKeysForPublication,
  selectedEvidenceKeysForPublication,
} from './publication-evidence-policy.js';
export {
  defaultReviewPolicy,
  effectiveRequiredReviewCount,
  reviewPolicySatisfied,
} from '@farmslot/protocol';
import {
  createRetrospective,
  initRunCompletionRetrospective,
  readTaskArtifactText,
  readWorkerReport,
  readWorkerReportArtifact,
} from './retrospective.js';
export {
  assertSelectedEvidencePublished,
  expandEvidenceSelectionForManifest,
  filterArtifactUrlsByEvidenceSelection,
  filterEvidenceManifestBySelection,
  localPrBodyPathResidues,
  postProcessPRBody,
  readEvidenceManifest,
  sanitizePRBody,
  scanArtifacts,
  uploadArtifacts,
} from './publication-artifacts.js';
export {
  buildRetrospectivePayload,
  createRetrospective,
  createRetrospectiveForRun,
  inferRetrospectiveOutcome,
  readCommentsTriageSummary,
} from './retrospective.js';
import { PublishPackageRefusedError } from './publish-package-refused.js';

type BroadcastFn = (event: string, payload: unknown) => void;

export function assertDedicatedPrDescription(
  run: Pick<Run, 'flowType'>,
  reportArtifact: { fileName: string } | null,
): void {
  if (
    (run.flowType === 'dev' || run.flowType === 'fix-bug') &&
    reportArtifact?.fileName !== 'pr-description.md'
  ) {
    throw new Error(
      `Cannot prepare ${run.flowType} publication package without artifacts/pr-description.md; report.md is not a valid PR-template fallback`,
    );
  }
}

export function initRunCompletion(broadcast: BroadcastFn): void {
  initRunCompletionRetrospective(broadcast);
}

export interface CompletionResult {
  inheritedAcceptance?: InheritedAcceptanceProvenance;
  publishedHeadSha?: string;
  prNumber: number | null;
  ciRepo: string | null;
  artifactsCopied: boolean;
  prCommentPosted: boolean;
  prTitleUpdated: boolean;
  prMarkedReady: boolean;
  retrospectiveCreated: boolean;
  artifacts: ArtifactRef[];
}

export interface PrepareCompletionPackageResult {
  /** Refresh commits only after its gate projection and final source checks finish. */
  commit?: () => Promise<void>;
  completion: CompletionResult;
  prPackage: ReadyGatePrPackage;
  reviewPolicy: ReviewPolicy;
  reviews: ReviewStatus[];
}

export interface PublishCompletionPackageResult extends CompletionResult {
  publicationTarget: PublicationTarget;
  publicationStatus: PublicationStatus;
  packageHash: string;
  bodyPostProcessed: boolean;
  /** The title and body posted to the PR; absent when this call posted nothing. */
  publishedDescription?: Pick<ReadyGatePrPackage, 'draftTitle' | 'draftBody'>;
}

/**
 * Extract worker session cost + token counts via session-usage.sh and persist
 * on run.metrics. Returns the extracted values so callers can reuse them
 * (e.g. review-pr calls this before post-review.sh to populate the PR comment).
 */
export interface SessionCostSnapshot {
  costUsd: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  turns: number | null;
  cacheCreation: number | null;
  cacheRead: number | null;
  actualModel: string | null;
}

type SessionUsageNumbers = Pick<
  RunnerSessionUsage,
  | 'costUsd'
  | 'turns'
  | 'inputTokens'
  | 'outputTokens'
  | 'cacheCreation'
  | 'cacheRead'
  | 'totalTokens'
>;

function priorReviewSessionTotal(run: Run): SessionUsageNumbers | null {
  const priorRunId = run.repeatReviewContext?.priorRunId;
  if (!priorRunId) return null;
  const prior = getRun(priorRunId);
  if (!prior) return null;
  const chainTotal = prior.metrics.reviewChainUsageTotal;
  if (chainTotal) return chainTotal;
  const legacyTotal = {
    costUsd: prior.metrics.costEstimate ?? null,
    turns: prior.metrics.sessionTurns ?? null,
    inputTokens: prior.metrics.sessionInputTokens ?? null,
    outputTokens: prior.metrics.sessionOutputTokens ?? null,
    cacheCreation: prior.metrics.sessionCacheCreation ?? null,
    cacheRead: prior.metrics.sessionCacheRead ?? null,
    totalTokens: prior.metrics.sessionTotalTokens ?? null,
  };
  return Object.values(legacyTotal).some((value) => value !== null) ? legacyTotal : null;
}

function usageDelta(current: number | null, prior: number | null | undefined): number | null {
  if (current === null || prior == null || current < prior) return null;
  return current - prior;
}

export async function extractAndPersistSessionCost(runId: string): Promise<SessionCostSnapshot> {
  const empty: SessionCostSnapshot = {
    costUsd: null,
    inputTokens: null,
    outputTokens: null,
    totalTokens: null,
    turns: null,
    cacheCreation: null,
    cacheRead: null,
    actualModel: null,
  };
  const run = getRun(runId);
  if (!run || !run.slotId) return empty;
  try {
    const { captureRunSessionUsage, recordRecoveredWorkerUsage } =
      await import('../runtime/agent-session-usage.js');
    await captureRunSessionUsage(runId);
    const vars = await loadSlotVars(run.slotId);
    const resolved = await resolveRunnerSessionForRun(run, vars);
    const runnerSessionPath = resolved?.runnerSessionPath ?? run.metrics.runnerSessionPath;
    const runnerSessionId = resolved?.runnerSessionId ?? run.metrics.runnerSessionId;
    const workerUsage = await extractRunWorkerSessionUsage(run, vars, (session, usage) =>
      recordRecoveredWorkerUsage(run, session, usage),
    );
    const usage =
      workerUsage ??
      (await extractRunnerSessionUsage({
        slotId: run.slotId,
        vars,
        runner: run.metrics.runner,
        runnerSessionId,
        runnerSessionPath,
        checklistMarks: receiptChecklistMarks(run),
        parentChecklistMarks: contextChecklistMarks(run),
      }));
    const costUsd = usage.costUsd ?? null;
    const inputTokens = usage.inputTokens ?? null;
    const outputTokens = usage.outputTokens ?? null;
    const totalTokens =
      usage.totalTokens ??
      (inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null);
    const turns = usage.turns ?? null;
    const cacheCreation = usage.cacheCreation ?? null;
    const cacheRead = usage.cacheRead ?? null;
    const actualModel = usage.actualModel ?? null;
    const chainSessionTotal = usesReviewChainSessionTotal(run);
    const metricsPatch: Partial<typeof run.metrics> = { sessionUsageError: usage.error };
    if (workerUsage && !workerUsage.error)
      metricsPatch.costEstimate = workerUsage.costUsd ?? undefined;
    let accounted = {
      costUsd,
      turns,
      inputTokens,
      outputTokens,
      cacheCreation,
      cacheRead,
      totalTokens,
    };
    if (chainSessionTotal) {
      const priorTotal = priorReviewSessionTotal(run);
      metricsPatch.reviewChainUsageTotal = usage;
      if (priorTotal) {
        accounted = {
          costUsd: usageDelta(costUsd, priorTotal.costUsd),
          turns: usageDelta(turns, priorTotal.turns),
          inputTokens: usageDelta(inputTokens, priorTotal.inputTokens),
          outputTokens: usageDelta(outputTokens, priorTotal.outputTokens),
          cacheCreation: usageDelta(cacheCreation, priorTotal.cacheCreation),
          cacheRead: usageDelta(cacheRead, priorTotal.cacheRead),
          totalTokens: usageDelta(totalTokens, priorTotal.totalTokens),
        };
        metricsPatch.sessionUsageScope = 'review-generation-delta';
      } else {
        metricsPatch.sessionUsageScope = 'review-chain-total';
      }
    } else {
      metricsPatch.sessionUsageScope = 'session-total';
    }
    if (!chainSessionTotal || metricsPatch.sessionUsageScope === 'review-generation-delta') {
      // A resumed review transcript counts every generation's calls; only turns and tokens
      // have a prior total to subtract, so its tool calls stay off this generation's metrics.
      Object.assign(
        metricsPatch,
        runnerUsageMetrics({
          ...usage,
          ...accounted,
          ...(chainSessionTotal ? { toolUsage: undefined } : {}),
        }),
      );
    }
    if (actualModel) metricsPatch.actualModel = actualModel;
    if (actualModel && run.metrics.model && !modelsMatch(run.metrics.model, actualModel)) {
      console.warn(
        `[run-completion] model drift: dispatched=${run.metrics.model} actual=${actualModel} run=${runId}`,
      );
    }
    if (
      resolved &&
      (resolved.runnerSessionPath !== run.metrics.runnerSessionPath ||
        resolved.runnerSessionId !== run.metrics.runnerSessionId)
    ) {
      metricsPatch.runnerSessionPath = resolved.runnerSessionPath;
      metricsPatch.runnerSessionId = resolved.runnerSessionId;
    }
    if (Object.keys(metricsPatch).length > 0) {
      updateRun(runId, { metrics: { ...run.metrics, ...metricsPatch } });
    }
    console.log(
      chainSessionTotal
        ? `[run-completion] retained review usage scope=${metricsPatch.sessionUsageScope} chainCost=$${costUsd?.toFixed(4) ?? '?'} generationCost=$${accounted.costUsd?.toFixed(4) ?? '?'} run=${runId}`
        : `[run-completion] session cost: $${costUsd?.toFixed(4) ?? '?'} turns=${turns ?? '?'} actualModel=${actualModel ?? '?'} (input=${inputTokens ?? '?'} output=${outputTokens ?? '?'})`,
    );
    return {
      ...accounted,
      actualModel,
    };
  } catch (err) {
    updateRun(runId, { metrics: { ...run.metrics, sessionUsageError: (err as Error).message } });
    console.warn(`[run-completion] cost extraction failed (non-fatal): ${(err as Error).message}`);
    return empty;
  }
}

/**
 * The draft PR body a package carries: the rendered body, completed with any
 * repository-template sections the author left out. The PR description's
 * shape never fails a run; what was added is logged. Preparation and the
 * approval-time freshness check both build the body this way, so an appended
 * section is not mistaken for a changed input.
 */
export async function buildPreparedDraftPrBody(
  run: Run,
  report: Awaited<ReturnType<typeof readWorkerReport>>,
  artifacts: ArtifactRef[],
  baseBranch: string,
  options: { tolerateMissingSlot?: boolean; publicationComparison?: ReviewDiffSnapshot } = {},
): Promise<string> {
  const draftBody = await buildDraftPrBody(run, report, artifacts, options.publicationComparison);
  // A detached completion (a historical package re-checked after its slot was
  // released) has no slot to read the template from; its body stands as-is.
  if (options.tolerateMissingSlot && !run.slotId) return draftBody;
  try {
    const conformed = await conformRunPrBodyToTemplate(run, draftBody, baseBranch);
    if (conformed.added.length > 0 || conformed.outOfOrder.length > 0) {
      console.warn(
        `[run-completion] run ${run.id.slice(0, 8)} — PR body completed from the repository template` +
          (conformed.added.length > 0 ? `; added ${conformed.added.join(', ')}` : '') +
          (conformed.outOfOrder.length > 0
            ? `; out of order ${conformed.outOfOrder.join(', ')}`
            : ''),
      );
    }
    return conformed.body;
  } catch (error) {
    if (
      options.tolerateMissingSlot &&
      error instanceof SlotConfigError &&
      error.code === 'SLOT_NOT_FOUND'
    ) {
      return draftBody;
    }
    throw error;
  }
}

/**
 * The title and body a package would carry if it were prepared now: what
 * approval publishes. Renders to a temporary file; writes nothing in the task.
 */
export async function renderCurrentDescription(
  current: Run,
  preparedPackage: ReadyGatePrPackage,
  artifacts?: ArtifactRef[],
): Promise<{ draftTitle: string; draftBody: string }> {
  if (!current.taskFile) throw new Error('Approved package requires a task directory');
  const deterministicChecks = await currentDeterministicChecks(current);
  if (stableJson(deterministicChecks) !== stableJson(preparedPackage.deterministicChecks ?? [])) {
    throw packageChangedError(current.id, 'deterministic CI receipts changed; refresh the package');
  }
  const report = await readWorkerReport(current);
  // Same body the package was prepared with; a run without project config
  // (fixtures, imported runs) keeps the default branch, as preparation does.
  const baseBranch = await loadProjectVars(current.project)
    .then((projectVars) => getProjectField(projectVars.projectJson, 'default_branch'))
    .catch((error: Error) => {
      if (!/not found/i.test(error.message)) throw error;
      return null;
    });
  const draftBody = await buildPreparedDraftPrBody(
    current,
    report,
    artifacts ??
      (await retainedRunArtifactManifest(current)).filter((artifact) =>
        artifact.path.startsWith('artifacts/'),
      ),
    await assertPreparedPublicationBaseCurrent(current, preparedPackage, baseBranch),
    {
      tolerateMissingSlot: Boolean(preparedPackage.headSha),
      publicationComparison: preparedPackage.reviewSnapshot,
    },
  );
  const body = await appendVisualJudgmentProvenance(current, draftBody, preparedPackage);
  return { draftTitle: buildDraftPrTitle(current, body), draftBody: body };
}

async function appendVisualJudgmentProvenance(
  run: Run,
  body: string,
  prepared: Pick<
    ReadyGatePrPackage,
    | 'evidenceManifest'
    | 'selectedEvidenceKeys'
    | 'visualJudgmentReceiptIds'
    | 'artifactBundle'
    | 'headSha'
    | 'reviewSnapshot'
  >,
): Promise<string> {
  if (!prepared.visualJudgmentReceiptIds?.length) return body;
  const sources = await readFrozenPublicationRecipeSources(
    run,
    prepared.evidenceManifest ?? [],
    prepared.selectedEvidenceKeys,
    prepared.artifactBundle,
    prepared.headSha,
    prepared.reviewSnapshot,
  );
  const policy = await readVisualReviewPolicy(run);
  const sections = sources
    .map(
      ({ input }) =>
        createEvidenceReviewModel({
          package: input,
          visualReviewAuthority: visualReviewAuthority(
            run,
            input,
            prepared.visualJudgmentReceiptIds,
            policy,
          ),
        }).visualReviewMarkdown,
    )
    .filter(Boolean);
  return sections.length ? `${body.trimEnd()}\n\n${sections.join('\n\n')}\n` : body;
}

async function assertPreparedPublicationBaseCurrent(
  run: Run,
  preparedPackage: ReadyGatePrPackage,
  defaultBranch?: string | null,
): Promise<string> {
  const base = await publicationBaseForRun(run, defaultBranch);
  const capturedBase = preparedPackage.reviewSnapshot?.baseRef;
  if (
    capturedBase !== `origin/${base}` &&
    (capturedBase !== undefined || (await contributionStack(run)))
  ) {
    throw packageChangedError(
      run.id,
      `publication base changed from ${capturedBase ?? 'unrecorded'} to origin/${base}; refresh the package`,
    );
  }
  return base;
}

/**
 * Re-check a prepared package at approval and return the package to publish.
 * The title and body are re-rendered and the current ones are published: a
 * changed description is logged, never refused. Changed evidence or validation
 * inputs still refuse, naming the input and the refresh step.
 */
export async function assertReadyGatePackageInputsCurrent(
  current: Run,
  preparedPackage: ReadyGatePrPackage,
): Promise<ReadyGatePrPackage> {
  if (!current.taskFile) throw new Error('Approved package requires a task directory');
  const { artifacts, inventory: currentManifest } = await readCurrentPackageEvidence(
    current,
    preparedPackage.reviewSnapshot,
  );
  const validation = await readValidationSummary(current);
  const mismatches: string[] = [];

  const { draftTitle, draftBody: currentDraftBody } = await renderCurrentDescription(
    current,
    preparedPackage,
    artifacts,
  );
  if (!draftTitle) {
    // Approval renders the retained package inputs; only a refresh reads an edited description.
    throw new Error(
      `No reviewed PR title: neither a "# type(scope): summary" heading in artifacts/${PR_PROSE_ARTIFACT} ` +
        `nor the ticket title names the change. Add the heading, then refresh the package. ` +
        refreshPackageStep(current.id),
    );
  }
  const descriptionChanges = [
    ...(draftTitle !== preparedPackage.draftTitle ? ['draft title'] : []),
    ...(currentDraftBody !== preparedPackage.draftBody ? ['draft body'] : []),
  ];
  if (descriptionChanges.length > 0) {
    const shortHash = (text: string) => sha256Text(text).slice(0, 12);
    console.warn(
      `[run-completion] run ${current.id.slice(0, 8)} — ${descriptionChanges.join(', ')} changed since the package was prepared` +
        ` (body ${shortHash(preparedPackage.draftBody)} -> ${shortHash(currentDraftBody)},` +
        ` title ${shortHash(preparedPackage.draftTitle)} -> ${shortHash(draftTitle)}); publishing the current render`,
    );
  }
  if (
    stableJson(sortArtifactRefsForComparison(currentManifest)) !==
    stableJson(sortArtifactRefsForComparison(preparedPackage.evidenceManifest ?? []))
  ) {
    mismatches.push('evidence manifest: the evidence files differ from the reviewed package');
  }
  if (validation.path !== (preparedPackage.validationSummaryPath ?? null)) {
    mismatches.push(
      'validation summary path: the validation summary differs from the reviewed package',
    );
  }
  if (validation.hash !== (preparedPackage.validationSummaryHash ?? null)) {
    mismatches.push(
      'validation summary hash: the validation summary differs from the reviewed package',
    );
  }

  if (mismatches.length > 0) throw packageChangedError(current.id, mismatches.join('; '));
  return { ...preparedPackage, draftTitle, draftBody: currentDraftBody };
}

export { publicationStatusForRun };

export function isPublishedStatus(status: PublicationStatus | undefined | null): boolean {
  return status === 'published_draft' || status === 'published_ready';
}

async function currentDeterministicChecks(run: Run) {
  // Evidence-only refreshes retain the published source proof without taking a new slot.
  if (isPublishedStatus(publicationStatusForRun(run))) {
    const payload = latestResolvedHumanGateDecision(run.decisions)?.payload as
      | ReadyGatePayload
      | undefined;
    return payload?.prPackage?.deterministicChecks ?? [];
  }
  return validateDeterministicChecksForRun(run);
}

export function isArtifactOnlyRun(run: Pick<Run, 'completionPolicy'> | null | undefined): boolean {
  return run?.completionPolicy === 'artifact-only';
}

export function shouldMarkReadyAfterCompletion(
  run: Pick<Run, 'prWork' | 'completionPolicy'>,
): boolean {
  // Monitoring grants repair authority, not permission to promote a draft PR.
  return run.prWork?.kind !== 'repair' && !isArtifactOnlyRun(run);
}

function gatePolicyForRun(run: Run): GatePolicy {
  return {
    owner: 'human',
    dispatchMode: run.mode,
    publishAuthority: 'human',
    reason:
      run.mode === 'autonomous'
        ? 'v1 autonomous local-first runs still require human publication approval'
        : 'v1 local-first publication is human-gated',
  };
}

function defaultPublicationTarget(run: Run): PublicationTarget {
  const target = run.engineState?.publishGate?.publicationTarget;
  return target === 'ready' || target === 'draft' ? target : 'ready';
}

async function readValidationSummary(
  run: Run,
): Promise<{ path: string | null; text: string | null; hash: string | null }> {
  // Coverage comes from the engine ledger. Other candidates are report transport;
  // a worker-authored coverage file cannot replace structured verdicts.
  const candidates = [
    'validation-summary.md',
    'validation.md',
    ACCEPTANCE_STATUS_FILENAME,
    'report.md',
  ];
  for (const name of candidates) {
    const raw = await readTaskArtifactText(run, name);
    const text =
      name === ACCEPTANCE_STATUS_FILENAME
        ? acceptanceCoverageMarkdown(ledgerFromArtifactText(raw))
        : raw;
    if (text?.trim()) return { path: `artifacts/${name}`, text, hash: sha256Text(text) };
  }
  return { path: null, text: null, hash: null };
}

async function snapshotHeadSha(run: Run): Promise<string | undefined> {
  if (!run.slotId) return undefined;
  try {
    const vars = await loadSlotVars(run.slotId);
    const result = await execOnSlot(
      vars,
      `git -C '${vars.remoteRepo}' rev-parse HEAD 2>/dev/null`,
      { timeout: 15_000 },
    );
    const sha = result.stdout.trim();
    return /^[0-9a-f]{7,40}$/i.test(sha) ? sha : undefined;
  } catch (err) {
    console.warn(
      `[run-completion] head SHA snapshot failed for ${run.id.slice(0, 8)}: ${(err as Error).message.slice(0, 200)}`,
    );
    return undefined;
  }
}

function preserveSelectedEvidenceKeys(
  selectedEvidenceKeys: string[] | undefined,
  evidenceManifest: ArtifactRef[],
  trustedEvidenceManifest: EvidenceManifest | null | undefined,
  priorEvidenceManifest?: ArtifactRef[],
): string[] | undefined {
  if (!selectedEvidenceKeys) return undefined;
  const preserved = [
    ...new Set(
      selectedEvidenceKeys
        .map((key) => resolveSelectedEvidenceRef(key, evidenceManifest))
        .filter((artifact): artifact is ArtifactRef => {
          if (!artifact) return false;
          return isPackageSelectableEvidenceArtifact(artifact, trustedEvidenceManifest);
        })
        .map((artifact) => artifact.path),
    ),
  ];
  if (priorEvidenceManifest) {
    const priorPaths = new Set(priorEvidenceManifest.flatMap((a) => evidenceKeyVariants(a.path)));
    const newPublishable = evidenceManifest
      .filter(
        (a) =>
          isPackageSelectableEvidenceArtifact(a, trustedEvidenceManifest) &&
          !evidenceKeyVariants(a.path).some((v) => priorPaths.has(v)),
      )
      .map((a) => a.path);
    for (const key of newPublishable) {
      if (!preserved.includes(key)) preserved.push(key);
    }
  }
  return preserved.sort();
}

/** Keep the exact diff a package's diffHash fingerprints, named by its bytes. */
async function retainPackageDiff(taskDir: string, diffText: string): Promise<ArtifactRef> {
  const sha256 = sha256Text(diffText);
  const diff = {
    path: `artifacts/publication-packages/diff-${sha256}.diff`,
    purpose: 'diff',
    sha256,
    sizeBytes: Buffer.byteLength(diffText),
  };
  const file = path.join(taskDir, diff.path);
  try {
    if ((await stat(file)).size !== diff.sizeBytes || (await sha256File(file)) !== sha256)
      throw new Error(`Retained package diff changed: ${diff.path}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // A crash leaves only the temporary file, never a partial diff under this name.
    await mkdir(path.dirname(file), { recursive: true });
    await atomicWriteTextFile(file, diffText);
  }
  return diff;
}

/**
 * Pre-gate safe completion phase for fix-bug v1. This copies local artifacts,
 * captures branch/session/package metadata, and writes immutable package files.
 * It deliberately suppresses every GitHub PR mutation path.
 */
export interface PrepareCompletionPackageOptions {
  diffStat?: DiffStat;
  publicationTarget?: PublicationTarget;
  reviewPolicy?: ReviewPolicy;
  selectedEvidenceKeys?: string[];
  /** `selectedEvidenceKeys` is the operator's own choice, kept even when it selects nothing. */
  operatorSelectedEvidence?: boolean;
  priorEvidenceManifest?: ArtifactRef[];
  stampReviews?: boolean;
  requireArtifactMirror?: boolean;
  headSha?: string;
  expectedHeadSha?: string;
  deferCommit?: boolean;
  assertSourceCurrent?: () => Promise<void>;
}

export function prepareCompletionPackage(
  runId: string,
  options?: PrepareCompletionPackageOptions,
): Promise<PrepareCompletionPackageResult> {
  return withRunTransition(runId, () => prepareCompletionPackageTransitionLocked(runId, options));
}

/** Package refresh already owns the lifecycle coordinator through its decision rewrite. */
export function prepareCompletionPackageTransitionLocked(
  runId: string,
  options?: PrepareCompletionPackageOptions,
): Promise<PrepareCompletionPackageResult> {
  return withPublicationPackageStorageWait(() =>
    prepareCompletionPackageWithStorageBudget(runId, options),
  );
}

async function prepareCompletionPackageWithStorageBudget(
  runId: string,
  options?: PrepareCompletionPackageOptions,
): Promise<PrepareCompletionPackageResult> {
  const before = getRun(runId);
  if (!before) throw new Error(`Run not found: ${runId}`);
  if (before.engineState?.publishGate?.humanPublicationAdoption)
    throw new Error(
      'Human publication adoption preserves the prior package; further work needs its own publication authorization',
    );

  const previousPackage = await readReadyGatePreparedPackage(before);
  const generation = before.engineState?.generation ?? 0;
  const slotId = before.slotId;
  const branch = before.branch ?? '';
  const headBefore = await snapshotHeadSha(before);
  if (options?.expectedHeadSha && headBefore !== options.expectedHeadSha)
    throw packageChangedError(runId, 'HEAD changed before package preparation');

  const deterministicChecks = await currentDeterministicChecks(before);
  const projectVars = await loadProjectVars(before.project);
  const baseBranch = await publicationBaseForRun(
    before,
    getProjectField(projectVars.projectJson, 'default_branch'),
  );
  let reviewSnapshot = unavailableReviewSnapshot('missing-slot');
  let retainedDiff: ArtifactRef | undefined;
  if (before.slotId) {
    let vars: Awaited<ReturnType<typeof loadSlotVars>> | null = null;
    try {
      vars = await loadSlotVars(before.slotId);
    } catch (error) {
      if (!(error instanceof SlotConfigError) || error.code !== 'SLOT_NOT_FOUND') throw error;
      // A removed slot must not make the package impossible to inspect.
      reviewSnapshot = unavailableReviewSnapshot('slot-load-error', (error as Error).message);
    }
    if (vars) {
      const captured = await captureCurrentReviewSnapshot(vars, { baseRef: baseBranch });
      reviewSnapshot = captured.snapshot;
      if (before.taskFile && captured.diffText !== undefined) {
        retainedDiff = await retainPackageDiff(path.dirname(before.taskFile), captured.diffText);
        reviewSnapshot = { ...reviewSnapshot, diffPath: retainedDiff.path };
      }
    }
  }
  // The target is captured even when Git cannot supply a diff. This does not
  // make the unavailable snapshot a passing review or bypass its explicit override.
  if (reviewSnapshot.source === 'unavailable')
    reviewSnapshot = { ...reviewSnapshot, baseRef: `origin/${baseBranch}` };

  const completion = await runCompletionPipeline(runId, {
    skipRetrospective: true,
    suppressPrMutation: true,
    forPublication: !isArtifactOnlyRun(before),
    requireArtifactMirror: options?.requireArtifactMirror,
    publicationComparison: reviewSnapshot,
  });
  const run = getRun(runId)!;
  const reportArtifact = await readWorkerReportArtifact(run);
  assertDedicatedPrDescription(run, reportArtifact);
  const report = reportArtifact?.text ?? null;
  const artifacts = completion.artifacts;
  const taskDir = run.taskFile ? path.dirname(run.taskFile) : null;
  const runEvidenceManifest = await readEvidenceManifest(run, reviewSnapshot);
  const evidenceManifest = await buildPackageEvidenceManifest(
    run.taskFile ? await retainedRunTaskDirectory(run) : null,
    artifacts,
    runEvidenceManifest,
    run.recordedEvidenceContractVersion ?? 0,
    {
      ...publicationBaselineContext(run, undefined, reviewSnapshot),
      headSha: headBefore ?? options?.headSha,
    },
    'retained',
  );
  const validation = await readValidationSummary(run);
  const reviewPolicy = publicationReviewPolicyForRun(
    run,
    projectVars.projectJson,
    options?.reviewPolicy ?? run.engineState?.publishGate?.reviewPolicy,
  );
  const materializedReviews = await materializeReviewArtifacts(run);
  const reviewStep = run.steps.find((step) => step.name === 'review');
  const priorReviews = (run.engineState?.publishGate?.reviews ?? []).filter(
    (review) =>
      !(
        inferReviewSourceKind(review) === 'pipeline' &&
        review.verdict === 'pending' &&
        reviewStep?.status !== 'running'
      ),
  );
  // Review IDs identify durable lineages; a loop number can be reused by a WARM recheck.
  const priorReviewsById = new Map(priorReviews.map((review) => [review.id, review]));
  const reviewsById = new Map(priorReviewsById);
  for (const review of materializedReviews) {
    const prior = priorReviewsById.get(review.id);
    reviewsById.set(
      review.id,
      options?.stampReviews === false && prior
        ? {
            ...review,
            reviewedHeadSha: prior.reviewedHeadSha,
            reviewedPackageInputHash: prior.reviewedPackageInputHash,
            reviewedReviewSubjectHash: prior.reviewedReviewSubjectHash,
          }
        : review,
    );
  }
  let reviews = [...reviewsById.values()].sort((a, b) => a.loopNumber - b.loopNumber);
  reviews = await augmentReviewAttemptsFromArtifacts(run, reviews);
  const target = options?.publicationTarget ?? defaultPublicationTarget(run);
  // A live slot always wins. A persisted package HEAD is accepted only as the
  // inspection identity fallback after that slot has been removed.
  const headSha = (await snapshotHeadSha(run)) ?? options?.headSha;
  if (!headSha) {
    throw new Error('Cannot prepare publishable PR package without a workspace HEAD SHA');
  }
  const packageId = `pkg-${run.id.slice(0, 8)}-${Date.now().toString(36)}`;
  const artifactPath = `artifacts/publication-packages/${packageId}.json`;
  // The operator's none stays none: captures that arrive later are not appended to it.
  const operatorChoseNone =
    options?.operatorSelectedEvidence === true && options.selectedEvidenceKeys?.length === 0;
  const preservedEvidenceKeys = operatorChoseNone
    ? []
    : preserveSelectedEvidenceKeys(
        options?.selectedEvidenceKeys,
        evidenceManifest,
        runEvidenceManifest,
        options?.priorEvidenceManifest,
      );
  // An inherited selection that keeps nothing was no choice an approval can accept, so the
  // package selects its default evidence, the selected recipe attempt's proof captures included.
  const operatorSelectedEvidence = Boolean(
    options?.operatorSelectedEvidence && preservedEvidenceKeys,
  );
  const validSelectedEvidenceKeys =
    preservedEvidenceKeys?.length || operatorSelectedEvidence ? preservedEvidenceKeys : undefined;
  const draftBodyArtifacts = evidenceManifest.length
    ? evidenceManifest
    : mergeEvidenceManifestArtifactRefs(artifacts, runEvidenceManifest);
  const draftBody = await buildPreparedDraftPrBody(run, report, draftBodyArtifacts, baseBranch, {
    tolerateMissingSlot: Boolean(options?.headSha),
    publicationComparison: reviewSnapshot,
  });
  const retentionInventory = [
    ...new Map(
      [...artifacts, ...evidenceManifest, ...(retainedDiff ? [retainedDiff] : [])].map(
        (artifact) => [artifact.path, artifact],
      ),
    ).values(),
  ];
  const retained = await retainCapturedRunArtifacts({
    run,
    artifacts: retentionInventory,
    sourceRef: retainedRunBundleRef(run),
    ...(retainedDiff ? { gatewayFiles: [retainedDiff.path] } : {}),
    manifestDigest: outputManifestDigest(retentionInventory),
    releaseStagingMedia: true,
    commit: async (ref) => {
      const latest = getRun(runId);
      if (
        !latest ||
        latest.taskFile !== run.taskFile ||
        latest.engineState?.generation !== run.engineState?.generation
      )
        throw new Error('Run attempt changed while retaining the publication package.');
      await persistRunNow(
        updateRun(runId, { artifactBundle: ref }),
        'retained publication dependencies',
      );
    },
  });
  // Bound like override receipts: a new attestation changes the package and needs re-approval.
  const beforeAttemptAttestationIds = capturedBeforeAttemptAttestations(run, evidenceManifest).map(
    ({ id }) => id,
  );
  const basePackage: Omit<ReadyGatePrPackage, 'packageHash'> = {
    artifactBundle: retained.ref,
    id: packageId,
    artifactPath,
    branch,
    remoteBranchRef: branch ? `origin/${branch}` : null,
    headSha,
    diffStat: options?.diffStat ?? { files: 0, additions: 0, deletions: 0 },
    reviewSnapshot,
    draftTitle: buildDraftPrTitle(run, draftBody),
    draftBody,
    evidenceManifest,
    selectedEvidenceKeys:
      validSelectedEvidenceKeys ??
      defaultSelectedEvidenceKeysForPublication({
        evidenceManifest,
        trustedEvidenceManifest: runEvidenceManifest,
      }),
    // The package records whose selection it carries, so a later rebuild keeps the operator's.
    ...(operatorSelectedEvidence ? { operatorSelectedEvidence: true as const } : {}),
    validationSummaryPath: validation.path,
    validationSummaryHash: validation.hash,
    ...(deterministicChecks.length ? { deterministicChecks } : {}),
    ...(beforeAttemptAttestationIds.length ? { beforeAttemptAttestationIds } : {}),
    reviewArtifactIds: reviews.flatMap((review) => review.artifactPaths ?? [review.id]),
    dispatchMode: run.mode,
    gatePolicy: gatePolicyForRun(run),
    reviewPolicy,
    publicationTarget: target,
    publicationStatus: 'not_published',
    createdAt: new Date().toISOString(),
  };
  if (
    run.claimOverrideReceipts?.length ||
    run.visualJudgmentReceipts?.length ||
    run.agentContexts?.some((c) => c.pipelineVisualReviewResult)
  ) {
    // The gate's own reader: the selected attempt's proof, with selected captures from another
    // attempt as publication media. Reading only the selected keys' roots can miss the proof.
    const sources = await readFrozenPublicationRecipeSources(
      run,
      evidenceManifest,
      basePackage.selectedEvidenceKeys,
      retained.ref,
      headSha,
      reviewSnapshot,
    );
    const { stampPipelineVisualReviews } = await import('../review/pipeline-visual-review.js');
    await stampPipelineVisualReviews(run, sources, headSha);
    basePackage.visualJudgmentReceiptIds = appliedVisualJudgmentReceiptIds(
      run,
      sources.map(({ input }) => input),
      await readVisualReviewPolicy(run),
    );
    basePackage.claimOverrideReceiptIds = appliedClaimOverrideReceiptIds(
      run,
      sources.map(({ input }) => input),
    );
  }
  basePackage.draftBody = await appendVisualJudgmentProvenance(
    run,
    basePackage.draftBody,
    basePackage,
  );
  const packageInputHash = computeReadyGatePackageInputHash(basePackage);
  const reviewSubjectHash = computeReadyGateReviewSubjectHash(basePackage);
  const packageWithoutHash = {
    ...basePackage,
    packageInputHash,
    reviewSubjectHash,
  };
  const packageHash = computeReadyGatePackageHash(packageWithoutHash);
  const prPackage: ReadyGatePrPackage = { ...packageWithoutHash, packageHash };
  if (options?.stampReviews !== false) {
    reviews = reviews.map((review) =>
      (review.reviewSnapshot?.headSha ?? review.reviewedHeadSha) !== prPackage.headSha
        ? review
        : {
            ...review,
            reviewedHeadSha: prPackage.headSha ?? review.reviewSnapshot?.headSha ?? null,
            reviewedPackageInputHash: prPackage.packageInputHash ?? null,
            reviewedReviewSubjectHash: prPackage.reviewSubjectHash ?? null,
          },
    );
    prPackage.reviewArtifactIds = reviews.flatMap((review) => review.artifactPaths ?? [review.id]);
  }

  const assertPreparationCurrent = async () => {
    const latest = getRun(runId);
    if (latest?.artifactBundle?.bundleDigest !== retained.ref.bundleDigest)
      throw packageChangedError(runId, 'retained publication snapshot changed during preparation');
    if (
      !latest ||
      (latest.engineState?.generation ?? 0) !== generation ||
      latest.slotId !== slotId ||
      (latest.branch ?? '') !== branch ||
      (headBefore && (await snapshotHeadSha(latest)) !== headBefore) ||
      (reviewSnapshot.headSha && reviewSnapshot.headSha !== headSha)
    )
      throw packageChangedError(
        runId,
        'source or run ownership changed during package preparation',
      );
  };
  const commit = async () => {
    await options?.assertSourceCurrent?.();
    await assertPreparationCurrent();

    if (taskDir) {
      const artifactsDir = path.join(taskDir, 'artifacts');
      await mkdir(path.join(artifactsDir, 'publication-packages'), { recursive: true });
      if (previousPackage?.artifactPath === 'artifacts/pr-package.json') {
        const retained = path.join(
          artifactsDir,
          'publication-packages',
          `retained-${sha256Text(previousPackage.id)}.json`,
        );
        if (!existsSync(retained))
          await writeFile(retained, JSON.stringify(previousPackage, null, 2), {
            encoding: 'utf-8',
            flag: 'wx',
          });
      }
      await writeFile(path.join(taskDir, artifactPath), JSON.stringify(prPackage, null, 2), {
        encoding: 'utf-8',
        flag: 'wx',
      });
    }

    await options?.assertSourceCurrent?.();
    await assertPreparationCurrent();
    if (taskDir) {
      const artifactsDir = path.join(taskDir, 'artifacts');
      await writeFile(
        path.join(artifactsDir, 'pr-package.json'),
        JSON.stringify(prPackage, null, 2),
        'utf-8',
      );
      const markdown = [
        '# PR Package',
        '',
        `- Package: ${prPackage.id}`,
        `- Hash: ${prPackage.packageHash}`,
        `- Branch: ${prPackage.branch || 'unknown'}`,
        `- Head: ${prPackage.headSha ?? 'unknown'}`,
        `- Target: ${prPackage.publicationTarget}`,
        `- Status: ${prPackage.publicationStatus}`,
        `- Reviews: ${reviews.length}/${effectiveRequiredReviewCount(reviewPolicy)}`,
        '',
        '## Draft title',
        prPackage.draftTitle,
        '',
        '## Draft body',
        prPackage.draftBody,
      ].join('\n');
      await writeFile(path.join(taskDir, artifactPath.replace(/\.json$/, '.md')), markdown, {
        encoding: 'utf-8',
        flag: 'wx',
      });
      await writeFile(path.join(taskDir, 'artifacts/pr-package.md'), markdown, 'utf-8');
    }
    const current = getRun(runId)!;
    updateRun(runId, {
      engineState: {
        ...current.engineState,
        publishGate: {
          ...current.engineState?.publishGate,
          packageId: prPackage.id,
          packageHash: prPackage.packageHash,
          packageInputHash: prPackage.packageInputHash,
          reviewSubjectHash: prPackage.reviewSubjectHash,
          packageArtifactPath: artifactPath,
          publicationTarget: target,
          publicationStatus: 'not_published',
          reviewPolicy,
          reviews,
        },
      },
    });
  };
  if (!options?.deferCommit) await commit();
  return {
    completion,
    prPackage,
    reviewPolicy,
    reviews,
    ...(options?.deferCommit ? { commit } : {}),
  };
}

/**
 * Run the full completion pipeline. Called from run-engine's `complete` step.
 * Returns enriched result with boolean flags for each sub-action.
 */
export async function runCompletionPipeline(
  runId: string,
  options?: {
    acceptanceIdentity?: import('./pr-completion-proof.js').PRCompletionTransactionIdentity;
    skipRetrospective?: boolean;
    suppressPrMutation?: boolean;
    forPublication?: boolean;
    publicationComparison?: ReviewDiffSnapshot;
    requireArtifactMirror?: boolean;
    inheritedAcceptance?: InheritedAcceptanceProvenance;
  },
): Promise<CompletionResult> {
  let run = getRun(runId);
  if (!run) throw new Error(`Run not found: ${runId}`);
  const assertAcceptanceCurrent = async () => {
    if (options?.acceptanceIdentity)
      await (
        await import('./pr-completion-proof.js')
      ).assertPRCompletionIdentity(runId, options.acceptanceIdentity);
  };
  await assertAcceptanceCurrent();

  const flags: CompletionResult = {
    ...(options?.inheritedAcceptance ? { inheritedAcceptance: options.inheritedAcceptance } : {}),
    prNumber: null,
    ciRepo: null,
    artifactsCopied: false,
    prCommentPosted: false,
    prTitleUpdated: false,
    prMarkedReady: false,
    retrospectiveCreated: false,
    artifacts: [],
  };
  const adoption = run.engineState?.publishGate?.humanPublicationAdoption;
  if (adoption) return { ...flags, prNumber: adoption.prNumber, ciRepo: adoption.repository };

  // For review-pr: artifacts + review posting are handled by the human-gate step.
  // The complete step only releases the slot and creates the retrospective.
  const isReviewPR = run.flowType === 'review-pr';

  // 0. Copy artifacts from worker repo FIRST (skip for review-pr — already done in review-gate).
  //    Best-effort: completion proceeds even if the mirror copy fails so the
  //    rest of the pipeline (cost extraction, report generation) is not
  //    blocked. The explicit run.refreshMirror capture returns a failure to the
  //    client instead of continuing when the mirror is incomplete.
  if (!isReviewPR) {
    try {
      await timeCompletePhase('capture', () =>
        captureRunOutput(runId, true, true, {
          requireSourceArtifacts: options?.requireArtifactMirror,
          forPublication: options?.forPublication,
          publicationComparison: options?.publicationComparison,
        }),
      );
      flags.artifactsCopied = true;
    } catch (err) {
      if (options?.requireArtifactMirror) {
        throw new PublishPackageRefusedError(
          `Artifact mirror refresh failed; cannot build an authoritative publish package: ${(err as Error).message}`,
          { cause: err },
        );
      }
      console.warn(
        `[run-completion] artifact mirror failed (non-fatal, continuing): ${(err as Error).message}`,
      );
    }
  }

  if (!getRun(runId)?.output?.artifactBundle)
    await timeCompletePhase('capture', () => captureRunOutput(runId, false, true));
  run = getRun(runId) ?? run;

  // 0b. Extract worker session cost
  await timeCompletePhase('sessionCost', () => extractAndPersistSessionCost(runId));

  // 1. Read worker's report from artifacts (now available locally)
  const reportArtifact = await readWorkerReportArtifact(run);
  const report = reportArtifact?.text ?? null;

  // Detect branch from git if not already set on the run. Compare against the
  // project's default_branch (not hardcoded `main`) so projects with custom
  // default branches don't persist their own default as a feature branch.
  if (!run.branch && run.slotId) {
    try {
      const slotVars = await loadSlotVars(run.slotId);
      const pv = await loadProjectVars(run.project).catch(() => null);
      const defaultBranch =
        (pv && getProjectField(pv.projectJson, 'default_branch')) || DEFAULT_BRANCH;
      const result = await execLocal(
        `git -C '${slotVars.remoteRepo}' rev-parse --abbrev-ref HEAD 2>/dev/null`,
      );
      const branch = result.stdout.trim();
      if (branch && branch !== defaultBranch) {
        updateRun(runId, { branch });
        console.log(`[run-completion] detected branch from git: ${branch}`);
      }
    } catch {
      /* non-fatal */
    }
  }

  // Re-read run after potential branch update
  const updatedRun = getRun(runId)!;
  const suppressPrMutation =
    options?.suppressPrMutation ||
    isNoCodeTerminalDisposition(updatedRun.metrics.disposition) ||
    isArtifactOnlyRun(updatedRun);
  if (!suppressPrMutation)
    await timeCompletePhase('deterministicChecks', () => currentDeterministicChecks(updatedRun));

  // Resolve CI repo
  const pv = await loadProjectVars(updatedRun.project).catch(() => null);
  const ciRepo: string | null = (pv?.projectJson as any)?.ci?.repo ?? null;
  flags.ciRepo = ciRepo;
  const inheritedTarget = options?.inheritedAcceptance
    ? (await import('../review/session-mode.js')).reviewPRIdentity(updatedRun, {
        requirePRContext: true,
      })
    : null;
  if (
    options?.inheritedAcceptance &&
    (!inheritedTarget ||
      (ciRepo && ciRepo.toLowerCase() !== inheritedTarget.repository.toLowerCase()))
  )
    throw new GatewayMethodError(
      'RUN_GATE_NOT_READY',
      'Inherited acceptance completion must target the same pull request.',
    );

  // 2. Find PR number
  const prNumber =
    !suppressPrMutation && ciRepo
      ? await timeCompletePhase('findPr', () => findPRNumber(updatedRun, ciRepo))
      : null;
  if (inheritedTarget && prNumber && prNumber !== inheritedTarget.prNumber)
    throw new GatewayMethodError(
      'RUN_GATE_NOT_READY',
      'Inherited acceptance completion resolved a different pull request.',
    );
  flags.prNumber = prNumber;
  if (prNumber) {
    await persistRunPrNumber(runId, prNumber);
  }

  if (
    !suppressPrMutation &&
    BRANCH_PUBLICATION_FLOWS.has(updatedRun.flowType) &&
    ciRepo &&
    prNumber
  ) {
    const headSha = await snapshotHeadSha(updatedRun);
    if (!headSha) throw new Error('Cannot publish completion without a captured HEAD');
    const baseBranch = await publicationBaseForRun(
      updatedRun,
      pv && getProjectField(pv.projectJson, 'default_branch'),
    );
    await timeCompletePhase('push', () => pushPublicationBranch(updatedRun, headSha, baseBranch));
    flags.publishedHeadSha = headSha;
  }

  // 3. Post PR completion comment with metrics + report (skip for review-pr — post-review.sh handles it)
  // Gate on a non-empty worker report so runs that never wrote
  // artifacts/report.md (cancelled, crashed, short-circuited) don't spam the
  // PR with metadata-only comments whose `Worker report` collapsible reads
  // "No report available." — each run has a unique short-id so the body-dedup
  // check at postPRComment can't catch these.
  // Required inherited provenance is separate from the optional report. Its
  // comment contains only the proof receipt unless report publication is enabled.
  //
  // We deliberately do NOT gate on `run.status === 'done'` here — this helper
  // runs inside the `complete` step, and startRun() doesn't flip the run to
  // `done` until the whole pipeline returns, so status is `completing` during
  // this call. The fact that we reached step 3 is itself the evidence we need.
  const reportIsSubstantive = typeof report === 'string' && report.trim().length > 0;
  const shouldPostReport = shouldPostWorkerReportComment(
    run.flowType,
    reportArtifact?.fileName,
    pv?.projectJson.ci?.post_worker_report_comment === true,
  );
  const commentRepo = inheritedTarget?.repository ?? ciRepo;
  const commentNumber = inheritedTarget?.prNumber ?? prNumber;
  const commentReport =
    shouldPostReport && ciRepo && prNumber && reportIsSubstantive ? report : null;
  if (
    !isReviewPR &&
    commentRepo &&
    commentNumber &&
    (commentReport || options?.inheritedAcceptance)
  ) {
    await assertAcceptanceCurrent();
    try {
      flags.prCommentPosted = await timeCompletePhase('prComment', () =>
        postPRComment(run, commentReport, commentRepo, commentNumber, {
          failOnError: Boolean(options?.inheritedAcceptance),
          inheritedAcceptance: options?.inheritedAcceptance,
        }),
      );
    } catch (error) {
      if (!options?.inheritedAcceptance) throw error;
      // Required provenance is a completion prerequisite. Preserve this run's
      // checkout and proof so replay can reconcile a lost acknowledgement.
      throw new GatewayMethodError(
        'RUN_GATE_NOT_READY',
        `Inherited acceptance provenance could not be recorded: ${error instanceof Error ? error.message : String(error)}`,
        {
          details: { inheritedAcceptance: options.inheritedAcceptance },
          userAction: 'Fix GitHub publication access, then replay complete on this run.',
        },
      );
    }
  } else if (!isReviewPR && shouldPostReport && ciRepo && prNumber) {
    console.log(
      `[run-completion] skipping pr-comment for ${runId.slice(0, 8)}: status=${run.status} report=${reportIsSubstantive ? 'present' : 'missing'}`,
    );
  }

  // 4. Update PR title with proper conventional commit format (skip for review-pr — author owns title)
  if (!isReviewPR && ciRepo && prNumber) {
    await assertAcceptanceCurrent();
    try {
      await timeCompletePhase('prTitle', () => updatePRTitle(run, ciRepo, prNumber));
      flags.prTitleUpdated = true;
    } catch (err) {
      if (err instanceof PublicationSecretError) throw err;
      /* tracked via flag */
    }
  }

  // 5. Upload artifacts (screenshots, videos) to artifacts repo
  let artifactUrls = new Map<string, string>();
  let completionEvidenceSelection: string[] | undefined;
  if (!isReviewPR && prNumber && run.taskFile) {
    await assertAcceptanceCurrent();
    const published = await timeCompletePhase('evidenceUpload', async () => {
      const { manifest, inventory } = await readCurrentPackageEvidence(updatedRun);
      return publishSelectedEvidence(
        updatedRun,
        prNumber,
        {
          selectedEvidenceKeys: allSelectedEvidenceKeysForPublication(inventory),
          evidenceManifest: inventory,
          trustedEvidenceManifest: manifest,
        },
        undefined,
        flags.publishedHeadSha ?? (await snapshotHeadSha(updatedRun)),
      );
    });
    artifactUrls = published.artifactUrls;
    completionEvidenceSelection = published.selectedEvidenceKeys;
  }

  // 6. For flows with ci-watch: rewrite PR body + check author checklist, then mark ready.
  if (!isReviewPR && ciRepo && prNumber) {
    await assertAcceptanceCurrent();
    // Replace local artifact paths with uploaded URLs + auto-check author checklist boxes.
    // Fail-closed and ordered before markPRReady: a sanitization failure must leave the
    // PR in draft rather than publish a body that still exposes local-only paths.
    await timeCompletePhase('prBody', () =>
      postProcessPRBody(updatedRun, ciRepo, prNumber, artifactUrls, completionEvidenceSelection, {
        failOnError: true,
      }),
    );
    if (shouldMarkReadyAfterCompletion(updatedRun)) {
      await assertAcceptanceCurrent();
      try {
        await timeCompletePhase('markReady', () => markPRReady(ciRepo, prNumber));
        flags.prMarkedReady = true;
      } catch {
        /* tracked via flag */
      }
    }
  }

  const publishedHeadSha = flags.publishedHeadSha;
  if (publishedHeadSha)
    await timeCompletePhase('remoteHeadCheck', () =>
      assertPublicationRemoteHead(updatedRun, publishedHeadSha),
    );
  if (!suppressPrMutation && ciRepo && prNumber)
    await timeCompletePhase('recordPublication', () =>
      recordRunPRPublication(runId, ciRepo, prNumber),
    );

  // 6. Create retrospective decision for user review
  //    Skipped when flow has ci-watch (retrospective moves there) or human-gate (serves as quality check)
  if (!options?.skipRetrospective) {
    await timeCompletePhase('retrospective', () => createRetrospective(run, report));
    flags.retrospectiveCreated = true;
  }

  // 7. List the captured inventory, including media already released from staging.
  if (run.taskFile) {
    flags.artifacts = (await retainedRunArtifactManifest(run)).filter((artifact) =>
      artifact.path.startsWith('artifacts/'),
    );
  }

  return flags;
}

export async function createPrFromApprovedPackage(
  run: Run,
  ciRepo: string,
  prPackage: ReadyGatePrPackage,
  emit: PublishProgressEmitter = () => {},
): Promise<number | null> {
  if (!run.slotId) throw new Error('cannot publish a local-first PR without an assigned slot');
  const vars = await loadSlotVars(run.slotId);
  const pv = await loadProjectVars(run.project).catch(() => null);
  const base = await assertPreparedPublicationBaseCurrent(
    getRun(run.id) ?? run,
    prPackage,
    pv && getProjectField(pv.projectJson, 'default_branch'),
  );
  if (prPackage.headSha) {
    const head = (
      await execOnSlot(vars, `git -C ${shellQuote(vars.remoteRepo)} rev-parse HEAD 2>/dev/null`, {
        timeout: 15_000,
      })
    ).stdout.trim();
    if (!head || head !== prPackage.headSha) {
      throw new Error(
        `Package HEAD drift before PR creation: approved ${prPackage.headSha.slice(0, 12)} but live HEAD is ${head ? head.slice(0, 12) : 'unknown'}`,
      );
    }
  }
  if (!prPackage.branch?.trim()) throw new Error('approved package is missing a branch');
  await assertCommitSignatures(vars, `refs/remotes/origin/${base}`, prPackage.headSha || 'HEAD');
  await pushPublicationBranch(run, prPackage.headSha, base, prPackage.branch, emit);

  emit('substep', { name: 'gh-pr-create', detail: `Opening draft PR for ${prPackage.branch}` });
  // Always create local-first PRs as draft while artifact upload/body rewrite is
  // still pending. Ready publication marks it ready only after the final body is
  // rewritten with uploaded evidence URLs.
  const prUrl = await github.prCreate(
    ciRepo,
    {
      base,
      head: prPackage.branch,
      title: pendingPublicationTitle(prPackage),
      body: pendingPublicationBody(prPackage),
      draft: true,
    },
    { force: true },
  );
  const match = typeof prUrl === 'string' ? prUrl.match(/\/pull\/(\d+)/) : null;
  if (match) return Number(match[1]);
  // This fallback only runs when `pr create` returned a URL without /pull/<n>.
  // It is still the publication path, so it may not settle on a merged PR the
  // package did not ship.
  return findPRNumber(run, ciRepo, {
    excludeMerged: true,
    publicationHeadSha: prPackage.headSha,
  });
}

function pendingPublicationTitle(prPackage: ReadyGatePrPackage): string {
  return `chore: prepare farmslot publication ${prPackage.id}`;
}

function pendingPublicationBody(prPackage: ReadyGatePrPackage): string {
  return [
    '## Summary',
    `Farmslot is preparing publication package ${prPackage.id}.`,
    '',
    'Validated evidence links have not been finalized yet. Farmslot will replace this placeholder before publication is marked ready.',
  ].join('\n');
}

async function isPendingDraftOwnedByPackage(
  ciRepo: string,
  prNumber: number,
  prPackage: ReadyGatePrPackage,
): Promise<boolean> {
  let view: Record<string, unknown>;
  try {
    view = await github.prView(ciRepo, prNumber, ['isDraft', 'title', 'body']);
  } catch (err) {
    // Transient GitHub read error must abort retryably before editing the draft PR so
    // the placeholder title/body stay intact and replay can still resume post_pr_create.
    throw new Error(
      `Cannot verify ownership of PR #${prNumber} for pending post_pr_create hook before editing the PR; retry finalize once GitHub is reachable: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const title = typeof view.title === 'string' ? view.title : '';
  const body = typeof view.body === 'string' ? view.body : '';
  return (
    Boolean(view.isDraft) &&
    title === pendingPublicationTitle(prPackage) &&
    body.includes(`Farmslot is preparing publication package ${prPackage.id}.`)
  );
}

async function applyApprovedPrTitle(
  ciRepo: string,
  prNumber: number,
  prPackage: ReadyGatePrPackage,
): Promise<void> {
  await github.prEdit(ciRepo, prNumber, { title: prPackage.draftTitle }, { force: true });
}

/**
 * Post-approval publication phase. This is the only fix-bug v1 helper that is
 * allowed to create/update PR surfaces, post comments, upload evidence, rewrite
 * PR body, or mark ready.
 */
/** Sub-step emitter for finalize progress UI. Each phase boundary fires
 *  `('substep', { name, detail })` so the engine can update step.detail in
 *  real time and the operator sees what's running instead of a blank
 *  "Finalizing…" while GitHub calls round-trip. */
export type PublishProgressEmitter = (
  event: string,
  payload: { name?: string; detail?: string },
) => void;

export async function publishCompletionPackage(
  runId: string,
  approvedPackage: ReadyGatePrPackage,
  options?: {
    publicationTarget?: PublicationTarget;
    comment?: string;
    selectedEvidenceKeys?: string[];
    emit?: PublishProgressEmitter;
  },
): Promise<PublishCompletionPackageResult> {
  const emit: PublishProgressEmitter = options?.emit ?? (() => {});
  const run = getRun(runId);
  if (!run) throw new Error(`Run not found: ${runId}`);
  const already = publicationStatusForRun(run);
  const target = options?.publicationTarget ?? approvedPackage.publicationTarget ?? 'draft';
  const flags: PublishCompletionPackageResult = {
    prNumber: run.prNumber ?? null,
    ciRepo: null,
    artifactsCopied: true,
    prCommentPosted: false,
    prTitleUpdated: false,
    prMarkedReady: false,
    retrospectiveCreated: false,
    artifacts: run.taskFile ? await scanArtifacts(path.dirname(run.taskFile)) : [],
    publicationTarget: target,
    publicationStatus: already,
    packageHash: approvedPackage.packageHash,
    bodyPostProcessed: false,
  };
  if (isPublishedStatus(already) && run.prNumber) {
    flags.ciRepo = run.engineState?.publishGate?.humanPublicationAdoption?.repository ?? null;
    const recordedHook = run.engineState?.publishGate?.postPrCreateHook;
    flags.publishedHeadSha =
      recordedHook?.status === 'completed' &&
      recordedHook.prNumber === run.prNumber &&
      recordedHook.approvedHeadSha === approvedPackage.headSha &&
      recordedHook.adoptedHeadSha
        ? recordedHook.adoptedHeadSha
        : approvedPackage.headSha;
    return flags;
  }

  updateRun(runId, {
    engineState: {
      ...run.engineState,
      publishGate: {
        ...run.engineState?.publishGate,
        publicationTarget: target,
        publicationStatus: 'pending_publish',
        approvedPackageHash: approvedPackage.packageHash,
        approvedAt: approvedPackage.approvedAt ?? new Date().toISOString(),
      },
    },
  });

  try {
    await assertPublicationTextSafe(
      approvedPackage.draftTitle,
      approvedPackage.draftBody,
      options?.comment ?? '',
    );
    emit('substep', { name: 'load-project-vars', detail: 'Loading project config' });
    const pv = await loadProjectVars(run.project).catch(() => null);
    const ciRepo: string | null = (pv?.projectJson as any)?.ci?.repo ?? null;
    flags.ciRepo = ciRepo;
    if (!ciRepo) throw new Error('no ci.repo configured');
    const baseBranch = await assertPreparedPublicationBaseCurrent(
      run,
      approvedPackage,
      pv && getProjectField(pv.projectJson, 'default_branch'),
    );
    // The approved body was completed against the slot's template at
    // preparation; GitHub's current base template is re-read here only to
    // report drift, never to block a publication the operator approved.
    const prTemplate = await readGitHubPrTemplate(ciRepo, baseBranch);
    const reportTemplateDrift = (body: string, stage: string) => {
      if (!prTemplate) return;
      const drift = conformPrBodyToTemplate(body, prTemplate);
      if (drift.added.length === 0 && drift.outOfOrder.length === 0) return;
      console.warn(
        `[run-completion] run ${run.id.slice(0, 8)} — ${stage}: PR body differs from ${prTemplate.path}` +
          (drift.added.length > 0 ? `; missing ${drift.added.join(', ')}` : '') +
          (drift.outOfOrder.length > 0 ? `; out of order ${drift.outOfOrder.join(', ')}` : ''),
      );
    };
    const publicationPackage = {
      ...approvedPackage,
      draftBody: withPublicationProvenance(run, approvedPackage.draftBody),
    };
    reportTemplateDrift(publicationPackage.draftBody, 'approved package');

    const approvedSelectedEvidenceKeys =
      options?.selectedEvidenceKeys ?? approvedPackage.selectedEvidenceKeys ?? [];
    const evidenceManifest = await readFrozenPublicationManifest(
      run,
      approvedPackage.evidenceManifest ?? [],
      approvedPackage.artifactBundle,
    );
    const publishableSelectedEvidenceKeys = assertPublicationEvidenceSelection({
      selectedEvidenceKeys: approvedSelectedEvidenceKeys,
      evidenceManifest: approvedPackage.evidenceManifest ?? [],
      trustedEvidenceManifest: evidenceManifest,
    });
    let selectedEvidenceKeys = publishableSelectedEvidenceKeys;
    await verifyFrozenPublicationEvidence(
      run,
      approvedPackage.evidenceManifest ?? [],
      selectedEvidenceKeys,
      approvedPackage.artifactBundle,
      approvedPackage.headSha,
      approvedPackage.reviewSnapshot,
    );

    const persistPostPrCreateState = async (
      patch: {
        status: 'pending' | 'completed';
        approvedHeadSha: string;
        prNumber?: number;
        completedAt?: string;
        adoptedHeadSha?: string;
      },
      requireDurable = false,
    ) => {
      const currentRun = getRun(runId) ?? run;
      const updated = updateRun(runId, {
        engineState: {
          ...currentRun.engineState,
          publishGate: {
            ...currentRun.engineState?.publishGate,
            postPrCreateHook: patch,
          },
        },
      });
      await persistRunNow(
        updated ?? getRun(runId) ?? currentRun,
        'post-pr-create-hook',
        requireDurable,
      );
    };

    let existingHookState = (getRun(runId) ?? run).engineState?.publishGate?.postPrCreateHook;
    let publishedHeadSha =
      existingHookState &&
      existingHookState.status === 'completed' &&
      existingHookState.approvedHeadSha === approvedPackage.headSha &&
      existingHookState.adoptedHeadSha
        ? existingHookState.adoptedHeadSha
        : approvedPackage.headSha;

    // Only reconcile an already-pushed pending hook commit once the PR number has been
    // bound to this run (never for an unowned pre-create intent that never ran the hook).
    if (
      existingHookState?.status === 'pending' &&
      existingHookState.prNumber !== undefined &&
      existingHookState.approvedHeadSha === approvedPackage.headSha &&
      approvedPackage.headSha &&
      approvedPackage.branch &&
      run.slotId
    ) {
      const vars = await loadSlotVars(run.slotId);
      const reconciled = await verifyAdoptedPostPrCreateHead(
        vars,
        approvedPackage.branch,
        approvedPackage.headSha,
        {
          verifySignatures: (slotVars, baseRef, headRef) =>
            assertCommitSignatures(slotVars, baseRef, headRef),
        },
      );
      if (reconciled.adopted) {
        publishedHeadSha = reconciled.headSha;
        existingHookState = {
          ...existingHookState,
          status: 'completed',
          completedAt: new Date().toISOString(),
          adoptedHeadSha: reconciled.headSha,
        };
        await persistPostPrCreateState(existingHookState, true);
      }
    }

    emit('substep', { name: 'resolve-pr-number', detail: `Resolving PR number against ${ciRepo}` });
    let prNumber = await findPRNumber(run, ciRepo, {
      noRetry: true,
      excludeMerged: true,
      publicationHeadSha: publishedHeadSha,
    });
    let prCreated = false;
    if (!prNumber) {
      if (
        approvedPackage.headSha &&
        approvedPackage.branch &&
        pv?.projectJson.hooks?.post_pr_create
      ) {
        // Sync durable intent to disk BEFORE opening the draft PR so a crash right after
        // GitHub creates the PR still resumes `hooks.post_pr_create` on replay.
        existingHookState = {
          status: 'pending',
          approvedHeadSha: approvedPackage.headSha,
        };
        await persistPostPrCreateState(existingHookState, true);
      }
      emit('substep', { name: 'create-pr', detail: `Creating draft PR on ${ciRepo}` });
      prNumber = await createPrFromApprovedPackage(run, ciRepo, publicationPackage, emit);
      prCreated = Boolean(prNumber);
    } else {
      await pushPublicationBranch(run, publishedHeadSha, baseBranch, approvedPackage.branch, emit);
    }
    if (!prNumber) throw new Error('publication could not resolve or create a PR number');
    flags.prNumber = prNumber;
    emit('substep', {
      name: 'record-pr',
      detail: `Recording PR #${prNumber} and the worker report`,
    });
    await persistRunPrNumber(runId, prNumber);

    let resumePendingHook = false;
    if (
      !prCreated &&
      existingHookState?.status === 'pending' &&
      existingHookState.approvedHeadSha === approvedPackage.headSha
    ) {
      if (existingHookState.prNumber !== undefined) {
        resumePendingHook = existingHookState.prNumber === prNumber;
      } else {
        // Crash occurred after persisting pre-create intent but before recording prNumber:
        // prove the discovered draft PR was opened by this exact publication package before
        // binding post_pr_create to it (never hijack a third-party PR on the same branch).
        resumePendingHook = await isPendingDraftOwnedByPackage(ciRepo, prNumber, approvedPackage);
      }
    }

    if (
      (prCreated || resumePendingHook) &&
      approvedPackage.headSha &&
      approvedPackage.branch &&
      pv?.projectJson.hooks?.post_pr_create
    ) {
      await persistPostPrCreateState(
        {
          status: 'pending',
          approvedHeadSha: approvedPackage.headSha,
          prNumber,
        },
        true,
      );
      const hookOutcome = await runPostPrCreateHook(
        run,
        pv,
        {
          prNumber,
          ciRepo,
          branch: approvedPackage.branch,
          baseBranch,
          headSha: approvedPackage.headSha,
          verifySignatures: (vars, baseRef, headRef) =>
            assertCommitSignatures(vars, baseRef, headRef),
        },
        emit,
      );
      publishedHeadSha = hookOutcome.headSha;
      if (hookOutcome.completed) {
        await persistPostPrCreateState(
          {
            status: 'completed',
            prNumber,
            approvedHeadSha: approvedPackage.headSha,
            completedAt: new Date().toISOString(),
            ...(hookOutcome.adopted ? { adoptedHeadSha: hookOutcome.headSha } : {}),
          },
          true,
        );
      }
    } else if (
      existingHookState?.status === 'completed' &&
      existingHookState.approvedHeadSha === approvedPackage.headSha &&
      existingHookState.prNumber !== prNumber
    ) {
      await persistPostPrCreateState({
        ...existingHookState,
        prNumber,
      });
    }

    const latestRun = getRun(runId) ?? run;
    const reportArtifact = await readWorkerReportArtifact(latestRun);
    const report = reportArtifact?.text ?? null;
    const reportIsSubstantive = typeof report === 'string' && report.trim().length > 0;
    if (
      reportIsSubstantive &&
      shouldPostWorkerReportComment(
        latestRun.flowType,
        reportArtifact?.fileName,
        pv?.projectJson.ci?.post_worker_report_comment === true,
      )
    ) {
      emit('substep', {
        name: 'post-worker-report',
        detail: `Posting worker report to PR #${prNumber}`,
      });
      flags.prCommentPosted = await postPRComment(latestRun, report, ciRepo, prNumber, {
        failOnError: true,
      });
    }
    if (options?.comment?.trim()) {
      emit('substep', {
        name: 'post-operator-comment',
        detail: `Posting operator comment to PR #${prNumber}`,
      });
      await github.prComment(ciRepo, prNumber, options.comment, { force: true });
    }

    emit('substep', {
      name: 'upload-artifacts',
      detail: `Uploading ${selectedEvidenceKeys.length} evidence artifact(s)`,
    });
    const publishedEvidence = await publishSelectedEvidence(
      latestRun,
      prNumber,
      {
        selectedEvidenceKeys,
        evidenceManifest: approvedPackage.evidenceManifest ?? [],
        trustedEvidenceManifest: evidenceManifest,
      },
      approvedPackage.artifactBundle,
      approvedPackage.headSha,
      approvedPackage.reviewSnapshot,
    );
    const artifactUrls = publishedEvidence.artifactUrls;
    selectedEvidenceKeys = publishedEvidence.selectedEvidenceKeys;
    flags.artifacts = latestRun.taskFile
      ? await retainedRunArtifactManifest(latestRun, approvedPackage.artifactBundle)
      : [];

    emit('substep', {
      name: 'post-process-pr-body',
      detail: `Rewriting PR #${prNumber} body with artifact links`,
    });
    const postedBody = await postProcessPRBody(
      latestRun,
      ciRepo,
      prNumber,
      artifactUrls,
      selectedEvidenceKeys,
      {
        failOnError: true,
        baseBody: publicationPackage.draftBody,
        evidenceManifest,
        beforeAttemptAttestationIds: approvedPackage.beforeAttemptAttestationIds ?? [],
        validateBody: async (body) => {
          await verifyFrozenPublicationEvidence(
            latestRun,
            approvedPackage.evidenceManifest ?? [],
            selectedEvidenceKeys,
            approvedPackage.artifactBundle,
            approvedPackage.headSha,
            approvedPackage.reviewSnapshot,
          );
          if (prTemplate) reportTemplateDrift(body, 'published body');
        },
      },
    );
    flags.bodyPostProcessed = true;

    emit('substep', { name: 'apply-pr-title', detail: `Updating PR #${prNumber} title` });
    await applyApprovedPrTitle(ciRepo, prNumber, approvedPackage);
    flags.prTitleUpdated = true;
    if (postedBody !== null) {
      flags.publishedDescription = {
        draftTitle: approvedPackage.draftTitle,
        draftBody: postedBody,
      };
    }

    if (target === 'ready') {
      // Verify origin matches the expected published HEAD BEFORE every draft -> ready
      // promotion, so neither a rejected hook commit nor a concurrent push during
      // artifact upload / PR body edit can ever be promoted to Ready.
      emit('substep', {
        name: 'verify-head-before-ready',
        detail: `Checking origin matches ${approvedPackage.branch} before marking PR #${prNumber} ready`,
      });
      await assertPublicationRemoteHead(run, publishedHeadSha, approvedPackage.branch);
      emit('substep', {
        name: 'mark-pr-ready',
        detail: `Marking PR #${prNumber} ready for review`,
      });
      await markPRReady(ciRepo, prNumber);
      flags.prMarkedReady = true;
    }

    const publicationStatus: PublicationStatus =
      target === 'ready' ? 'published_ready' : 'published_draft';
    flags.publicationStatus = publicationStatus;
    // Verify origin again after ready promotion before recording published_ready / graded head.
    emit('substep', {
      name: 'verify-published-head',
      detail: `Checking origin still has the published ${approvedPackage.branch}`,
    });
    await assertPublicationRemoteHead(run, publishedHeadSha, approvedPackage.branch);
    flags.publishedHeadSha = publishedHeadSha;
    emit('substep', {
      name: 'record-publication',
      detail: `Recording PR #${prNumber} as published`,
    });
    await recordRunPRPublication(runId, ciRepo, prNumber, {
      gate: {
        publicationTarget: target,
        publicationStatus,
        approvedPackageHash: approvedPackage.packageHash,
        prNumber,
      },
    });
    return flags;
  } catch (err) {
    const latest = getRun(runId) ?? run;
    updateRun(runId, {
      engineState: {
        ...latest.engineState,
        publishGate: {
          ...latest.engineState?.publishGate,
          publicationTarget: target,
          publicationStatus: 'publish_failed',
        },
      },
    });
    throw err;
  }
}
