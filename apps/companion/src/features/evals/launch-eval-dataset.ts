import {
  type DispatchQueueAddResult,
  evalArmAxes,
  evalCandidateVariant,
  evalCaseReviewRetries,
  evalCellQueueParams,
  evalCellTrialId,
  type EvalDatasetCase,
  evalDatasetLaunchCase,
  evalExperimentCreateParams,
  type EvalExperimentCreateResult,
  type EvalLaunchCase,
  evalLaunchCaseProblem,
  evalSuiteCapGroupId,
  type EvalSuiteCapUpdateResult,
  Methods,
} from '@farmslot/protocol';

import type { GatewayClient } from '../../lib/gateway-client';

export interface EvalSheetArm {
  id: string;
  runner: string;
  model: string;
}

export interface EvalLaunchOutcome {
  queued: number;
  failures: string[];
}

const CREATE_TIMEOUT_MS = 60_000;

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function evalArmLabel({ runner, model }: Pick<EvalSheetArm, 'runner' | 'model'>): string {
  return [runner || 'Choose a runner', model].filter(Boolean).join(' / ');
}

/** What blocks the launch, for the operator to read before the button works. */
export function evalSheetProblems(
  cases: readonly EvalDatasetCase[],
  arms: readonly EvalSheetArm[],
): string[] {
  const names = arms.map(evalArmLabel);
  return [
    ...(cases.length ? [] : ['This dataset has no cases.']),
    ...(arms.every((arm) => arm.runner) ? [] : ['Choose a runner for every arm.']),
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
  cap: number;
  client: Pick<GatewayClient, 'request'>;
}): Promise<EvalLaunchOutcome> {
  const { datasetId, arms, reviewMaxRetries, client } = input;
  const capGroupId = evalSuiteCapGroupId(datasetId);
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
    const variant = evalCandidateVariant({ ...arm, taskProfile, templateName: taskProfile });
    await client.request<DispatchQueueAddResult>(
      Methods.DISPATCH_QUEUE_ADD,
      evalCellQueueParams({
        entry,
        caseSelectionId: entry.datasetItemId,
        arm: {
          ...arm,
          label: evalArmLabel(arm),
          variant,
          axes: evalArmAxes({ ...arm, taskProfile, reviewMaxRetries: retries }),
        },
        experiment,
        datasetId,
        capGroupId,
        cellId,
        trialId: evalCellTrialId({
          datasetId,
          cellId,
          arm: { variant },
          repeat: false,
          nonce: '',
          reviewMaxRetries: retries,
        }),
        reviewMaxRetries,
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
