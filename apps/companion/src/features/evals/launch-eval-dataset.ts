import {
  type DispatchQueueAddResult,
  EVAL_UNJUDGED_LABEL,
  evalArmAxes,
  evalCandidateVariant,
  evalCaseRecipeLibraries,
  evalCaseReviewRetries,
  evalCellQueueParams,
  evalCellTrialId,
  type EvalDatasetCase,
  evalDatasetLaunchCase,
  evalExperimentCreateParams,
  type EvalExperimentCreateResult,
  type EvalLaunchCase,
  evalLaunchCaseProblem,
  type EvalLinkedPlan,
  evalNoRecipesProblem,
  evalSuiteCapGroupId,
  type EvalSuiteCapUpdateResult,
  Methods,
} from '@farmslot/protocol';

import type { GatewayClient } from '../../lib/gateway-client';

export interface EvalSheetArm {
  id: string;
  runner: string;
  model: string;
  /** A name given in a linked plan; otherwise the arm is called by its runner and model. */
  label?: string;
  /** A no-recipe baseline: the worker gets no recipe library and no recipe harness. */
  noRecipes?: boolean;
}

export interface EvalLaunchOutcome {
  queued: number;
  failures: string[];
}

const CREATE_TIMEOUT_MS = 60_000;

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function evalArmLabel({
  runner,
  model,
  label,
  noRecipes,
}: Omit<EvalSheetArm, 'id'>): string {
  if (label) return label;
  const name = [runner || 'Choose a runner', model].filter(Boolean).join(' / ');
  return noRecipes ? `${name} · No recipes` : name;
}

/** The cases a linked plan takes; every case without one. */
export function plannedCases(
  cases: readonly EvalDatasetCase[],
  plan: EvalLinkedPlan | null,
): readonly EvalDatasetCase[] {
  const picked = plan?.picked;
  return picked ? cases.filter((entry) => picked.includes(entry.caseId)) : cases;
}

/** Says what a linked plan sets that this sheet would drop; nothing when it can launch it. */
export function linkedPlanProblem(plan?: EvalLinkedPlan | null): string[] {
  if (!plan?.unsupported.length) return [];
  return [
    `This plan has ${plan.unsupported.join(', ')}. Launch it in Command Center, or start again from a dataset here.`,
  ];
}

/** What blocks the launch, for the operator to read before the button works. */
export function evalSheetProblems(
  cases: readonly EvalDatasetCase[],
  arms: readonly EvalSheetArm[],
  plan?: EvalLinkedPlan | null,
): string[] {
  // A reviewer runs no recipe either way, so a No recipes arm repeats its plain one.
  const review = cases.some(({ taskProfile }) => taskProfile === 'review');
  const names = arms.map(({ runner, model, noRecipes }) =>
    evalArmLabel({ runner, model, noRecipes: noRecipes && !review }),
  );
  return [
    ...linkedPlanProblem(plan),
    ...(cases.length ? [] : ['No case is picked.']),
    ...(arms.every((arm) => arm.runner) ? [] : ['Choose a runner for every arm.']),
    ...(arms.some((arm) => arm.noRecipes) ? [evalNoRecipesProblem(cases) ?? []].flat() : []),
    ...(new Set(names).size === names.length ? [] : ['Two arms use the same runner and model.']),
    ...cases.flatMap((entry) => {
      const launch = evalDatasetLaunchCase(entry);
      if (!launch) return [`${entry.label ?? entry.caseId} has no package to launch from.`];
      return evalLaunchCaseProblem(launch) ?? [];
    }),
  ];
}

/**
 * Queues every case x arm of a stored dataset under its slot cap. The dispatch queue starts each
 * through `eval.trial.start`. One case or arm that fails never stops the others.
 */
export async function launchEvalDataset(input: {
  datasetId: string;
  cases: readonly EvalDatasetCase[];
  arms: readonly EvalSheetArm[];
  reviewMaxRetries: number;
  /** `false` launches every trial without its LLM judge. */
  review?: false;
  /** Only a cap the operator set here; the suite keeps its current one otherwise. */
  cap?: number;
  client: Pick<GatewayClient, 'request'>;
}): Promise<EvalLaunchOutcome> {
  const { datasetId, arms, reviewMaxRetries, review, client } = input;
  const capGroupId = evalSuiteCapGroupId(datasetId);
  if (input.cap !== undefined)
    await client.request<EvalSuiteCapUpdateResult>(Methods.EVAL_SUITE_CAP_UPDATE, {
      capGroupId,
      suiteId: datasetId,
      cap: input.cap,
    });
  const outcome: EvalLaunchOutcome = { queued: 0, failures: [] };
  const launchArm = async (
    entry: EvalLaunchCase,
    arm: EvalSheetArm,
    experiment: EvalExperimentCreateResult,
  ) => {
    const { taskProfile } = entry;
    const cellId = `${entry.datasetItemId}:${arm.id}`;
    const retries = evalCaseReviewRetries(taskProfile, reviewMaxRetries);
    const { noRecipes, ...choice } = arm;
    const recipeLibraries = evalCaseRecipeLibraries(taskProfile, noRecipes ? [] : undefined);
    const variant = evalCandidateVariant({ ...arm, taskProfile, templateName: taskProfile });
    await client.request<DispatchQueueAddResult>(
      Methods.DISPATCH_QUEUE_ADD,
      evalCellQueueParams({
        entry,
        caseSelectionId: entry.datasetItemId,
        arm: {
          ...choice,
          recipeLibraries,
          label:
            review === false ? `${evalArmLabel(arm)} · ${EVAL_UNJUDGED_LABEL}` : evalArmLabel(arm),
          variant,
          axes: evalArmAxes({ ...arm, taskProfile, reviewMaxRetries: retries, review }),
        },
        experiment,
        datasetId,
        capGroupId,
        cellId,
        trialId: evalCellTrialId({
          datasetId,
          cellId,
          arm: { variant, recipeLibraries },
          repeat: false,
          nonce: '',
          reviewMaxRetries: retries,
          review,
        }),
        reviewMaxRetries,
        review,
      }),
      CREATE_TIMEOUT_MS,
    );
  };
  for (const stored of input.cases) {
    const entry = evalDatasetLaunchCase(stored);
    if (!entry) continue;
    try {
      const experiment = await client.request<EvalExperimentCreateResult>(
        Methods.EVAL_EXPERIMENT_CREATE,
        evalExperimentCreateParams(entry, datasetId),
        CREATE_TIMEOUT_MS,
      );
      for (const arm of arms) {
        try {
          await launchArm(entry, arm, experiment);
          outcome.queued++;
        } catch (error) {
          // The sheet lists each arm that was refused; the rest of the matrix still launches.
          outcome.failures.push(`${entry.label} / ${evalArmLabel(arm)}: ${reasonOf(error)}`);
        }
      }
    } catch (error) {
      // Same for a case the gateway refuses.
      outcome.failures.push(`${entry.label}: ${reasonOf(error)}`);
    }
  }
  return outcome;
}
