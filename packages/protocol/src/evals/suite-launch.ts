// One suite launch, as both apps send it: cases x arms become `eval-cell` queue items, and the
// gateway starts each through `eval.trial.start` under the suite's slot cap.
import type { EvalDatasetCase } from '../contracts/eval-datasets.js';
import { EVAL_NO_RECIPES_PROOF_REASON } from '../contracts/eval-recipe-libraries.js';
import { type EvalReviewRange, evalReviewRangeProblem } from '../contracts/eval-review.js';
import {
  type EvalPackageAxes,
  type EvalPackageSource,
  type EvalTaskProfile,
  evalTaskProfileFlow,
} from '../contracts/evals.js';
import type { EvalQueueCell, ReviewRunnerId } from '../contracts/index.js';
import type { QaInput } from '../contracts/qa.js';
import type { DispatchQueueAddParams } from '../rpc/dispatch.js';
import type {
  EvalExperimentCreateParams,
  EvalExperimentCreateResult,
  EvalExperimentSource,
  EvalTrialStartParams,
} from '../rpc/eval.js';

export const EVAL_TASK_PROFILES: readonly EvalTaskProfile[] = ['fix-bug', 'dev', 'proof', 'review'];

/** Runners an eval arm can use, the default first. */
export const EVAL_ARM_RUNNERS: readonly ReviewRunnerId[] = [
  'codex',
  'claude',
  'cursor',
  'grok',
  'pi',
  'antigravity',
];

/** What a proof case needs from its author; the gateway freezes the rest. */
export interface EvalLaunchProof {
  acceptanceCriteria: string[];
  qaProfileId: string;
  qaInputs?: Record<string, QaInput>;
}

export interface EvalLaunchCase extends Partial<EvalReviewRange> {
  project: string;
  label: string;
  taskProfile: EvalTaskProfile;
  source: EvalExperimentSource;
  /** The ticket problem the worker reads. */
  objective: string;
  /** Only a stored case's own digest; the gateway computes the others. */
  objectiveHash?: string;
  datasetItemId: string;
  proof?: EvalLaunchProof;
}

/** The launchable form of a stored source; null for a package whose file is not recorded. */
export function evalExperimentSource(source: EvalPackageSource): EvalExperimentSource | null {
  switch (source.kind) {
    case 'merged-pr':
      return { kind: 'merged-pr', ref: `${source.repo}#${source.prNumber}` };
    case 'prior-run':
      return { kind: 'prior-run', runId: source.runId };
    case 'package':
      return source.packagePath ? { kind: 'package', packagePath: source.packagePath } : null;
    case 'git-ref':
      return { ...source };
  }
}

/** A full commit id, the only form a trial can start from. */
export function isFullCommit(value: string | undefined): value is string {
  return value !== undefined && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value);
}

/** The commit a stored case starts from, when its source recorded one. */
export function evalCaseBaseSha(source: EvalPackageSource | EvalExperimentSource): string | null {
  const baseSha = 'baseSha' in source ? source.baseSha : undefined;
  return isFullCommit(baseSha) ? baseSha : null;
}

/** Split a case was filed under, such as `dev` or `holdout`; a convention, so any text is shown. */
export function evalCaseSplit(entry: Pick<EvalDatasetCase, 'metadata'>): string {
  const split = entry.metadata?.split;
  return typeof split === 'string' ? split.trim() : '';
}

export function evalDatasetLaunchCase(entry: EvalDatasetCase): EvalLaunchCase | null {
  const source = evalExperimentSource(entry.source);
  if (!source) return null;
  const { proof } = entry;
  return {
    project: entry.project,
    label: entry.label?.trim() || entry.caseId,
    taskProfile: entry.taskProfile,
    source,
    objective: entry.problemStatement ?? '',
    objectiveHash: entry.objectiveHash,
    datasetItemId: entry.caseId,
    ...evalReviewRangeOf(entry),
    ...(proof
      ? {
          proof: {
            acceptanceCriteria: proof.acceptanceCriteria,
            qaProfileId: proof.qa.profile.id,
            qaInputs: proof.qa.inputs,
          },
        }
      : {}),
  };
}

/** The pinned change of a review case, and nothing for any other profile. */
export function evalReviewRangeOf(
  entry: { taskProfile: EvalTaskProfile } & Partial<EvalReviewRange>,
): Partial<EvalReviewRange> {
  const { taskProfile, baseCommit, headCommit } = entry;
  return taskProfile === 'review' ? { baseCommit, headCommit } : {};
}

const REPOSITORY = /^[\w.-]+\/[\w.-]+$/;

/** What a review case still lacks. Its range pins it, whatever commits its source recorded. */
function reviewCaseProblem(
  entry: Pick<EvalLaunchCase, 'label' | 'source'> & Partial<EvalReviewRange>,
): string | null {
  const { source, label } = entry;
  const range = evalReviewRangeProblem(entry);
  if (range) return `${label}: ${range}`;
  if (source.kind === 'prior-run' || source.kind === 'package')
    return `Review case ${label} needs a merged PR or a pinned git ref as its source.`;
  return source.kind === 'git-ref' && !REPOSITORY.test(source.repository ?? '')
    ? `Add the repository of ${label} as owner/repo.`
    : null;
}

/** What a pinned ref still lacks. The gateway never resolves a ref, so its commits come with it. */
function pinnedRefProblem(
  entry: Pick<EvalLaunchCase, 'label' | 'taskProfile' | 'source'>,
): string | null {
  const { source, label } = entry;
  if (source.kind !== 'git-ref') return null;
  if (!isFullCommit(source.baseSha)) return `Add the full base commit of ${label}.`;
  if (entry.taskProfile !== 'proof')
    return source.headSha && !isFullCommit(source.headSha)
      ? `Use the full head commit of ${label}.`
      : null;
  if (!isFullCommit(source.headSha)) return `Add the full head commit to prove for ${label}.`;
  return REPOSITORY.test(source.repository ?? '')
    ? null
    : `Add the repository of ${label} as owner/repo.`;
}

/** Why a case cannot launch yet; null when it can. */
export function evalLaunchCaseProblem(
  entry: Pick<EvalLaunchCase, 'label' | 'objective' | 'taskProfile' | 'proof' | 'source'> &
    Partial<EvalReviewRange>,
): string | null {
  const pinned =
    entry.taskProfile === 'review' ? reviewCaseProblem(entry) : pinnedRefProblem(entry);
  if (pinned) return pinned;
  if (!entry.objective.trim()) return `Add the ticket problem text for ${entry.label}.`;
  if (entry.taskProfile !== 'proof') return null;
  if (!entry.proof?.acceptanceCriteria.some((criterion) => criterion.trim()))
    return `Add at least one acceptance criterion for proof case ${entry.label}.`;
  return entry.proof.qaProfileId.trim() ? null : `Add a QA profile for proof case ${entry.label}.`;
}

/** Why `No recipes` cannot be chosen for these cases; null when it can. An arm runs every case. */
export function evalNoRecipesProblem(
  cases: readonly Pick<EvalLaunchCase, 'taskProfile'>[],
): string | null {
  return cases.some(({ taskProfile }) => taskProfile === 'proof')
    ? `No recipes is not available with proof cases: ${EVAL_NO_RECIPES_PROOF_REASON}.`
    : null;
}

/** Why an arm's named recipe libraries rule these cases out; null when they do not. */
export function evalRecipeLibrariesProblem(
  cases: readonly Pick<EvalLaunchCase, 'taskProfile'>[],
  recipeLibraries: readonly string[] | undefined,
): string | null {
  return recipeLibraries?.length && cases.some(({ taskProfile }) => taskProfile === 'review')
    ? `Recipe libraries (${recipeLibraries.join(', ')}) are not available with review cases: a reviewer reads the change and runs no recipe.`
    : null;
}

/** The selection an arm runs with. A reviewer runs no recipe, whether or not its arm says so. */
export function evalCaseRecipeLibraries(
  taskProfile: EvalTaskProfile,
  recipeLibraries: readonly string[] | undefined,
): string[] | undefined {
  if (recipeLibraries?.length) return [...recipeLibraries];
  return taskProfile === 'review' || recipeLibraries ? [] : undefined;
}

/** What the `No recipes` choice means to the operator who makes it. */
export const EVAL_NO_RECIPES_HELP =
  'A baseline without recipe libraries or the recipe harness. It always runs in the blind capsule.';

export function evalExperimentCreateParams(
  entry: EvalLaunchCase,
  datasetId: string,
): EvalExperimentCreateParams {
  return {
    project: entry.project,
    taskProfile: entry.taskProfile,
    source: entry.source,
    objective: entry.objective || undefined,
    ...(entry.objectiveHash ? { objectiveHash: entry.objectiveHash } : {}),
    datasetId,
    datasetItemId: entry.datasetItemId,
    ...evalReviewRangeOf(entry),
    ...(entry.taskProfile === 'proof' && entry.proof
      ? {
          acceptanceCriteria: entry.proof.acceptanceCriteria,
          qaProfileId: entry.proof.qaProfileId,
          ...(entry.proof.qaInputs ? { qaInputs: entry.proof.qaInputs } : {}),
        }
      : {}),
  };
}

export function evalSuiteCapGroupId(datasetId: string): string {
  return `suite-${datasetId}`;
}

/** Proof and review trials have no fix rounds: the gateway refuses the budget, so none is sent. */
export function evalCaseReviewRetries(
  taskProfile: EvalTaskProfile,
  reviewMaxRetries: number,
): number | undefined {
  return taskProfile === 'proof' || taskProfile === 'review' ? undefined : reviewMaxRetries;
}

export const EVAL_UNJUDGED_LABEL = 'Unjudged (no LLM judge)';

/**
 * The review axis an arm is recorded under, so a fix budget never reads as a first pass, nor an
 * arm without a judge as a judged one.
 */
export function evalReviewAxis(
  reviewMaxRetries = 0,
  review?: false,
): NonNullable<EvalPackageAxes['review']> {
  if (review === false) return { name: 'unjudged', version: 'no-llm-judge' };
  return reviewMaxRetries > 0
    ? { name: 'worker-fix-rounds', version: `max-${reviewMaxRetries}` }
    : { name: 'none', version: 'first-pass' };
}

/** Axes of an arm that only picks its runner and model; Command Center's default row matches it. */
export function evalArmAxes(input: {
  taskProfile: EvalTaskProfile;
  runner: string;
  model: string;
  reviewMaxRetries?: number;
  review?: false;
  /** A no-recipe arm has no recipe harness to record; neither has any arm on a review case. */
  noRecipes?: boolean;
}): EvalPackageAxes {
  return {
    prompt: { name: input.taskProfile },
    ...(input.noRecipes || input.taskProfile === 'review'
      ? {}
      : { harness: { name: 'recipe-harness' } }),
    review: evalReviewAxis(input.reviewMaxRetries, input.review),
    runner: { name: input.runner },
    ...(input.model ? { model: { name: input.model } } : {}),
  };
}

export function evalStableHash(input: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= BigInt(input.charCodeAt(i));
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, '0');
}

export function evalSlug(value: string, fallback = 'item'): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || fallback
  );
}

/** The comparison label an arm gets when the operator names none. */
export function evalCandidateVariant(input: {
  taskProfile?: EvalTaskProfile;
  templateName?: string;
  templateHash?: string;
  runner?: string;
  model?: string;
  repeat?: boolean;
}): string {
  const task = evalSlug(input.taskProfile ?? 'eval', 'eval');
  const template = input.templateName ? evalSlug(input.templateName, '') : '';
  const isDefaultTemplate = [task, `${task}-md`, `${task}-template`, `${task}-template-md`];
  const parts = [
    task,
    isDefaultTemplate.includes(template) ? '' : template || 'template',
    input.runner || 'runner',
    input.model || 'model',
    input.templateHash ? input.templateHash.slice(0, 8) : '',
    input.repeat ? 'repeat' : '',
  ].filter(Boolean);
  return evalSlug(parts.join('-'), 'candidate');
}

/**
 * The same cell launched again reuses its trial. A trial keeps the fix budget it started with, so
 * another budget is another trial, and so is another arm put in the same row. An arm without a
 * library selection keeps the id it had before `[]` meant a no-recipe baseline. A trial also keeps
 * its judge choice, so one without a judge is another trial.
 */
export function evalCellTrialId(input: {
  datasetId: string;
  cellId: string;
  arm: Pick<EvalLaunchArm, 'variant' | 'recipeLibraries' | 'skillsRef'>;
  repeat: boolean;
  nonce: string | number;
  reviewMaxRetries?: number;
  review?: false;
}): string {
  const { variant, recipeLibraries, skillsRef = '' } = input.arm;
  const libraries =
    recipeLibraries?.length === 0 ? 'no-recipes' : [...(recipeLibraries ?? [])].sort();
  const arm = JSON.stringify([variant, libraries, skillsRef]);
  const attempt = input.repeat ? input.nonce : 'stable';
  const budget = input.reviewMaxRetries ? `|fix-rounds-${input.reviewMaxRetries}` : '';
  const judge = input.review === false ? '|unjudged' : '';
  return `cell-${evalStableHash(`${input.datasetId}|${input.cellId}|${arm}|${attempt}${budget}${judge}`).slice(0, 12)}`;
}

/** One arm as it is sent; `label`, `axes` and `variant` say what is being compared. */
export interface EvalLaunchArm {
  id: string;
  label: string;
  variant: string;
  axes: EvalPackageAxes;
  runner?: string;
  model?: string;
  repeat?: boolean;
  /** Omitted = every library of the project's domain; `[]` = a no-recipe baseline. */
  recipeLibraries?: string[];
  skillsRef?: string;
}

export type EvalCellTrialStartParams = Pick<
  EvalTrialStartParams,
  | 'project'
  | 'experimentManifestPath'
  | 'label'
  | 'variant'
  | 'axes'
  | 'runner'
  | 'model'
  | 'repeat'
  | 'review'
  | 'reviewMaxRetries'
  | 'recipeLibraries'
  | 'isolation'
  | 'skillsRef'
  | 'trialId'
  | 'capGroupId'
  | 'suiteId'
>;

export type EvalCellQueueParams = DispatchQueueAddParams & {
  evalCell: EvalQueueCell & { trialStartParams: EvalCellTrialStartParams };
};

/** The `dispatch.queue.add` request of one cell. */
export function evalCellQueueParams(input: {
  entry: Pick<EvalLaunchCase, 'project' | 'label' | 'taskProfile'>;
  /** The case's id on the screen that launched it. */
  caseSelectionId: string;
  arm: EvalLaunchArm;
  experiment: EvalExperimentCreateResult;
  datasetId: string;
  capGroupId: string;
  cellId: string;
  trialId: string;
  reviewMaxRetries: number;
  /** `false` starts the trial without its LLM judge, which leaves nothing to fix. */
  review?: false;
}): EvalCellQueueParams {
  const { entry, arm, experiment, datasetId, capGroupId, trialId } = input;
  const ticket = `EVAL-${experiment.experimentKey.slice(0, 12).toUpperCase()}`;
  const retries = evalCaseReviewRetries(
    entry.taskProfile,
    input.review === false ? 0 : input.reviewMaxRetries,
  );
  const { proof } = experiment.referencePackage;
  const trialStartParams: EvalCellTrialStartParams = {
    project: entry.project,
    experimentManifestPath: experiment.experimentManifestPath,
    label: arm.label,
    variant: arm.variant,
    axes: arm.axes,
    runner: arm.runner || undefined,
    model: arm.model || undefined,
    repeat: arm.repeat || undefined,
    ...(input.review === false ? { review: false as const } : {}),
    ...(retries === undefined ? {} : { reviewMaxRetries: retries }),
    ...(arm.recipeLibraries ? { recipeLibraries: arm.recipeLibraries } : {}),
    // Only the capsule takes the recipe harness away, and a pinned ref would default to a slot.
    ...(arm.recipeLibraries?.length === 0 ? { isolation: 'capsule' as const } : {}),
    ...(arm.skillsRef ? { skillsRef: arm.skillsRef } : {}),
    trialId,
    capGroupId,
    suiteId: datasetId,
  };
  return {
    queueKind: 'eval-cell',
    ...(proof
      ? {
          qaProfileId: proof.qa.profile.id,
          qaInputs: proof.qa.inputs,
          executionTemplateId: proof.executionTemplate.id,
        }
      : {}),
    label: `${entry.label} / ${arm.label}`,
    flowType: evalTaskProfileFlow(entry.taskProfile),
    project: entry.project,
    ticketOrPr: ticket,
    familyId: experiment.familyId,
    familyRootTicketOrPr: ticket,
    lane: 'comparison',
    variant: arm.variant,
    completionPolicy: 'artifact-only',
    runner: arm.runner || undefined,
    model: arm.model || undefined,
    mode: 'validation',
    priority: 10,
    evalCell: {
      capGroupId,
      suiteId: datasetId,
      cellId: input.cellId,
      caseSelectionId: input.caseSelectionId,
      candidateId: arm.id,
      candidateLabel: arm.label,
      experimentId: experiment.experimentId,
      experimentKey: experiment.experimentKey,
      experimentManifestPath: experiment.experimentManifestPath,
      trialId,
      trialStartParams,
    },
  };
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;

/** `4 cases x 2 arms = 8 trials`, the sentence every launch surface shows. */
export function evalMatrixSummary(cases: number, arms: number): string {
  return `${plural(cases, 'case')} × ${plural(arms, 'arm')} = ${plural(cases * arms, 'trial')}`;
}

/** What a fix budget means to the operator who picks it. */
export function evalReviewRetriesHelp(reviewMaxRetries: number): string {
  return reviewMaxRetries === 0
    ? 'The judge scores the first output and the trial ends. No findings go back to the worker.'
    : `When the judge reports issues, the same warm worker gets up to ${plural(reviewMaxRetries, 'fix round')}, each re-reviewed. The first output still sets the score.`;
}
