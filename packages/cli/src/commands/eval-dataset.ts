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
  type EvalDatasetUpdateParams,
  type EvalDatasetUpdateResult,
  evalReferenceView,
  evalReviewRangeProblem,
  isEvalDatasetCaseFields,
  isRecord,
  Methods,
  type Run,
  type RunGetParams,
  type RunGetResult,
} from '@farmslot/protocol';

import { type CommandContext, resolveContext } from '../context.js';
import { createEmitter } from '../envelope.js';

import { caseFromRun } from './eval-dataset-run-case.js';

export interface AddCaseOptions {
  dataset: string;
  file?: string;
  run?: string;
  caseId?: string;
  pr?: string;
  repo?: string;
  baseCommit?: string;
  headCommit?: string;
  profile?: string;
  problemFile?: string;
  label?: string;
  split?: string;
  tag?: string[];
}

const usage = (message: string, userAction = 'See `farmslot eval dataset add-case --help`.') =>
  Object.assign(new Error(message), { code: 'EVAL_DATASET_USAGE', userAction });

/** `--tag a --tag b,c`. The gateway normalizes them, so only separators are handled here. */
export const collectTags = (value: string, previous: string[] = []) => [
  ...previous,
  ...value.split(',').filter((tag) => tag.trim()),
];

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

/** A merged PR, or for a review the repository its two commits are in. */
function sourceFromFlags({ pr, repo, headCommit }: AddCaseOptions, review: boolean) {
  if (repo !== undefined) {
    if (pr) throw usage('Name the source with --pr or with --repo, not both');
    if (!review) throw usage('--repo goes with --profile review; use --pr for other profiles');
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw usage(`--repo must be owner/repo; got ${repo}`);
    return { kind: 'git-ref', ref: headCommit ?? '', repository: repo };
  }
  const ref = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(pr ?? '');
  if (!ref)
    throw usage(
      'Name the case with --file <json>, or with --pr <owner/repo#N>; a review also takes --repo <owner/repo>',
    );
  return { kind: 'merged-pr', repo: ref[1], prNumber: Number(ref[2]) };
}

function caseFromFlags(options: AddCaseOptions): unknown {
  const review = options.profile === 'review';
  const source = sourceFromFlags(options, review);
  if (!options.problemFile)
    throw usage(
      `${options.pr ? '--pr' : '--repo'} needs --problem-file with the ticket problem text`,
    );
  const problemStatement = readText(options.problemFile, 'the problem text').trim();
  if (!problemStatement) throw usage(`${options.problemFile} is empty`);
  if (options.profile === 'proof')
    throw usage('A proof case carries criteria and a QA snapshot; pass it with --file');
  const { baseCommit, headCommit } = options;
  if (!review && (baseCommit || headCommit))
    throw usage('--base-commit and --head-commit go with --profile review');
  return {
    source,
    taskProfile: options.profile ?? 'fix-bug',
    ...(review ? { baseCommit, headCommit } : {}),
    problemStatement,
    ...(options.label ? { label: options.label } : {}),
    ...(options.split ? { metadata: { split: options.split } } : {}),
  };
}

function caseFromRunFlags(
  run: Run,
  { label, split, ...flags }: Omit<AddCaseOptions, 'dataset' | 'file' | 'caseId' | 'tag'>,
) {
  delete flags.run;
  if (Object.values(flags).some((value) => value !== undefined))
    throw usage('--run takes the source and problem text from the run; drop the other case flags');
  return {
    ...caseFromRun(run),
    ...(label ? { label } : {}),
    ...(split ? { metadata: { split } } : {}),
  };
}

/** The upsert a case file, a run or the flags describe; the gateway checks it again. */
export function addCaseParams(options: AddCaseOptions, run?: Run): EvalDatasetCaseUpsertParams {
  const { dataset, file, caseId, tag, ...flags } = options;
  const mixed = Object.keys(flags).filter((key) => flags[key as keyof typeof flags] !== undefined);
  if (file && mixed.length) throw usage('--file holds the whole case; drop the other case flags');
  // Tagging a stored case, or listing it here, needs none of its fields.
  if (caseId && !file && !mixed.length)
    return { datasetId: dataset, case: { caseId }, ...(tag ? { tags: tag } : {}) };
  const fields = file
    ? caseFromFile(file)
    : run
      ? caseFromRunFlags(run, flags)
      : caseFromFlags(options);
  if (isRecord(fields) && fields.taskProfile === 'review') {
    const problem = evalReviewRangeProblem(fields);
    if (problem)
      throw usage(`${problem} Use --base-commit and --head-commit, or set both in the file.`);
  }
  if (!isEvalDatasetCaseFields(fields))
    throw usage(
      `A case needs a valid source and a taskProfile of ${EVAL_TASK_PROFILES.join(', ')}; a proof case also needs its proof input, and only a review case takes baseCommit and headCommit`,
    );
  return {
    datasetId: dataset,
    case: { ...fields, ...(caseId ? { caseId } : {}) },
    ...(tag ? { tags: tag } : {}),
  };
}

const tagText = (tags: readonly string[] = []) => tags.map((tag) => `#${tag}`).join(' ');

const caseLine = (entry: EvalDatasetCase) =>
  [
    entry.caseId,
    entry.taskProfile,
    evalReferenceView(entry.source).label,
    ...(entry.baseCommit && entry.headCommit
      ? [`${entry.baseCommit.slice(0, 7)}..${entry.headCommit.slice(0, 7)}`]
      : []),
    entry.label?.trim() ?? '',
    ...(entry.tags?.length ? [tagText(entry.tags)] : []),
  ].join('  ');

export function formatDataset({ dataset, cases }: EvalDatasetGetResult): string {
  return [
    `${dataset.datasetId}  ${dataset.project}  ${dataset.label}`,
    ...(dataset.description ? [dataset.description] : []),
    ...(dataset.tags?.length ? [tagText(dataset.tags)] : []),
    ...(cases.length ? cases.map((entry) => `  ${caseLine(entry)}`) : ['  no cases yet']),
    '',
  ].join('\n');
}

export function formatDatasetList({ datasets }: EvalDatasetListResult): string {
  if (!datasets.length) return 'No eval datasets.\n';
  return datasets
    .map(
      ({ datasetId, project, label, caseCount, tags }) =>
        `${datasetId}  ${project}  ${caseCount} case${caseCount === 1 ? '' : 's'}  ${label}${tags?.length ? `  ${tagText(tags)}` : ''}\n`,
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

function registerAddCase(dataset: Command): void {
  dataset
    .command('add-case')
    .description('Store a case and add it to a dataset. The same work is stored once')
    .requiredOption('--dataset <id>', 'Dataset to add it to')
    .option('--file <json>', 'Whole case: { source, taskProfile, problemStatement, ... }')
    .option('--run <runId>', 'Run whose ticket, repository and commits make the case')
    .option('--pr <owner/repo#N>', 'Merged PR the case replays, instead of --file')
    .option('--repo <owner/repo>', 'Repository of a review case that has no PR, instead of --pr')
    .option('--base-commit <sha>', 'Full commit a review case starts from; needs --profile review')
    .option('--head-commit <sha>', 'Full last commit a review case reads; needs --profile review')
    .option('--problem-file <file>', 'Ticket problem text the worker reads; needed without --file')
    .option('--profile <profile>', 'fix-bug (default), dev or review; not with --file')
    .option('--label <text>', 'Name people see; not with --file')
    .option('--split <name>', 'Split to file it under, such as dev or holdout; not with --file')
    .option(
      '--tag <tag>',
      'Replace the tags of the case; repeatable or comma-separated, --tag "" removes them',
      collectTags,
    )
    .option(
      '--case-id <id>',
      'Id of the stored case (default: found or generated). Alone, it tags or adds that case',
    )
    .action((options: AddCaseOptions, cmd: Command) =>
      report(
        cmd,
        async (client) => {
          const run =
            options.run && !options.file
              ? await client.call<RunGetResult>(Methods.RUN_GET, {
                  runId: options.run,
                } satisfies RunGetParams)
              : undefined;
          return client.call<EvalDatasetCaseUpsertResult>(
            Methods.EVAL_DATASET_CASE_UPSERT,
            addCaseParams(options, run?.run),
          );
        },
        ({ outcome, case: entry, dataset: { datasetId, items } }) =>
          `${outcome} ${entry.caseId} in ${datasetId} (${items.length} case(s))\n`,
      ),
    );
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
    .option('--tag <tag>', 'Tag to file it under; repeatable or comma-separated', collectTags)
    .action(
      (
        options: { dataset?: string; case?: string[]; tag?: string[] } & Pick<
          EvalDatasetCreateParams,
          'project' | 'label' | 'description'
        >,
        cmd: Command,
      ) => {
        const { dataset: datasetId, case: caseIds, tag: tags, ...fields } = options;
        const params: EvalDatasetCreateParams = { ...fields, datasetId, caseIds, tags };
        return report(
          cmd,
          (client) => client.call<EvalDatasetCreateResult>(Methods.EVAL_DATASET_CREATE, params),
          ({ dataset: created }) =>
            `Created ${created.datasetId} with ${created.items.length} case(s)\n`,
        );
      },
    );

  dataset
    .command('update <dataset>')
    .description('Change the name, description or tags of a dataset; the rest stays')
    .option('--label <text>', 'Name people see')
    .option('--description <text>', 'What the suite is for; empty text removes it')
    .option(
      '--tag <tag>',
      'Replace its tags; repeatable or comma-separated, --tag "" removes them',
      collectTags,
    )
    .action(
      (
        datasetId: string,
        options: { tag?: string[] } & Pick<EvalDatasetUpdateParams, 'label' | 'description'>,
        cmd: Command,
      ) => {
        const { tag: tags, ...fields } = options;
        const params: EvalDatasetUpdateParams = { datasetId, ...fields, tags };
        return report(
          cmd,
          (client) => client.call<EvalDatasetUpdateResult>(Methods.EVAL_DATASET_UPDATE, params),
          ({ dataset: updated }) =>
            `Updated ${[updated.datasetId, updated.label, tagText(updated.tags)].filter(Boolean).join('  ')}\n`,
        );
      },
    );

  registerAddCase(dataset);
}
