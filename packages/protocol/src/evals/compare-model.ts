// What the Evals compare workbench shows: archived benchmark trials beside their pre-review
// original, or live trials of one case. Nothing here judges; a value nobody recorded stays null.
import type {
  EvalBenchComparison,
  EvalBenchFileComparison,
  EvalBenchPatch,
  EvalBenchTrialDetail,
  EvalBenchUsage,
} from '../contracts/eval-bench.js';
import {
  formatHarnessModelLabel,
  resolveEvalHarnessIdentity,
} from '../contracts/harness-profile.js';

import { createBenchPatchDiff } from './bench-patch.js';
import { evalBenchArmText, evalBenchVerdictText } from './bench-rollup.js';
import { isFullCommit } from './suite-launch.js';

export interface EvalCompareMetrics {
  /** Until the first output was frozen, and until the trial ended. */
  firstMinutes: number | null;
  totalMinutes: number | null;
  turns: number | null;
  toolCalls: number | null;
  toolErrors: number | null;
  compactions: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  reasoningTokens: number | null;
  /** Every prompt token, cached ones included; null when the record does not settle it. */
  totalInputTokens: number | null;
  /** What a provider says it charged. */
  meteredUsd: number | null;
  /** The same work at list prices, whoever paid for it. */
  apiValueUsd: number | null;
  reviewerUsd: number | null;
}

export const EVAL_COMPARE_NO_METRICS: Readonly<EvalCompareMetrics> = {
  firstMinutes: null,
  totalMinutes: null,
  turns: null,
  toolCalls: null,
  toolErrors: null,
  compactions: null,
  inputTokens: null,
  outputTokens: null,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  reasoningTokens: null,
  totalInputTokens: null,
  meteredUsd: null,
  apiValueUsd: null,
  reviewerUsd: null,
};

export type EvalCompareProof = 'proven' | 'partial' | 'missing';

export interface EvalCompareCriterion {
  id: string;
  text: string;
  /** The verdict as it was recorded; null while nobody judged the criterion. */
  verdict: string | null;
  proof: EvalCompareProof;
  proofMode: string | null;
  timing: string | null;
  evidence: readonly string[];
  /** The recipe steps that check it. */
  steps: readonly { label: string; passed: boolean }[];
}

export interface EvalCompareFinding {
  severity: string;
  text: string;
  cause: string | null;
  evidence: string | null;
  sharedWithOriginal: boolean | null;
}

/** One review of a trial's output, oldest first. */
export interface EvalCompareReview {
  label: string;
  verdict: string;
  findings: readonly EvalCompareFinding[];
}

export interface EvalCompareCount {
  passed: number;
  total: number;
}

export interface EvalCompareSubject {
  id: string;
  kind: 'original' | 'archive' | 'live';
  label: string;
  arm: string;
  status: string;
  /** Finished its work: only then is less of something better. */
  done: boolean;
  /** Its totals no longer change, so they can be subtracted. */
  settled: boolean;
  patch: EvalBenchPatch;
  /** Which output the patch is, when a trial left more than one. */
  patchNote: string | null;
  baseSha: string | null;
  headSha: string | null;
  metrics: EvalCompareMetrics;
  costNote: string | null;
  firstVerdict: string | null;
  finalVerdict: string | null;
  vsMerged: string | null;
  mergeable: string | null;
  /** Whether a blind trial may be scored, and why not. */
  eligibility: string | null;
  fixRounds: { used: number; max: number } | null;
  /** Empty when no review was recorded. */
  reviews: readonly EvalCompareReview[];
  criteria: readonly EvalCompareCriterion[];
  criteriaNote: string | null;
  recipeSteps: EvalCompareCount | null;
  harness: string | null;
  runner: string | null;
  model: string | null;
  effort: string | null;
  libraries: string | null;
  slot: string | null;
  host: string | null;
  /** Retained captures, by path. */
  media: readonly { kind: 'image' | 'video'; path: string; label: string }[];
  /** The benchmark record behind an archived trial. */
  archive?: EvalBenchTrialDetail;
}

/** The difference between two patches of the same base. */
export interface EvalComparePatchDiff {
  beforeId: string;
  afterId: string;
  text: string | null;
  /** Why there is no difference to show, or what it rests on. */
  note: string;
  files: readonly EvalBenchFileComparison[];
}

export interface EvalCompareWorkbench {
  kind: 'archive' | 'live';
  title: string;
  repo: string | null;
  capturedAt: string;
  dataset: string | null;
  baselineId: string;
  subjects: readonly EvalCompareSubject[];
  patchDiffs: readonly EvalComparePatchDiff[];
  archive?: EvalBenchComparison;
}

export const evalCompareBaseline = ({ subjects, baselineId }: EvalCompareWorkbench) =>
  subjects.find(({ id }) => id === baselineId) ?? subjects[0];

/** The comparison with another trial as its baseline; an unknown id leaves it as it is. */
export function withEvalCompareBaseline(
  data: EvalCompareWorkbench,
  baselineId: string,
): EvalCompareWorkbench {
  return data.subjects.some(({ id }) => id === baselineId) ? { ...data, baselineId } : data;
}

const PARTIAL_VERDICTS = new Set(['weak', 'partial', 'awaiting-review', 'mixed']);

export function evalCompareProof(verdict: string | null | undefined): EvalCompareProof {
  if (verdict === 'proven') return 'proven';
  return verdict && PARTIAL_VERDICTS.has(verdict) ? 'partial' : 'missing';
}

/**
 * All prompt tokens of a session. Some runners count cache reads inside their input and some beside
 * it; the total minus the output is the same number for both.
 */
export function evalTotalInputTokens(usage: {
  totalTokens?: number | null;
  outputTokens?: number | null;
}): number | null {
  if (usage.totalTokens == null || usage.outputTokens == null) return null;
  const input = usage.totalTokens - usage.outputTokens;
  return input > 0 ? input : null;
}

/** An archive keeps no total. More cache reads than input can only mean they are counted apart. */
function archivedTotalInput(usage: EvalBenchUsage): number | null {
  const { inputTokens, cacheReadTokens, cacheWriteTokens } = usage;
  if (inputTokens == null || cacheReadTokens == null || cacheReadTokens <= inputTokens) return null;
  return inputTokens + cacheReadTokens + (cacheWriteTokens ?? 0);
}

const archivedMetrics = (usage: EvalBenchUsage): EvalCompareMetrics => ({
  ...EVAL_COMPARE_NO_METRICS,
  totalMinutes: usage.wallMinutes,
  turns: usage.turns,
  inputTokens: usage.inputTokens,
  outputTokens: usage.outputTokens,
  cacheReadTokens: usage.cacheReadTokens,
  cacheWriteTokens: usage.cacheWriteTokens,
  reasoningTokens: usage.reasoningTokens,
  totalInputTokens: archivedTotalInput(usage),
  apiValueUsd: usage.costUsd,
});

const UNRECORDED = {
  patchNote: null,
  firstVerdict: null,
  finalVerdict: null,
  vsMerged: null,
  mergeable: null,
  eligibility: null,
  fixRounds: null,
  reviews: [],
  criteria: [],
  criteriaNote: null,
  recipeSteps: null,
  harness: null,
  runner: null,
  effort: null,
  libraries: null,
  slot: null,
  host: null,
  media: [],
} satisfies Partial<EvalCompareSubject>;

function originalSubject(data: EvalBenchComparison): EvalCompareSubject {
  const { original, originalPatch, reference } = data;
  return {
    ...UNRECORDED,
    id: 'original',
    kind: 'original',
    label: 'Pre-review original',
    arm: original?.model ?? '',
    status: 'Reference',
    done: true,
    settled: true,
    patch: originalPatch,
    baseSha: reference.base || null,
    headSha: reference.head || null,
    metrics: original ? archivedMetrics(original.usage) : EVAL_COMPARE_NO_METRICS,
    costNote: original?.usage.costNote ?? null,
    model: original?.model ?? null,
  };
}

function archivedSubject(detail: EvalBenchTrialDetail): EvalCompareSubject {
  const { trial } = detail;
  const harness = resolveEvalHarnessIdentity({
    harnessProfile: trial.harnessProfile,
    runner: trial.runner,
    route: trial.route,
  });
  const version = trial.harnessProfile?.extensionVersion;
  return {
    ...UNRECORDED,
    id: trial.runId,
    kind: 'archive',
    label: formatHarnessModelLabel(harness.id, trial.model),
    arm: evalBenchArmText(trial),
    // Failed runs are listed apart in an archive, so a trial in it finished.
    status: trial.unscored ? 'done · unscored' : 'done',
    done: true,
    settled: true,
    patch: detail.patch,
    baseSha: detail.candidateBase,
    headSha: null,
    metrics: archivedMetrics(trial.usage),
    costNote: trial.usage.costNote,
    finalVerdict: evalBenchVerdictText(trial),
    vsMerged: trial.verdictVsMerged,
    mergeable: trial.unscored ? 'Unscored' : trial.mergeable,
    reviews: detail.findings.length
      ? [
          {
            label: 'Judge',
            verdict: trial.verdict ?? 'Unjudged',
            findings: detail.findings,
          },
        ]
      : [],
    criteria: detail.criteria.map((row) => ({
      ...row,
      proof: evalCompareProof(row.verdict),
      steps: [],
    })),
    criteriaNote: detail.coverageNote,
    recipeSteps:
      trial.assertionsPassed == null || !trial.assertionsTotal
        ? null
        : { passed: trial.assertionsPassed, total: trial.assertionsTotal },
    harness: `${harness.id}${version ? ` (v${version})` : ''}${harness.inferred ? ' · inferred' : ''}`,
    runner: trial.runner ?? null,
    model: trial.modelId || trial.model,
    effort: trial.effort || null,
    libraries: trial.skillsSha ? `Skills ${trial.skillsSha.slice(0, 10)}` : null,
    host: trial.host ?? null,
    archive: detail,
  };
}

export function evalArchiveWorkbench(data: EvalBenchComparison): EvalCompareWorkbench {
  return {
    kind: 'archive',
    title: data.item,
    repo: data.reference.repo,
    capturedAt: data.capturedAt,
    dataset: data.dataset,
    baselineId: 'original',
    subjects: [originalSubject(data), ...data.trials.map(archivedSubject)],
    patchDiffs: data.trials.map((detail) => ({
      beforeId: 'original',
      afterId: detail.trial.runId,
      text: detail.diffOfDiffs,
      note: detail.comparisonNote ?? 'Both patches use the verified original base.',
      files: detail.fileComparisons,
    })),
    archive: data,
  };
}

type PatchSide = Pick<EvalCompareSubject, 'id' | 'patch' | 'baseSha'>;

export function evalPatchDiffProblem(before: PatchSide, after: PatchSide): string | null {
  if (before.patch.text === null || after.patch.text === null)
    return 'Both retained patches are required for diff-of-diffs.';
  const [a, b] = [before.baseSha ?? undefined, after.baseSha ?? undefined];
  if (!isFullCommit(a) || !isFullCommit(b) || a.toLowerCase() !== b.toLowerCase())
    return 'The trials do not share one verified base commit, so no diff-of-diffs is computed.';
  return null;
}

/** Compares two patches of one base, whole and by file, within one time budget. */
export async function evalComparePatches(
  before: PatchSide,
  after: PatchSide,
  budgetMs = 3000,
): Promise<EvalComparePatchDiff> {
  const ids = { beforeId: before.id, afterId: after.id };
  const problem = evalPatchDiffProblem(before, after);
  if (problem) return { ...ids, text: null, note: problem, files: [] };
  const deadline = performance.now() + budgetMs;
  const budgetNote =
    'Diff-of-diffs exceeds the comparison time or edit budget; retained patches remain available.';
  const diff = (left: string, right: string) =>
    createBenchPatchDiff(
      `${before.id}.patch`,
      `${after.id}.patch`,
      left,
      right,
      deadline - performance.now(),
    );
  const text = await diff(before.patch.text ?? '', after.patch.text ?? '');
  const byPath = (side: PatchSide) => new Map(side.patch.files.map((f) => [f.path, f.text]));
  const [left, right] = [byPath(before), byPath(after)];
  const files: EvalBenchFileComparison[] = [];
  for (const path of new Set([...left.keys(), ...right.keys()])) {
    const fileDiff = await diff(left.get(path) ?? '', right.get(path) ?? '');
    files.push({ path, diffOfDiffs: fileDiff, note: fileDiff === null ? budgetNote : null });
  }
  return {
    ...ids,
    text,
    note: text === null ? budgetNote : 'Both patches start from the same base commit.',
    files,
  };
}

/** Files one output touches and the other does not; null without both patches. */
export function evalCompareScope(
  baseline: Pick<EvalCompareSubject, 'patch'>,
  subject: Pick<EvalCompareSubject, 'patch'>,
): { extra: string[]; missing: string[] } | null {
  if (baseline.patch.text === null || subject.patch.text === null) return null;
  const [base, own] = [baseline, subject].map(
    ({ patch }) => new Set(patch.files.map(({ path }) => path)),
  );
  return {
    extra: [...own].filter((path) => !base.has(path)),
    missing: [...base].filter((path) => !own.has(path)),
  };
}
