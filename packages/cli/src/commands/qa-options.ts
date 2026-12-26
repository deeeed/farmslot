import type { Command } from 'commander';

import {
  assertPRReviewOptions,
  type QaDeltaPolicy,
  qaDispatchMode,
  type RunCreateParams,
} from '@farmslot/protocol';

import type { RunCreateCliOptions } from './run.js';

export function addQaOptions(command: Command) {
  return command
    .option(
      '--qa-profile <id>',
      'Farm-owned QA profile for --flow-type qa (otherwise farm default)',
    )
    .option('--qa-inputs <json>', 'JSON object of skill inputs for --flow-type qa')
    .option('--qa-mode <cold|warm>', 'Cold QA or warm QA with retained drafts')
    .option('--prior-qa-run <runId>', 'Select a prior QA run (implies warm QA)')
    .option(
      '--qa-delta-policy <replay-all|delta-only>',
      'Warm QA for a PR dev loop: rerun every case (replay-all, default) or carry unaffected proved cases forward (delta-only)',
    );
}

/** Farm selection stays on the gateway; the CLI validates and forwards explicit QA inputs. */
export function buildQaDispatchParams(
  opts: Pick<
    RunCreateCliOptions,
    | 'flowType'
    | 'qaProfile'
    | 'qaInputs'
    | 'reviewMachine'
    | 'qaMode'
    | 'priorQaRun'
    | 'qaDeltaPolicy'
  >,
): Pick<RunCreateParams, 'qaProfileId' | 'qaInputs' | 'qaMode' | 'priorQaRunId' | 'qaDeltaPolicy'> {
  const qaMode = qaDispatchMode({ ...opts, priorQaRunId: opts.priorQaRun });
  if (opts.flowType !== 'qa') {
    if (opts.qaProfile !== undefined || opts.qaInputs !== undefined)
      throw new Error('--qa-profile and --qa-inputs require explicit --flow-type qa');
    return {};
  }
  if (opts.reviewMachine)
    throw new Error('--review-machine selects a static review workspace; QA uses a runtime slot');
  let inputs: unknown;
  if (opts.qaInputs !== undefined) {
    try {
      inputs = JSON.parse(opts.qaInputs, (_key, value: unknown) => {
        if (typeof value === 'number' && !Number.isFinite(value))
          throw new Error('numbers must be finite');
        return value;
      });
    } catch (error) {
      throw new Error(`--qa-inputs must be a valid JSON object: ${(error as Error).message}`, {
        cause: error,
      });
    }
  }
  // Reuse the protocol's QA field validation without selecting a farm preset here.
  // This validation envelope carries QA fields, not a reviewer-session request.
  const review: unknown = {
    mode: 'cold',
    workflow: 'qa',
    ...(opts.qaProfile !== undefined ? { qaProfileId: opts.qaProfile } : {}),
    ...(opts.qaInputs !== undefined ? { qaInputs: inputs } : {}),
  };
  assertPRReviewOptions(review);
  return {
    ...(qaMode ? { qaMode } : {}),
    ...(opts.priorQaRun ? { priorQaRunId: opts.priorQaRun } : {}),
    ...(opts.qaDeltaPolicy ? { qaDeltaPolicy: opts.qaDeltaPolicy as QaDeltaPolicy } : {}),
    ...(review.qaProfileId !== undefined ? { qaProfileId: review.qaProfileId } : {}),
    ...(review.qaInputs !== undefined ? { qaInputs: review.qaInputs } : {}),
  };
}
