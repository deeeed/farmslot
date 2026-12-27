// Admission of the `review` profile: a frozen `baseCommit..headCommit` change a blind reviewer reads
// on neutral commits. The trial takes no recipes and leaves the checkout as it found it.
import { isDeepStrictEqual } from 'node:util';

import {
  type EvalExperimentCreateParams,
  type EvalExperimentManifest,
  type EvalExperimentSource,
  type EvalPackageSource,
  type EvalReviewInput,
  evalReviewRangeProblem,
  type EvalTaskProfile,
  type EvalTrialStartParams,
  type FamilyDiffProvenance,
  hasEvalReviewRange,
  type ResultPackageManifest,
} from '@farmslot/protocol';
import { parseUnifiedDiff } from '@farmslot/protocol/unified-diff';

import { GatewayMethodError } from '../core/method-error.js';
import { github, type GitHubService } from '../integrations/github-client.js';

import { stablePatchId } from './blind-inputs.js';
import { fetchCommittedRange } from './committed-range.js';
import { computeExperimentKey, sha256Text } from './package-store.js';
import { fetchCommitTreeSha, scrubbedProofSource } from './proof-scrubbed-commits.js';
import { EVAL_TRIAL_START_VALIDATION_PREFIX } from './trial-validation.js';

const refuse = (message: string): never => {
  throw new GatewayMethodError('EVAL_REVIEW_CASE_INVALID', message);
};

/** Refuses a range on another profile, and a review case without a whole one. */
export function assertReviewCaseRange(params: EvalExperimentCreateParams): void {
  if (hasEvalReviewRange(params.taskProfile, params)) return;
  refuse(
    params.taskProfile === 'review'
      ? (evalReviewRangeProblem(params) ?? 'A review case needs baseCommit and headCommit.')
      : 'baseCommit and headCommit are only valid for review evals.',
  );
}

/**
 * The source to resolve: a pinned ref takes its commits from the range, so it cannot name others.
 * Runs and packages hold an answer to compare with, not a change to read.
 */
export function reviewCaseSource(params: EvalExperimentCreateParams): EvalExperimentSource {
  const { source, taskProfile, baseCommit, headCommit } = params;
  if (taskProfile !== 'review' || source.kind === 'merged-pr') return source;
  if (source.kind !== 'git-ref')
    return refuse('A review case needs a merged PR or a pinned git ref as its source.');
  const [baseSha, headSha] = [baseCommit?.toLowerCase(), headCommit?.toLowerCase()];
  if (
    (source.baseSha && source.baseSha.toLowerCase() !== baseSha) ||
    (source.headSha && source.headSha.toLowerCase() !== headSha)
  )
    refuse('The commits of a review source differ from its baseCommit and headCommit.');
  return { ...source, baseSha, headSha };
}

/** Verifies the range on GitHub and freezes the neutral commits every reviewer reads. */
export async function resolveReviewInput(
  params: EvalExperimentCreateParams,
  source: EvalPackageSource,
  request: GitHubService = github,
): Promise<{ reviewInput: EvalReviewInput; diffText: string; repository: string }> {
  if (!params.objective?.trim())
    refuse('A review case needs explicit problem text: what the reviewer is asked to check.');
  const repository =
    source.kind === 'merged-pr'
      ? source.repo
      : source.kind === 'git-ref'
        ? source.repository
        : undefined;
  if (!repository || !/^[\w.-]+\/[\w.-]+$/.test(repository))
    return refuse('A review case needs the repository of its commits as owner/repo.');
  const { baseCommit, headCommit } = params;
  if (!baseCommit || !headCommit) return refuse('A review case needs baseCommit and headCommit.');
  const { diffText, ...range } = await fetchCommittedRange(
    { repository, baseSha: baseCommit.toLowerCase(), headSha: headCommit.toLowerCase() },
    request,
    {
      commit: `headCommit ${headCommit} could not be verified in ${repository}.`,
      base: 'baseCommit must differ from headCommit.',
      ancestor: `baseCommit ${baseCommit} is not an ancestor of headCommit ${headCommit}.`,
    },
  );
  if (!(await stablePatchId(diffText))) refuse('The change between the commits is empty.');
  const baseTreeSha = await fetchCommitTreeSha(repository, range.baseSha, request, 'Review base');
  return {
    repository,
    diffText,
    reviewInput: {
      version: 1,
      source: scrubbedProofSource({ ...range, diffSha256: sha256Text(diffText) }, baseTreeSha),
    },
  };
}

/** The reference diff of a review case is the change under review, not an answer. */
export function reviewDiffProvenance(
  { source }: EvalReviewInput,
  diffText: string,
  repository: string,
): FamilyDiffProvenance {
  const files = parseUnifiedDiff(diffText);
  const sum = (key: 'additions' | 'deletions') =>
    files.reduce((total, file) => total + file[key], 0);
  return {
    source: 'artifact',
    available: true,
    files: files.length,
    additions: sum('additions'),
    deletions: sum('deletions'),
    kind: 'contribution',
    artifactPath: 'inputs/reference-diff.txt',
    repository,
    baseSha: source.baseSha,
    headSha: source.headSha,
    capturedAt: new Date().toISOString(),
  };
}

/** A review trial's start request as it runs: always without recipes, in the capsule. */
export function reviewTrialParams(
  params: EvalTrialStartParams,
  taskProfile: EvalTaskProfile,
): EvalTrialStartParams {
  if (taskProfile !== 'review') return params;
  const invalid = (message: string) => {
    throw new Error(`${EVAL_TRIAL_START_VALIDATION_PREFIX} ${message}`);
  };
  if (Array.isArray(params.recipeLibraries) && params.recipeLibraries.length)
    invalid('recipeLibraries must be omitted for a review trial: its worker runs no recipe');
  if (params.isolation === 'exposed')
    invalid('review trials always run in the blind capsule; omit isolation');
  if (params.source) invalid('review trials cannot override the change their case froze');
  if (params.reviewMaxRetries)
    invalid(`reviewMaxRetries: ${params.reviewMaxRetries} needs a dev or fix-bug trial`);
  return { ...params, recipeLibraries: [] };
}

/** The frozen review input, refused when it or its experiment's identity changed. */
export function storedReviewInput(
  experiment: EvalExperimentManifest,
  referencePackage: ResultPackageManifest,
): EvalReviewInput | undefined {
  const { case: evalCase, rubric } = experiment;
  const { reviewInput } = evalCase;
  if (evalCase.taskProfile !== 'review') return undefined;
  if (!reviewInput || !isDeepStrictEqual(reviewInput, referencePackage.reviewInput))
    throw new Error('Frozen review input differs from its reference package.');
  const { source } = reviewInput;
  const expected = computeExperimentKey({
    project: experiment.project,
    source: evalCase.source,
    taskProfile: evalCase.taskProfile,
    reviewInput,
    objectiveHash: evalCase.objectiveHash,
    rubricId: rubric.rubricId,
    rubricVersion: rubric.rubricVersion,
    datasetItemId: experiment.datasetItemId,
  });
  if (
    expected !== experiment.experimentKey ||
    !source.baseTreeSha ||
    !isDeepStrictEqual(scrubbedProofSource(source, source.baseTreeSha), source)
  )
    throw new Error('Frozen review experiment input identity changed.');
  return reviewInput;
}

/** Either original commit names the change on GitHub, where its review can be read. */
export function reviewCommitMarkers({ source }: EvalReviewInput): string[] {
  return [source.baseSha, source.headSha].flatMap((sha) => [sha, sha.slice(0, 7)]);
}
