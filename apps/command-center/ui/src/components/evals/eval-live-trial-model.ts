// One live trial of this gateway as the compare workbench reads it: the run, its result package and
// its recorded recipe evidence. What a run does not say stays null.
import {
  createEvidenceReviewModel,
  type EvidenceReviewModel,
} from '@farmslot/adapter-sdk/evidence';
import {
  EVAL_COMPARE_NO_METRICS,
  type EvalBenchPatch,
  type EvalBlindTrial,
  type EvalCompareCriterion,
  type EvalCompareFinding,
  type EvalCompareMetrics,
  evalCompareProof,
  type EvalCompareReview,
  type EvalCompareSubject,
  evalRunFixRounds,
  evalRunHarnessProfile,
  evalRunIdentityView,
  evalRunModel,
  evalTotalInputTokens,
  type FamilyObservabilityArtifact,
  isTerminalRunStatus,
  type ResultPackageManifest,
  type ReviewIssue,
  type Run,
  type RunnerSessionUsage,
  type RunRecipeRunsForRunResult,
} from '@farmslot/protocol';
import {
  priorRunSessions,
  runCostBreakdown,
  runCostReceipts,
  type RunVisualEvidence,
  selectRunVisualEvidence,
} from '@farmslot/review-dispatch';

import { collectRunEvidenceArtifacts } from '../runs/run-utils.js';
import { isWorkspaceDiffArtifact } from '../workspace/workspace-artifacts.js';

export interface EvalTrialEvidence {
  model: EvidenceReviewModel | null;
  visual: RunVisualEvidence<FamilyObservabilityArtifact>;
  criteria: EvalCompareCriterion[];
  steps: { passed: number; total: number } | null;
}

const evidenceOf = new WeakMap<
  Run,
  { recipes: RunRecipeRunsForRunResult | undefined; evidence: EvalTrialEvidence }
>();

/**
 * The two commits a trial's before and after captures must show to be a pair: its blind base and the
 * output compared here. Captures of any other revision stay single.
 */
function trialSnapshot(run: Run): { baseSha: string; headSha: string } | undefined {
  const source = evalTrialPatchSource(run);
  return source?.baseSha && source.headSha
    ? { baseSha: source.baseSha, headSha: source.headSha }
    : undefined;
}

/** The captures and the judged criteria of a run, from the reads run detail makes. */
export function evalTrialEvidence(
  run: Run,
  recipes: RunRecipeRunsForRunResult | undefined,
): EvalTrialEvidence {
  const held = evidenceOf.get(run);
  if (held && held.recipes === recipes) return held.evidence;
  const recorded = recipes?.recordedEvidence;
  const model = recorded
    ? createEvidenceReviewModel({
        context: 'run-detail',
        package: recorded.input,
        captureLinks: recorded.captureLinks,
        contractVersion: recorded.contractVersion,
        comparisonSnapshot: recorded.comparisonSnapshot ?? trialSnapshot(run),
        artifacts: recorded.report?.artifactManifest,
        readErrors: recorded.errors,
        artifactPrefix: recorded.artifactPrefix,
        packagePath: recorded.packagePath,
      })
    : null;
  const occurrences = model?.currentOccurrences ?? [];
  const evidence: EvalTrialEvidence = {
    model,
    visual: selectRunVisualEvidence({
      runArtifacts: collectRunEvidenceArtifacts(run),
      recipeRuns: recipes?.recipeRuns ?? [],
      selectedRecipeRunId: recipes?.selectedRecipeRunId,
      model,
    }),
    criteria: (model?.claims ?? []).map((claim) => ({
      id: claim.id,
      text: claim.text,
      verdict: claim.status?.verdict ?? null,
      proof: evalCompareProof(claim.status?.verdict),
      proofMode: claim.status?.proofMode ?? claim.proofMode ?? null,
      timing: claim.timing ?? null,
      evidence: claim.evidence.map(({ path }) => path),
      steps: claim.occurrences.map(({ intent, action, nodeId, ok }) => ({
        label: intent || action || nodeId,
        passed: ok,
      })),
    })),
    steps: occurrences.length
      ? { passed: occurrences.filter(({ ok }) => ok).length, total: occurrences.length }
      : null,
  };
  evidenceOf.set(run, { recipes, evidence });
  return evidence;
}

export interface EvalTrialPatchSource {
  /** Null when there is nothing to read: the output changes nothing, or its patch was not kept. */
  path: string | null;
  baseSha: string | null;
  headSha: string | null;
  /** Digest of the frozen bytes; null for a patch no freeze recorded. */
  sha256: string | null;
  /** The retained copy frozen with the output, which a later capture cannot replace. */
  bundleDigest?: string;
  /** Why a frozen output has no patch; `no-source-diff` when it changes nothing. */
  missingReason?: string;
  note: string;
}

type FrozenOutput = Pick<
  NonNullable<EvalBlindTrial['firstOutput']>,
  'headSha' | 'diffSha256' | 'diff' | 'artifactBundle'
>;

const patchSource = (
  { headSha, diffSha256, diff, artifactBundle }: FrozenOutput,
  baseSha: string | null,
  note: string,
): EvalTrialPatchSource => ({
  path: diff.artifactPath ?? null,
  baseSha: diff.baseSha ?? baseSha,
  headSha,
  sha256: diffSha256,
  bundleDigest: artifactBundle?.bundleDigest,
  missingReason: diff.missingReason,
  note,
});

/** The newest output of a trial: after its fix rounds, else its frozen first output. */
export function evalTrialPatchSource(run: Run): EvalTrialPatchSource | null {
  const blind = run.engineState?.evalExperiment?.blind;
  const baseSha = blind?.baseSha ?? run.startRef?.resolvedSha ?? null;
  const turn = blind?.fixTurn;
  const count = turn?.retryCount || 1;
  const rounds = `${count} fix round${count === 1 ? '' : 's'}`;
  if (turn?.finalOutput)
    return patchSource(turn.finalOutput, baseSha, `Final output, after ${rounds}`);
  if (blind?.firstOutput)
    return patchSource(
      blind.firstOutput,
      baseSha,
      `First output, as frozen for the judge${turn?.delivered ? `; the output after ${rounds} was not captured` : ''}`,
    );
  const artifact = collectRunEvidenceArtifacts(run).find(isWorkspaceDiffArtifact);
  return artifact
    ? {
        path: artifact.path,
        baseSha,
        headSha: null,
        sha256: null,
        note: 'Workspace diff retained by the run',
      }
    : null;
}

const findingOf = ({ severity, file, line, description }: ReviewIssue): EvalCompareFinding => ({
  severity: severity ?? 'Unclassified',
  text: description,
  cause: null,
  evidence: file ? `${file}${line ? `:${line}` : ''}` : null,
  sharedWithOriginal: null,
});

const reviewOutput = (run: Run): { verdict: string; issues: ReviewIssue[] } | null => {
  const outputs = run.steps.filter(({ name }) => name === 'review').at(-1)?.outputs;
  const verdict: unknown = outputs?.verdict;
  if (typeof verdict !== 'string') return null;
  const issues: unknown = outputs?.issues;
  return {
    verdict,
    issues: Array.isArray(issues)
      ? issues.filter(
          (issue): issue is ReviewIssue =>
            typeof issue === 'object' && issue !== null && 'description' in issue,
        )
      : [],
  };
};

/** The judge's review of the first output, then each re-review after a fix round. */
export function evalTrialReviews(run: Run): EvalCompareReview[] {
  const blind = run.engineState?.evalExperiment?.blind;
  const attempts = blind?.fixTurn?.attempts ?? blind?.fixTurnRounds?.attempts ?? [];
  if (attempts.length)
    return attempts.map(({ verdict, issues = [] }, index) => ({
      label: index ? `Re-review ${index}` : 'First output',
      verdict,
      findings: issues.map(findingOf),
    }));
  const judged = reviewOutput(run);
  return judged
    ? [{ label: 'First output', verdict: judged.verdict, findings: judged.issues.map(findingOf) }]
    : [];
}

const isReviewer = ({ role }: RunnerSessionUsage) => role === 'review';

function sum(
  rows: readonly RunnerSessionUsage[],
  read: (row: RunnerSessionUsage) => number | null | undefined,
): number | null {
  const values = rows.map(read).filter((value): value is number => typeof value === 'number');
  // A part of the sessions is not their total.
  return values.length && values.length === rows.length ? values.reduce((a, b) => a + b, 0) : null;
}

function trialMetrics(run: Run, result: ResultPackageManifest | undefined): EvalCompareMetrics {
  const { metrics } = run;
  const receipts = runCostReceipts(run);
  const worker = receipts.filter((row) => !isReviewer(row));
  const review = runCostBreakdown(receipts, priorRunSessions(run)).byPhase.get('Review');
  const toMinutes = (ms: number | null | undefined) => (ms == null ? null : ms / 60_000);
  const outputTokens = metrics.sessionOutputTokens ?? sum(worker, (row) => row.outputTokens);
  const totalTokens = metrics.sessionTotalTokens ?? sum(worker, (row) => row.totalTokens);
  return {
    ...EVAL_COMPARE_NO_METRICS,
    firstMinutes: toMinutes(result?.metrics?.durationMs),
    totalMinutes: toMinutes(metrics.durationMs),
    turns: metrics.sessionTurns ?? sum(worker, (row) => row.turns),
    toolCalls: metrics.sessionToolCalls ?? sum(worker, (row) => row.toolUsage?.toolCalls),
    compactions: sum(worker, (row) => row.toolUsage?.compactions),
    inputTokens: metrics.sessionInputTokens ?? sum(worker, (row) => row.inputTokens),
    outputTokens,
    cacheReadTokens: metrics.sessionCacheRead ?? sum(worker, (row) => row.cacheRead),
    cacheWriteTokens: metrics.sessionCacheCreation ?? sum(worker, (row) => row.cacheCreation),
    reasoningTokens: sum(worker, (row) => row.reasoningOutputTokens),
    totalInputTokens: evalTotalInputTokens({ totalTokens, outputTokens }),
    meteredUsd: sum(worker, (row) => row.providerReportedCostUsd),
    apiValueUsd: metrics.costEstimate ?? sum(worker, (row) => row.costUsd),
    reviewerUsd: review && !review.missing && !review.unpriced ? review.subtotal : null,
  };
}

function trialLibraries(run: Run): string {
  const selection = run.engineState?.evalExperiment?.recipeLibraries;
  if (!selection) return "The project's own libraries";
  if (!selection.requested.length) return 'No recipes';
  const pinned = new Map(selection.pinned?.map(({ name, head }) => [name, head]));
  return selection.requested
    .map((name) => {
      const revision =
        pinned.get(name) ?? selection.resolved.find((source) => source.name === name)?.revision;
      return revision ? `${name} @ ${revision.slice(0, 12)}` : name;
    })
    .join(', ');
}

export interface EvalLiveTrialReads {
  run: Run;
  result?: ResultPackageManifest;
  recipes?: RunRecipeRunsForRunResult;
  patch: EvalBenchPatch;
  host: string | null;
}

export function evalLiveSubject(reads: EvalLiveTrialReads): EvalCompareSubject {
  const { run, result, patch, host } = reads;
  const experiment = run.engineState?.evalExperiment;
  const view = evalRunIdentityView(run);
  const evidence = evalTrialEvidence(run, reads.recipes);
  const reviews = evalTrialReviews(run);
  const rounds = evalRunFixRounds(run);
  const source = evalTrialPatchSource(run);
  const eligibility = result?.comparisonEligibility;
  const model = evalRunModel(run);
  const runner = run.metrics.runner ?? null;
  return {
    id: run.id,
    kind: 'live',
    label: view?.trialLabel || view?.arm || run.variant || run.id.slice(0, 8),
    arm: [runner, model, view?.trialLabel ? view.arm : null].filter(Boolean).join(' · '),
    status: run.status,
    done: run.status === 'done',
    settled: isTerminalRunStatus(run.status),
    patch,
    patchNote: source?.note ?? null,
    baseSha: source?.baseSha ?? experiment?.blind?.baseSha ?? run.startRef?.resolvedSha ?? null,
    headSha: source?.headSha ?? experiment?.blind?.firstOutput?.headSha ?? null,
    metrics: trialMetrics(run, result),
    costNote: null,
    firstVerdict: reviews[0]?.verdict ?? null,
    finalVerdict: experiment?.blind?.fixTurn?.verdict ?? reviews.at(-1)?.verdict ?? null,
    vsMerged: null,
    mergeable: null,
    eligibility: eligibility
      ? [eligibility.status, eligibility.reason].filter(Boolean).join(': ')
      : null,
    fixRounds: rounds && { used: rounds.used, max: rounds.max },
    reviews,
    criteria: evidence.criteria,
    criteriaNote: evidence.criteria.length ? null : 'No acceptance criteria recorded.',
    recipeSteps: evidence.steps,
    harness: evalRunHarnessProfile(run) || null,
    runner,
    model: model || null,
    effort: run.effort ?? null,
    libraries: trialLibraries(run),
    slot: run.slotId,
    host,
    media: evidence.visual.visuals.map(({ kind, key, label }) => ({ kind, path: key, label })),
  };
}
