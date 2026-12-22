// eval.trial.start wire validation: known keys, value shapes and the normalized selections.
import {
  type EvalTrialStartParams,
  isEvalPackageAxes,
  isNativeProfileReference,
  isValidDomainName,
  normalizeSkillsSourceOverrideInput,
  type SkillsSourceOverride,
} from '@farmslot/protocol';

import { assertNativeCoverageRequest } from '../../evals/native-coverage-guard.js';
import { EVAL_TRIAL_START_VALIDATION_PREFIX } from '../../evals/trial-validation.js';

// Keep strict admission in sync with the protocol, including queued trial payloads.
const EVAL_TRIAL_START_PARAMS: Record<keyof EvalTrialStartParams, true> = {
  project: true,
  experimentManifestPath: true,
  axes: true,
  candidateTemplatePath: true,
  source: true,
  label: true,
  startRef: true,
  runner: true,
  harnessProfile: true,
  model: true,
  transport: true,
  nativeProfile: true,
  review: true,
  reviewRunner: true,
  reviewModel: true,
  effort: true,
  app: true,
  domain: true,
  prepareProfile: true,
  skillsSourceOverride: true,
  skillsRef: true,
  slotId: true,
  allowedSlots: true,
  safetyTier: true,
  variant: true,
  repeat: true,
  trialId: true,
  capGroupId: true,
  suiteId: true,
  isolation: true,
  nativeCoverage: true,
  postFreezeDebrief: true,
};

export function assertEvalTrialStartParams(params: EvalTrialStartParams): void {
  if (!params || typeof params !== 'object' || Array.isArray(params))
    throw new Error(`${EVAL_TRIAL_START_VALIDATION_PREFIX} expected an object`);
  if (
    params.candidateTemplatePath !== undefined &&
    (typeof params.candidateTemplatePath !== 'string' || !params.candidateTemplatePath.trim())
  )
    throw new Error(
      `${EVAL_TRIAL_START_VALIDATION_PREFIX} candidateTemplatePath must be a non-empty string`,
    );
  const unknown = Object.keys(params).filter((key) => !Object.hasOwn(EVAL_TRIAL_START_PARAMS, key));
  if (unknown.length)
    throw new Error(
      `${EVAL_TRIAL_START_VALIDATION_PREFIX} unknown key(s): ${unknown.join(', ')}; allowed: ${Object.keys(EVAL_TRIAL_START_PARAMS).join(', ')}`,
    );
  if (params.review !== undefined && params.review !== false)
    throw new Error(`${EVAL_TRIAL_START_VALIDATION_PREFIX} review must be false`);
  if (
    params.review === false &&
    (params.reviewRunner !== undefined || params.reviewModel !== undefined)
  )
    throw new Error(
      `${EVAL_TRIAL_START_VALIDATION_PREFIX} review:false cannot be combined with reviewRunner or reviewModel`,
    );
  if (!params.project?.trim())
    throw new Error(`${EVAL_TRIAL_START_VALIDATION_PREFIX} missing project`);
  if (!params.experimentManifestPath?.trim())
    throw new Error(`${EVAL_TRIAL_START_VALIDATION_PREFIX} missing experimentManifestPath`);
  if (!params.axes || typeof params.axes !== 'object')
    throw new Error(`${EVAL_TRIAL_START_VALIDATION_PREFIX} missing axes`);
  if (!isEvalPackageAxes(params.axes))
    throw new Error('Invalid candidate axes: expected EvalPackageAxes');
  if (
    params.transport !== undefined &&
    params.transport !== 'tmux' &&
    params.transport !== 'native'
  )
    throw new Error(`${EVAL_TRIAL_START_VALIDATION_PREFIX} transport must be tmux or native`);
  if (params.nativeProfile !== undefined && params.transport !== 'native')
    throw new Error('Native profile selection requires native worker transport');
  if (params.nativeProfile !== undefined && !isNativeProfileReference(params.nativeProfile))
    throw new Error('Invalid native profile reference');
  assertNativeCoverageRequest(params.nativeCoverage, EVAL_TRIAL_START_VALIDATION_PREFIX);
  assertPostFreezeDebrief(params.postFreezeDebrief);
  trialPrepareProfile(params);
  trialDomain(params);
  trialSkillsSource(params);
}

function assertPostFreezeDebrief(value: unknown): void {
  if (value !== undefined && typeof value !== 'boolean')
    throw new Error(`${EVAL_TRIAL_START_VALIDATION_PREFIX} postFreezeDebrief must be a boolean`);
}

/** Same fail-closed normalization as `run.create`; the trial accepts only the path string form. */
export function trialSkillsSource(params: EvalTrialStartParams): SkillsSourceOverride | undefined {
  if (params.skillsSourceOverride !== undefined && typeof params.skillsSourceOverride !== 'string')
    throw new Error(
      `${EVAL_TRIAL_START_VALIDATION_PREFIX} skillsSourceOverride must be an absolute local path string`,
    );
  try {
    return normalizeSkillsSourceOverrideInput(params);
  } catch (error) {
    throw new Error(`${EVAL_TRIAL_START_VALIDATION_PREFIX} ${(error as Error).message}`, {
      cause: error,
    });
  }
}

export function trialDomain(params: EvalTrialStartParams): string | undefined {
  if (params.domain === undefined) return undefined;
  if (typeof params.domain !== 'string')
    throw new Error(`${EVAL_TRIAL_START_VALIDATION_PREFIX} domain must be a string`);
  const domain = params.domain.trim();
  if (!domain) return undefined;
  if (!isValidDomainName(domain))
    throw new Error(
      `${EVAL_TRIAL_START_VALIDATION_PREFIX} domain must be a lowercase slug (a-z, 0-9, '._-', no leading/trailing punctuation)`,
    );
  return domain;
}

export function trialPrepareProfile(params: EvalTrialStartParams): string | undefined {
  if (params.prepareProfile === undefined) return undefined;
  if (typeof params.prepareProfile !== 'string')
    throw new Error(`${EVAL_TRIAL_START_VALIDATION_PREFIX} prepareProfile must be a string`);
  const profile = params.prepareProfile.trim();
  return profile || undefined;
}
