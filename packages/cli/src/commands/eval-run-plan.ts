// eval-run-plan.ts — what `farmslot eval run` would start, and everything that refuses it
import {
  EVAL_ARM_RUNNERS,
  evalArmAxes,
  type EvalBenchTrial,
  evalCandidateVariant,
  evalCaseRecipeLibraries,
  evalCaseReviewRetries,
  evalCellTrialId,
  type EvalDatasetGetResult,
  evalDatasetLaunchCase,
  type EvalLaunchArm,
  type EvalLaunchCase,
  evalLaunchCaseProblem,
  evalNoRecipesProblem,
  evalRecipeLibrariesProblem,
  evalSlug,
  evalStableHash,
  isEvalReviewMaxRetries,
  MAX_EVAL_REVIEW_RETRIES,
  type SlotStatus,
} from '@farmslot/protocol';

export interface EvalRunOptions {
  dataset: string;
  case?: string[];
  arm: string[];
  slot: string[];
  reviewMaxRetries?: string;
  budgetUsd?: string;
  dryRun?: boolean;
}

/** One `--arm`, before a case gives it its profile. */
export interface EvalRunArm {
  id: string;
  label: string;
  runner: string;
  model: string;
  /** Omitted = the domain's libraries; `[]` = a no-recipe baseline. */
  recipeLibraries?: string[];
  skillsRef?: string;
  template?: string;
  /** The operator's own estimate of one first-pass trial. */
  costUsd?: number;
}

export interface EvalRunRequest {
  arms: EvalRunArm[];
  slots: string[];
  reviewMaxRetries: number;
  budgetUsd?: number;
}

export interface EvalRunTrial {
  entry: EvalLaunchCase;
  arm: EvalLaunchArm;
  cellId: string;
  /** Starting it again reuses the trial; the gateway puts the arm's fingerprint before it. */
  cellTrialId: string;
  /** Upper estimate with every fix round used; null when no cost is recorded for the arm. */
  estimateUsd: number | null;
}

const ARM_HELP =
  'Write an arm as runner/model, then ,label= ,recipes=none|core+perps ,skills-ref= ,template= ,cost-usd=';

const usage = (message: string, userAction = 'See `farmslot eval run --help`.') =>
  Object.assign(new Error(message), { code: 'EVAL_RUN_USAGE', userAction });

function positiveUsd(value: string, name: string): number {
  const amount = value.trim() ? Number(value) : NaN;
  if (Number.isFinite(amount) && amount > 0) return amount;
  throw usage(`${name} must be an amount above 0; got ${value}`);
}

function recipeSelection(value: string): string[] {
  if (value === 'none') return [];
  const names = value.split('+').map((name) => name.trim());
  if (names.every(Boolean)) return [...new Set(names)];
  throw usage(`recipes must be none, or library names joined by +; got ${value}`);
}

export function parseEvalArm(spec: string): EvalRunArm {
  const [head, ...pairs] = spec.split(',');
  const slash = head.indexOf('/');
  const runner = head.slice(0, slash).trim();
  const model = head.slice(slash + 1).trim();
  if (slash < 1 || !runner || !model) throw usage(`Arm ${spec} names no model`, ARM_HELP);
  if (!EVAL_ARM_RUNNERS.some((id) => id === runner))
    throw usage(
      `Arm ${spec} names a runner evals cannot use; use ${EVAL_ARM_RUNNERS.join(', ')}`,
      ARM_HELP,
    );
  const settings = new Map<string, string>();
  for (const pair of pairs) {
    const [key, ...rest] = pair.split('=');
    const value = rest.join('=').trim();
    if (!['label', 'recipes', 'skills-ref', 'template', 'cost-usd'].includes(key) || !value)
      throw usage(`Arm ${spec} has an unreadable setting: ${pair}`, ARM_HELP);
    if (settings.has(key)) throw usage(`Arm ${spec} sets ${key} twice`, ARM_HELP);
    settings.set(key, value);
  }
  const template = settings.get('template');
  // The gateway takes a template by file; it would run its default for any other name.
  if (template && !template.endsWith('.md'))
    throw usage(`template must be a worker template file ending in .md; got ${template}`, ARM_HELP);
  const recipes = settings.get('recipes');
  const recipeLibraries = recipes === undefined ? undefined : recipeSelection(recipes);
  const cost = settings.get('cost-usd');
  const choice = recipeLibraries?.length === 0 ? 'No recipes' : recipeLibraries?.join(' + ');
  return {
    // Not its position, so the same arms in another order reuse their trials.
    // The digest keeps apart what a slug merges, such as foo/bar and foo-bar.
    id: `${evalSlug(`${runner}-${model}`)}-${evalStableHash(JSON.stringify([runner, model, template ?? ''])).slice(0, 8)}`,
    label: settings.get('label') ?? [`${runner} / ${model}`, choice].filter(Boolean).join(' · '),
    runner,
    model,
    recipeLibraries,
    skillsRef: settings.get('skills-ref'),
    template,
    ...(cost === undefined ? {} : { costUsd: positiveUsd(cost, 'cost-usd') }),
  };
}

/** Reads the flags alone, so a typo fails before the gateway is asked anything. */
export function evalRunRequest(options: EvalRunOptions): EvalRunRequest {
  const text = options.reviewMaxRetries ?? '0';
  const reviewMaxRetries = /^\d+$/.test(text) ? Number(text) : NaN;
  if (!isEvalReviewMaxRetries(reviewMaxRetries))
    throw usage(
      `--review-max-retries must be an integer from 0 to ${MAX_EVAL_REVIEW_RETRIES}; got ${text}`,
    );
  return {
    arms: options.arm.map(parseEvalArm),
    slots: [...new Set(options.slot)],
    reviewMaxRetries,
    ...(options.budgetUsd === undefined
      ? {}
      : { budgetUsd: positiveUsd(options.budgetUsd, '--budget-usd') }),
  };
}

/** The dearest recorded trial of an arm. A record that names no runner prices nothing. */
function recordedCost(arm: EvalRunArm, trials: readonly EvalBenchTrial[]): number | undefined {
  const costs = trials.flatMap(({ runner, harnessProfile, model, modelId, usage: { costUsd } }) =>
    costUsd !== null &&
    [model, modelId].includes(arm.model) &&
    (harnessProfile?.runner ?? runner) === arm.runner
      ? [costUsd]
      : [],
  );
  return costs.length ? Math.max(...costs) : undefined;
}

function launchArm(
  { costUsd: _cost, template, ...arm }: EvalRunArm,
  { taskProfile }: EvalLaunchCase,
  reviewMaxRetries?: number,
): EvalLaunchArm {
  const { runner, model } = arm;
  const recipeLibraries = evalCaseRecipeLibraries(taskProfile, arm.recipeLibraries);
  const noRecipes = recipeLibraries?.length === 0;
  const templateName = template?.split('/').pop() ?? taskProfile;
  return {
    ...arm,
    recipeLibraries,
    variant: evalCandidateVariant({ taskProfile, templateName, runner, model }),
    axes: {
      ...evalArmAxes({ taskProfile, runner, model, reviewMaxRetries, noRecipes }),
      ...(template
        ? { template: template.includes('/') ? { path: template } : { name: template } }
        : {}),
    },
  };
}

/** Why a slot cannot take the wave. A busy slot can: its trials wait for it. */
function slotProblem(id: string, slot: SlotStatus | undefined, project: string): string | null {
  if (!slot || slot.missingFromPool) return `Slot ${id} is not in the fleet.`;
  if (slot.project !== project)
    return `Slot ${id} belongs to ${slot.project || 'no project'}, not ${project}.`;
  const blocker = slot.configError ?? slot.workspaceError ?? slot.repoBlocker;
  if (blocker) return `Slot ${id} cannot run a trial: ${blocker}`;
  if (slot.manualReservation) return `Slot ${id} is reserved by an operator.`;
  return slot.enabled ? null : `Slot ${id} is disabled.`;
}

/** Whole micro-dollars, so summed prices compare as written: 0.1 + 0.2 fits a budget of 0.3. */
const roundUsd = (amount: number) => Math.round(amount * 1e6) / 1e6;

export interface EvalRunPlan {
  trials: EvalRunTrial[];
  /** Null when some arm has no known cost. */
  estimateUsd: number | null;
  problems: string[];
}

function budgetProblems(
  { budgetUsd }: EvalRunRequest,
  trials: readonly EvalRunTrial[],
  estimateUsd: number | null,
): string[] {
  if (budgetUsd === undefined || !trials.length) return [];
  if (estimateUsd === null) {
    const unpriced = new Set(
      trials.flatMap(({ arm, estimateUsd: usd }) => (usd === null ? [arm.label] : [])),
    );
    return [
      `The budget cannot be checked: no cost is recorded for ${[...unpriced].join(', ')}. Add ,cost-usd=<per trial> to the arm.`,
    ];
  }
  return estimateUsd > roundUsd(budgetUsd)
    ? [`The wave may cost $${estimateUsd.toFixed(2)}, over the $${budgetUsd.toFixed(2)} budget.`]
    : [];
}

/** The cases x arms of a wave, with every reason it may not start. */
export function planEvalRun(input: {
  request: EvalRunRequest;
  data: EvalDatasetGetResult;
  caseIds?: readonly string[];
  slots: readonly SlotStatus[];
  recorded: readonly EvalBenchTrial[];
}): EvalRunPlan {
  const { request, data, slots, recorded } = input;
  const { datasetId, project } = data.dataset;
  const wanted = input.caseIds && new Set(input.caseIds);
  const picked = data.cases.filter(({ caseId }) => !wanted || wanted.has(caseId));
  const missing = [...(wanted ?? [])].filter((id) => !picked.some(({ caseId }) => caseId === id));
  const problems = missing.map((id) => `Case ${id} is not in ${datasetId}.`);
  if (!picked.length && !missing.length) problems.push(`Dataset ${datasetId} has no cases.`);
  if (request.arms.some(({ recipeLibraries }) => recipeLibraries?.length === 0))
    problems.push(...[evalNoRecipesProblem(picked) ?? []].flat());
  for (const { label, recipeLibraries } of request.arms) {
    const problem = evalRecipeLibrariesProblem(picked, recipeLibraries);
    if (problem) problems.push(`Arm ${label}: ${problem}`);
  }
  if (
    request.arms.some(({ skillsRef }) => skillsRef) &&
    picked.some(({ taskProfile }) => taskProfile === 'proof')
  )
    problems.push('Proof cases always use their own skills. Remove skills-ref from the arms.');

  const trials: EvalRunTrial[] = [];
  for (const stored of picked) {
    const entry = evalDatasetLaunchCase(stored);
    const problem = entry
      ? evalLaunchCaseProblem(entry)
      : `Case ${stored.caseId} has no package to launch from.`;
    if (problem) problems.push(problem);
    if (!entry) continue;
    const retries = evalCaseReviewRetries(entry.taskProfile, request.reviewMaxRetries);
    for (const own of request.arms) {
      const arm = launchArm(own, entry, retries);
      const cellId = `${entry.datasetItemId}:${arm.id}`;
      const cost = own.costUsd ?? recordedCost(own, recorded);
      trials.push({
        entry,
        arm,
        cellId,
        cellTrialId: evalCellTrialId({
          datasetId,
          cellId,
          arm,
          repeat: false,
          nonce: '',
          reviewMaxRetries: retries,
        }),
        estimateUsd: cost === undefined ? null : cost * (1 + (retries ?? 0)),
      });
    }
  }
  if (new Set(trials.map(({ cellTrialId }) => cellTrialId)).size !== trials.length)
    problems.push(
      'Two arms are identical. Change a runner, model, recipes, skills ref or template.',
    );
  problems.push(
    ...request.slots.flatMap(
      (id) =>
        slotProblem(
          id,
          slots.find(({ slot }) => slot === id),
          project,
        ) ?? [],
    ),
  );
  const sum = trials.reduce<number | null>(
    (total, trial) =>
      total === null || trial.estimateUsd === null ? null : total + trial.estimateUsd,
    0,
  );
  const estimateUsd = sum === null ? null : roundUsd(sum);
  return {
    trials,
    estimateUsd,
    problems: [...problems, ...budgetProblems(request, trials, estimateUsd)],
  };
}
