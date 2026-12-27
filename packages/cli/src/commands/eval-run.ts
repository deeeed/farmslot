// eval-run.ts — launch a saved suite as a guarded wave of trials
import type { Command } from 'commander';

import {
  type EvalBenchResult,
  evalCellQueueParams,
  type EvalDatasetGetResult,
  evalExperimentCreateParams,
  type EvalExperimentCreateResult,
  evalMatrixSummary,
  evalSuiteCapGroupId,
  type EvalTrialStartParams,
  type EvalTrialStartResult,
  type FleetStatusResult,
  Methods,
} from '@farmslot/protocol';

import { green, red } from '../colors.js';
import { type CommandContext, resolveContext } from '../context.js';
import { createEmitter } from '../envelope.js';
import { withProgress } from '../progress.js';

import {
  type EvalRunOptions,
  type EvalRunPlan,
  type EvalRunRequest,
  evalRunRequest,
  type EvalRunTrial,
  planEvalRun,
} from './eval-run-plan.js';
import { resolveRpcGatewayTimeoutMs } from './rpc.js';

type Client = Pick<CommandContext['client'], 'call'>;

export interface EvalRunTrialReport {
  caseId: string;
  arm: string;
  /** Known before the start; the same cell keeps it. */
  cellTrialId: string;
  /** The recorded trial, once the gateway has it. */
  trialId?: string;
  /** `reused`: this cell already had the trial, so nothing new started. */
  status: 'planned' | 'started' | 'reused' | 'failed';
  estimateUsd: number | null;
  runId?: string;
  error?: string;
}

export interface EvalRunReport {
  datasetId: string;
  dryRun: boolean;
  slots: string[];
  reviewMaxRetries: number;
  budgetUsd: number | null;
  /** From recorded or given trial costs. It guards the launch; it does not stop a running trial. */
  estimateUsd: number | null;
  trials: EvalRunTrialReport[];
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The start both apps' queue cells hold, on the slots this wave may use. */
function trialStartParams(
  trial: EvalRunTrial,
  experiment: EvalExperimentCreateResult,
  datasetId: string,
  { slots, reviewMaxRetries }: EvalRunRequest,
): EvalTrialStartParams {
  const { entry, arm, cellId, cellTrialId } = trial;
  const { evalCell } = evalCellQueueParams({
    entry,
    caseSelectionId: entry.datasetItemId,
    arm,
    experiment,
    datasetId,
    capGroupId: evalSuiteCapGroupId(datasetId),
    cellId,
    trialId: cellTrialId,
    reviewMaxRetries,
  });
  return {
    ...evalCell.trialStartParams,
    ...(slots.length === 1 ? { slotId: slots[0] } : { allowedSlots: slots }),
  };
}

const reportOf = (
  { entry, arm, cellTrialId, estimateUsd }: EvalRunTrial,
  outcome: Pick<EvalRunTrialReport, 'status' | 'trialId' | 'runId' | 'error'>,
): EvalRunTrialReport => ({
  caseId: entry.datasetItemId,
  arm: arm.label,
  cellTrialId,
  estimateUsd,
  ...outcome,
});

/** Starts the planned trials. One case or arm that fails never stops the others. */
async function startTrials(
  client: Client,
  plan: EvalRunPlan,
  request: EvalRunRequest,
  datasetId: string,
): Promise<EvalRunTrialReport[]> {
  const reports: EvalRunTrialReport[] = [];
  for (const entry of new Set(plan.trials.map((trial) => trial.entry))) {
    const own = plan.trials.filter((trial) => trial.entry === entry);
    let experiment: EvalExperimentCreateResult;
    try {
      experiment = await client.call<EvalExperimentCreateResult>(
        Methods.EVAL_EXPERIMENT_CREATE,
        evalExperimentCreateParams(entry, datasetId),
      );
    } catch (error) {
      const failed = { status: 'failed' as const, error: messageOf(error) };
      reports.push(...own.map((trial) => reportOf(trial, failed)));
      continue;
    }
    for (const trial of own) {
      try {
        const result = await client.call<EvalTrialStartResult>(
          Methods.EVAL_TRIAL_START,
          trialStartParams(trial, experiment, datasetId, request),
        );
        const status = result.deduped ? 'reused' : 'started';
        reports.push(reportOf(trial, { status, trialId: result.trialId, runId: result.run?.id }));
      } catch (error) {
        reports.push(reportOf(trial, { status: 'failed', error: messageOf(error) }));
      }
    }
  }
  return reports;
}

/** Checks the whole wave before the first write, then starts it unless this is a dry run. */
export async function evalRun(client: Client, options: EvalRunOptions): Promise<EvalRunReport> {
  const request = evalRunRequest(options);
  const { dataset: datasetId } = options;
  const needsHistory =
    request.budgetUsd !== undefined && request.arms.some(({ costUsd }) => costUsd === undefined);
  const [data, { fleet }, bench] = await Promise.all([
    client.call<EvalDatasetGetResult>(Methods.EVAL_DATASET_GET, { datasetId }),
    client.call<FleetStatusResult>(Methods.FLEET_STATUS, {}),
    needsHistory ? client.call<EvalBenchResult>(Methods.EVAL_BENCH_GET, {}) : undefined,
  ]);
  const plan = planEvalRun({
    request,
    data,
    caseIds: options.case,
    slots: fleet.slots,
    recorded: bench?.trials ?? [],
  });
  if (plan.problems.length)
    throw Object.assign(new Error(plan.problems.join('\n')), {
      code: 'EVAL_RUN_REFUSED',
      userAction: 'Nothing was started. Fix the reported problems, then check with --dry-run.',
      details: { problems: plan.problems, estimateUsd: plan.estimateUsd },
    });
  return {
    datasetId,
    dryRun: options.dryRun === true,
    slots: request.slots,
    reviewMaxRetries: request.reviewMaxRetries,
    budgetUsd: request.budgetUsd ?? null,
    estimateUsd: plan.estimateUsd,
    trials: options.dryRun
      ? plan.trials.map((trial) => reportOf(trial, { status: 'planned' }))
      : await startTrials(client, plan, request, datasetId),
  };
}

export function formatEvalRun(report: EvalRunReport): string {
  const { trials, estimateUsd, budgetUsd, reviewMaxRetries } = report;
  const cases = new Set(trials.map(({ caseId }) => caseId)).size;
  const cost = estimateUsd === null ? 'cost unknown' : `up to $${estimateUsd.toFixed(2)}`;
  return [
    `${evalMatrixSummary(cases, trials.length / cases)} on ${report.slots.join(', ')}`,
    `${reviewMaxRetries} fix rounds, ${cost}${budgetUsd === null ? '' : ` of $${budgetUsd.toFixed(2)}`}`,
    ...trials.map(({ status, caseId, arm, cellTrialId, trialId, error }) => {
      const paint = status === 'failed' ? red : green;
      return `${paint(status)}  ${caseId}  ${arm}  ${error ?? trialId ?? cellTrialId}`;
    }),
    ...(report.dryRun ? ['Dry run: nothing was started.'] : []),
    '',
  ].join('\n');
}

/** A wave with a failed start exits non-zero and still says what did start. */
export function evalRunFailure(report: EvalRunReport): Error | undefined {
  const failed = report.trials.filter(({ status }) => status === 'failed');
  if (!failed.length) return undefined;
  return Object.assign(
    new Error(`${failed.length} of ${report.trials.length} trials did not start`),
    {
      code: 'EVAL_RUN_INCOMPLETE',
      userAction: 'Fix the reported errors and run it again; trials that started are reused.',
      details: report,
    },
  );
}

export function registerEvalRunCommand(evals: Command): void {
  evals
    .command('run')
    .description('Start every picked case with every arm, after checking slots, retries and budget')
    .requiredOption('--dataset <id>', 'Saved dataset to launch')
    .option('--case <id...>', 'Case to run; repeatable (default: every case)')
    .requiredOption(
      '--arm <spec...>',
      'runner/model[,label=..][,recipes=none|core+perps][,skills-ref=..][,template=..][,cost-usd=..]; repeatable',
    )
    .requiredOption(
      '--slot <id...>',
      'Slot the trials may use; repeatable. Busy slots are waited for',
    )
    .option('--review-max-retries <n>', 'Worker fix rounds after the judge, 0 to 5', '0')
    .option(
      '--budget-usd <amount>',
      'Refuse the wave when its estimated cost is higher. Does not stop running trials',
    )
    .option('--dry-run', 'Check and print the wave without starting it')
    .action(async (options: EvalRunOptions, cmd: Command) => {
      const { client, output } = resolveContext(cmd, {
        timeout: resolveRpcGatewayTimeoutMs(
          Methods.EVAL_TRIAL_START,
          {},
          cmd.optsWithGlobals().timeout,
        ),
      });
      const emit = createEmitter(output, cmd);
      try {
        const report = await withProgress(
          options.dryRun ? 'Checking the wave' : 'Starting trials',
          () => evalRun(client, options),
          !emit.machine,
        );
        if (!emit.machine) output.write(formatEvalRun(report));
        const failure = evalRunFailure(report);
        if (failure) emit.fail(failure);
        else if (emit.machine) emit.ok(report);
      } catch (error) {
        emit.fail(error);
      }
    });
}
