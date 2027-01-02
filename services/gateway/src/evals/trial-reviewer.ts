// Who reviews a trial, settled before its run exists: a reviewer that cannot launch is refused at
// eval.trial.start instead of after the worker has finished.
import type { EvalTrialStartParams } from '@farmslot/protocol';

import {
  requestedReviewEffort,
  resolveReviewEffort,
  resolveReviewRunnerModel,
  shouldSkipForDisabledReviewConfig,
} from '../review/orchestrator/policy.js';
import { getReviewConfig } from '../review/templates.js';

import { EVAL_TRIAL_START_VALIDATION_PREFIX } from './trial-validation.js';

type ReviewConfig = Awaited<ReturnType<typeof getReviewConfig>>;

export interface TrialReviewer {
  reviewRunner: string;
  model: string;
}

/** Runs a reviewer check as trial validation: a queued eval cell then fails once, without retry. */
function asTrialValidation<T>(check: () => T): T {
  try {
    return check();
  } catch (error) {
    throw new Error(`${EVAL_TRIAL_START_VALIDATION_PREFIX} ${(error as Error).message}`, {
      cause: error,
    });
  }
}

/** The reviewer a trial names over the project's; undefined when it names none. */
export async function namedTrialReviewer(
  params: Pick<EvalTrialStartParams, 'project' | 'reviewRunner' | 'reviewModel'>,
): Promise<TrialReviewer | undefined> {
  if (params.reviewRunner === undefined && params.reviewModel === undefined) return undefined;
  const config = await getReviewConfig(params.project);
  return asTrialValidation(() =>
    resolveReviewRunnerModel(config, {
      reviewRunner: params.reviewRunner,
      model: params.reviewModel,
    }),
  );
}

/** Refuses a runner, model and effort that the review step would refuse after the worker's run. */
export function assertReviewerLaunchable(
  config: Pick<ReviewConfig, 'enabled' | 'runner' | 'model' | 'effort'>,
  named?: TrialReviewer,
): void {
  if (shouldSkipForDisabledReviewConfig(config, { evalJudge: true })) return;
  asTrialValidation(() => {
    const { reviewRunner, model } = resolveReviewRunnerModel(config, named);
    resolveReviewEffort({
      runner: reviewRunner,
      model,
      effort: requestedReviewEffort(config, {}, reviewRunner),
      // First-output judging always reviews cold.
      mode: 'cold',
    });
  });
}

export async function assertTrialReviewerLaunchable(
  params: Pick<EvalTrialStartParams, 'project' | 'review'>,
  named: TrialReviewer | undefined,
): Promise<void> {
  if (params.review === false) return;
  assertReviewerLaunchable(await getReviewConfig(params.project), named);
}
