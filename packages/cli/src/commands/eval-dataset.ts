// eval-dataset.ts — manage the saved eval suites Command Center and Companion launch from
import { readFileSync } from 'node:fs';

import type { Command } from 'commander';

import {
  EVAL_TASK_PROFILES,
  type EvalDatasetCase,
  type EvalDatasetCaseUpsertParams,
  type EvalDatasetCaseUpsertResult,
  type EvalDatasetCreateParams,
  type EvalDatasetCreateResult,
  type EvalDatasetGetParams,
  type EvalDatasetGetResult,
  type EvalDatasetListParams,
  type EvalDatasetListResult,
  evalReferenceView,
  isEvalDatasetCaseFields,
  Methods,
} from '@farmslot/protocol';

import { type CommandContext, resolveContext } from '../context.js';
import { createEmitter } from '../envelope.js';

export interface AddCaseOptions {
  dataset: string;
  file?: string;
  caseId?: string;
  pr?: string;
  profile?: string;
  problemFile?: string;
  label?: string;
  base?: string;
  split?: string;
}

const usage = (message: string, userAction = 'See `farmslot eval dataset add-case --help`.') =>
  Object.assign(new Error(message), { code: 'EVAL_DATASET_USAGE', userAction });

function readText(file: string, what: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    throw Object.assign(usage(`Cannot read ${what} from ${file}: ${(error as Error).message}`), {
      cause: error,
    });
  }
}

function caseFromFile(file: string): unknown {
  const content = readText(file, 'a case');
  try {
    return JSON.parse(content);
  } catch (error) {
    throw Object.assign(usage(`${file} is not valid JSON`), { cause: error });
  }
}

function caseFromFlags(options: AddCaseOptions): unknown {
  const ref = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(options.pr ?? '');
  if (!ref) throw usage('Name the case with --file <json>, or with --pr <owner/repo#N>');
  if (!options.problemFile) throw usage('--pr needs --problem-file with the ticket problem text');
  const problemStatement = readText(options.problemFile, 'the problem text').trim();
  if (!problemStatement) throw usage(`${options.problemFile} is empty`);
  if (options.profile === 'proof')
    throw usage('A proof case carries criteria and a QA snapshot; pass it with --file');
  return {
    source: {
      kind: 'merged-pr',
      repo: ref[1],
      prNumber: Number(ref[2]),
      ...(options.base ? { baseSha: options.base } : {}),
    },
    taskProfile: options.profile ?? 'fix-bug',
    problemStatement,
    ...(options.label ? { label: options.label } : {}),
    ...(options.split ? { metadata: { split: options.split } } : {}),
  };
}

/** The upsert a case file or the flags describe; the gateway checks it again. */
export function addCaseParams(options: AddCaseOptions): EvalDatasetCaseUpsertParams {
  const { dataset, file, caseId, ...flags } = options;
  const mixed = Object.keys(flags).filter((key) => flags[key as keyof typeof flags] !== undefined);
  if (file && mixed.length) throw usage('--file holds the whole case; drop the other case flags');
  const fields = file ? caseFromFile(file) : caseFromFlags(options);
  if (!isEvalDatasetCaseFields(fields))
    throw usage(
      `A case needs a valid source and a taskProfile of ${EVAL_TASK_PROFILES.join(', ')}; a proof case also needs its proof input`,
    );
  return { datasetId: dataset, case: { ...fields, ...(caseId ? { caseId } : {}) } };
}

const caseLine = (entry: EvalDatasetCase) =>
  [
    entry.caseId,
    entry.taskProfile,
    evalReferenceView(entry.source).label,
    entry.label?.trim() ?? '',
  ].join('  ');

export function formatDataset({ dataset, cases }: EvalDatasetGetResult): string {
  return [
    `${dataset.datasetId}  ${dataset.project}  ${dataset.label}`,
    ...(dataset.description ? [dataset.description] : []),
    ...(cases.length ? cases.map((entry) => `  ${caseLine(entry)}`) : ['  no cases yet']),
    '',
  ].join('\n');
}

export function formatDatasetList({ datasets }: EvalDatasetListResult): string {
  if (!datasets.length) return 'No eval datasets.\n';
  return datasets
    .map(
      ({ datasetId, project, label, caseCount }) =>
        `${datasetId}  ${project}  ${caseCount} case${caseCount === 1 ? '' : 's'}  ${label}\n`,
    )
    .join('');
}

/** Reads or writes one dataset and prints it as an envelope or as text. */
async function report<T>(
  cmd: Command,
  request: (client: CommandContext['client']) => Promise<T>,
  text: (result: T) => string,
): Promise<void> {
  const { client, output } = resolveContext(cmd);
  const emit = createEmitter(output, cmd);
  try {
    const result = await request(client);
    if (emit.machine) emit.ok(result);
    else output.write(text(result));
  } catch (error) {
    emit.fail(error);
  }
}

export function registerEvalDatasetCommand(evals: Command): void {
  const dataset = evals
    .command('dataset')
    .description('Saved eval suites, shared with Command Center and Companion');

  dataset
    .command('list')
    .description('List datasets, last changed first')
    .option('--project <name>', 'Only datasets of this project')
    .action((options: EvalDatasetListParams, cmd: Command) =>
      report(
        cmd,
        (client) => client.call<EvalDatasetListResult>(Methods.EVAL_DATASET_LIST, options),
        formatDatasetList,
      ),
    );

  dataset
    .command('show <dataset>')
    .description('Show a dataset and its cases')
    .action((datasetId: string, _options: unknown, cmd: Command) =>
      report(
        cmd,
        (client) =>
          client.call<EvalDatasetGetResult>(Methods.EVAL_DATASET_GET, {
            datasetId,
          } satisfies EvalDatasetGetParams),
        formatDataset,
      ),
    );

  dataset
    .command('create')
    .description('Create a dataset, optionally from cases that are already stored')
    .requiredOption('--project <name>', 'Project of every case')
    .requiredOption('--label <text>', 'Name people see')
    .option('--dataset <id>', 'Dataset id (default: generated)')
    .option('--description <text>', 'What the suite is for')
    .option('--case <id...>', 'Stored case to start with; repeatable')
    .action(
      (
        options: { dataset?: string; case?: string[] } & Pick<
          EvalDatasetCreateParams,
          'project' | 'label' | 'description'
        >,
        cmd: Command,
      ) => {
        const { dataset: datasetId, case: caseIds, ...fields } = options;
        const params: EvalDatasetCreateParams = { ...fields, datasetId, caseIds };
        return report(
          cmd,
          (client) => client.call<EvalDatasetCreateResult>(Methods.EVAL_DATASET_CREATE, params),
          ({ dataset: created }) =>
            `Created ${created.datasetId} with ${created.items.length} case(s)\n`,
        );
      },
    );

  dataset
    .command('add-case')
    .description('Store a case and add it to a dataset. The same work is stored once')
    .requiredOption('--dataset <id>', 'Dataset to add it to')
    .option('--file <json>', 'Whole case: { source, taskProfile, problemStatement, ... }')
    .option('--pr <owner/repo#N>', 'Merged PR the case replays, instead of --file')
    .option('--problem-file <file>', 'Ticket problem text the worker reads; goes with --pr')
    .option('--profile <profile>', 'fix-bug (default) or dev; goes with --pr')
    .option('--label <text>', 'Name people see; goes with --pr')
    .option('--base <sha>', 'Full commit the trial starts from; goes with --pr')
    .option('--split <name>', 'Split to file it under, such as dev or holdout; goes with --pr')
    .option('--case-id <id>', 'Id of the stored case (default: found or generated)')
    .action((options: AddCaseOptions, cmd: Command) =>
      report(
        cmd,
        async (client) =>
          client.call<EvalDatasetCaseUpsertResult>(
            Methods.EVAL_DATASET_CASE_UPSERT,
            addCaseParams(options),
          ),
        ({ outcome, case: entry, dataset: { datasetId, items } }) =>
          `${outcome} ${entry.caseId} in ${datasetId} (${items.length} case(s))\n`,
      ),
    );
}
