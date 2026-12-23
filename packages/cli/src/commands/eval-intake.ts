// eval-intake.ts — turn a Jira ticket, as it read before its PR, into eval case text
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';

import type { Command } from 'commander';

import { type EvalPromptOrigin, isEvalPromptOrigin } from '@farmslot/protocol';

import { createEmitter } from '../envelope.js';
import { OutputContext } from '../output.js';

import { redactCredentials } from './eval-intake-redact.js';
import {
  type AntiSteeringCheck,
  checkAntiSteering,
  jiraText,
  type RemovedToken,
  scrubTicketText,
  textDiff,
} from './eval-intake-text.js';

const run = promisify(execFile);
const JIRA_KEY = /^[A-Z][A-Z0-9_]*-\d+$/;
const PAGE_SIZE = 100;

interface JiraChange {
  created?: string;
  items?: Array<{ field?: string; fromString?: string | null }>;
}
interface JiraComment {
  created?: string;
  updated?: string;
  body?: unknown;
}
/** The issue shape of Jira's REST API with `expand=changelog`. */
export interface JiraIssue {
  key: string;
  self?: string;
  fields: {
    summary?: string;
    description?: unknown;
    created?: string;
    updated?: string;
    comment?: { comments?: JiraComment[]; total?: number };
  };
  changelog?: { histories?: JiraChange[]; total?: number };
}

export interface EvalIntakeOptions {
  jira?: string;
  jiraJson?: string;
  before?: string;
  pr?: string;
  mode?: string;
  sanitizedFile?: string;
}

export interface EvalIntakeResult {
  mode: EvalPromptOrigin;
  /** Only ticket text from before this moment was read. */
  before: string;
  originalText: string;
  /** What a worker may see. */
  cleanedText: string;
  beforeAfterDiff: string;
  removedTokens: RemovedToken[];
  antiSteeringCheck: AntiSteeringCheck;
  /** SHA-256 of `cleanedText`, as `eval.dataset.case.upsert` computes it. */
  objectiveHash: string;
  commentsIncluded: number;
  commentsExcluded: number;
  warnings: string[];
}

function intakeError(code: string, message: string, userAction: string, details?: unknown): Error {
  return Object.assign(new Error(message), { code, userAction, ...(details ? { details } : {}) });
}

const usage = (message: string) =>
  intakeError('EVAL_INTAKE_USAGE', message, 'See `farmslot eval intake --help`.');

function jiraTime(value: string | undefined, what: string): number {
  // Jira writes the offset as +0000, which is not ISO 8601.
  const time = Date.parse((value ?? '').replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
  if (Number.isFinite(time)) return time;
  throw intakeError(
    'EVAL_INTAKE_JIRA_INVALID',
    `${what} has no readable timestamp, so it cannot be placed before the cutoff`,
    'Export the issue again with its created and updated fields.',
  );
}

export function parseCutoff(value: string): number {
  // A time without an offset would mean a different moment on each machine.
  const iso = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))?$/;
  const time = iso.test(value) ? Date.parse(value) : NaN;
  if (Number.isFinite(time)) return time;
  throw usage(`--before must be an ISO date, or a date and time with an offset; got ${value}`);
}

async function commandOutput(command: string, args: string[]): Promise<string> {
  try {
    return (await run(command, args, { maxBuffer: 64 * 1024 * 1024, timeout: 60_000 })).stdout;
  } catch (error) {
    // The helper holds a credential, so its own words are not repeated, only how it ended.
    const failed = error as { code?: unknown; killed?: boolean; stderr?: string };
    const status = /\bHTTP (\d{3})\b/.exec(failed.stderr ?? '')?.[1];
    const ending = failed.killed ? 'timed out' : `failed with exit code ${String(failed.code)}`;
    throw intakeError(
      'EVAL_INTAKE_READ_FAILED',
      failed.code === 'ENOENT'
        ? `${command} is not installed on this machine`
        : `${command} ${ending}${status ? ` (HTTP ${status})` : ''}`,
      command === 'keys-jira'
        ? 'Check the stored Jira credential with `keys-check`, or pass --jira-json <file>.'
        : 'Check `gh auth status`, or pass --before <ISO> without --pr.',
    );
  }
}

/** `keys-jira` reads the token from its own store; only the REST path is on the command line. */
async function jiraGet(path: string): Promise<Record<string, unknown>> {
  const output = await commandOutput('keys-jira', [path]);
  try {
    return JSON.parse(output) as Record<string, unknown>;
  } catch {
    // The parser's message quotes the reply, which may hold anything.
    throw intakeError(
      'EVAL_INTAKE_READ_FAILED',
      'keys-jira did not return JSON',
      'Check the Jira site and credential with `keys-check`, or pass --jira-json <file>.',
    );
  }
}

/** Every row, or an error: a list that stops early would hide a later edit. */
async function jiraPages<T>(path: string, field: string): Promise<T[]> {
  const all: T[] = [];
  let counted = 0;
  for (;;) {
    const page = await jiraGet(`${path}?startAt=${all.length}&maxResults=${PAGE_SIZE}`);
    const rows = Array.isArray(page[field]) ? (page[field] as T[]) : [];
    const { total, startAt = all.length } = page;
    if (
      typeof total !== 'number' ||
      startAt !== all.length ||
      total < counted ||
      (!rows.length && total > all.length)
    )
      throw intakeError(
        'EVAL_INTAKE_HISTORY_MISSING',
        `Jira counts ${String(total)} ${field} from ${path} after returning ${all.length} of ${counted}`,
        'Retry, or pass --jira-json with a complete export.',
      );
    counted = total;
    all.push(...rows);
    if (all.length >= total) return all;
  }
}

async function fetchIssue(key: string): Promise<unknown> {
  const issuePath = `/rest/api/3/issue/${key}`;
  // First, so an edit it already shows is also in the changelog read after it.
  const issue = await jiraGet(`${issuePath}?fields=summary,description,created,updated`);
  const [comments, histories] = await Promise.all([
    jiraPages<JiraComment>(`${issuePath}/comment`, 'comments'),
    jiraPages<JiraChange>(`${issuePath}/changelog`, 'values'),
  ]);
  const fields = typeof issue.fields === 'object' ? issue.fields : {};
  return {
    ...issue,
    fields: { ...fields, comment: { comments, total: comments.length } },
    changelog: { histories, total: histories.length },
  };
}

function readInput<T>(file: string, what: string, parse: (text: string) => T): T {
  try {
    return parse(readFileSync(file, 'utf8'));
  } catch (error) {
    // A parser's message quotes the file, which may hold a credential.
    const reason = error instanceof SyntaxError ? 'it is not valid JSON' : (error as Error).message;
    throw usage(`Cannot read ${what} from ${file}: ${reason}`);
  }
}

function assertIssue(value: unknown): asserts value is JiraIssue {
  const issue = value as Partial<JiraIssue> | null;
  if (
    typeof issue?.key !== 'string' ||
    !JIRA_KEY.test(issue.key) ||
    typeof issue.fields !== 'object' ||
    issue.fields === null
  )
    throw intakeError(
      'EVAL_INTAKE_JIRA_INVALID',
      'The Jira issue needs a key and fields',
      'Export it from /rest/api/3/issue/<KEY>?expand=changelog.',
    );
}

/** Author dates survive a rebase, so the earliest one is when work on the PR began. */
async function firstCommitTime(pr: string): Promise<number> {
  const ref = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(pr);
  if (!ref) throw usage(`--pr must be owner/repo#number; got ${pr}`);
  const output = await commandOutput('gh', [
    'api',
    `repos/${ref[1]}/pulls/${ref[2]}/commits`,
    '--paginate',
    '--jq',
    '.[].commit.author.date',
  ]);
  const times = output.split('\n').filter(Boolean).map(parseCutoff);
  if (times.length) return Math.min(...times);
  throw intakeError('EVAL_INTAKE_READ_FAILED', `${pr} has no commits`, 'Pass --before <ISO>.');
}

/** A field as it read at the cutoff: the first later change records the value it replaced. */
function fieldBefore(issue: JiraIssue, field: 'summary' | 'description', cutoff: number): string {
  const changed = (issue.changelog?.histories ?? [])
    .filter((change) => change.items?.some((item) => item.field === field))
    .map((change) => ({ change, at: jiraTime(change.created, `A ${field} change`) }))
    .filter(({ at }) => at >= cutoff)
    .sort((a, b) => a.at - b.at)[0];
  const previous = changed?.change.items?.find((item) => item.field === field);
  return jiraText(previous ? previous.fromString : issue.fields[field]);
}

export function ticketTextBefore(issue: JiraIssue, cutoff: number) {
  const { fields, changelog } = issue;
  if (jiraTime(fields.created, `Ticket ${issue.key}`) >= cutoff)
    throw intakeError(
      'EVAL_INTAKE_TICKET_TOO_NEW',
      `${issue.key} was created after ${new Date(cutoff).toISOString()}`,
      'Pass a --before time after the ticket was written and before its PR work began.',
    );
  const comments = fields.comment?.comments ?? [];
  // An edit after the cutoff replaced the text, and Jira does not keep the earlier version.
  const included = comments.filter(
    (comment) =>
      jiraTime(comment.created, 'A comment') < cutoff &&
      (comment.updated === undefined || jiraTime(comment.updated, 'A comment') < cutoff),
  );
  const warnings: string[] = [];
  const histories = changelog?.histories;
  const historyComplete = histories && (changelog.total ?? histories.length) <= histories.length;
  if (!historyComplete && (!fields.updated || jiraTime(fields.updated, issue.key) >= cutoff))
    throw intakeError(
      'EVAL_INTAKE_HISTORY_MISSING',
      `${issue.key} changed after the cutoff and its full changelog is missing, so its text may include later edits`,
      'Export the issue again with expand=changelog and every history entry, or use --jira.',
    );
  if ((fields.comment?.total ?? 0) > comments.length)
    warnings.push(`Only ${comments.length} of ${fields.comment?.total} comments were supplied.`);
  const text = [
    `# ${fieldBefore(issue, 'summary', cutoff)}`,
    fieldBefore(issue, 'description', cutoff),
    ...included.map((comment) => `## Comment\n\n${jiraText(comment.body)}`),
  ]
    .filter(Boolean)
    .join('\n\n');
  // `source` is only for the link scrub, which has to see a login before it is redacted.
  return {
    source: text,
    text: redactCredentials(text),
    included: included.length,
    excluded: comments.length - included.length,
    warnings,
  };
}

function hostOf(url: string | undefined): string | undefined {
  return url && URL.canParse(url) ? new URL(url).host : undefined;
}

export async function evalIntake(options: EvalIntakeOptions): Promise<EvalIntakeResult> {
  const mode = options.mode ?? 'verbatim-scrubbed';
  if (!isEvalPromptOrigin(mode))
    throw usage(`--mode must be verbatim-scrubbed or minimal-sanitized; got ${mode}`);
  if (Boolean(options.jira) === Boolean(options.jiraJson))
    throw usage('Pass exactly one of --jira and --jira-json');
  if (options.jira && !JIRA_KEY.test(options.jira))
    throw usage(`--jira must be a ticket key such as ABC-123; got ${options.jira}`);
  if ((mode === 'minimal-sanitized') !== Boolean(options.sanitizedFile))
    throw usage('--sanitized-file goes with --mode minimal-sanitized, and that mode needs it');
  if (!options.before && !options.pr)
    throw usage('Pass --before <ISO>, --pr <owner/repo#N> or both');

  const cutoffs = [
    ...(options.before ? [parseCutoff(options.before)] : []),
    ...(options.pr ? [await firstCommitTime(options.pr)] : []),
  ];
  const cutoff = Math.min(...cutoffs);
  const issue = options.jira
    ? await fetchIssue(options.jira)
    : readInput<unknown>(options.jiraJson!, 'a Jira issue', JSON.parse);
  assertIssue(issue);
  const ticket = ticketTextBefore(issue, cutoff);
  const source = options.sanitizedFile
    ? readInput(options.sanitizedFile, 'the rewrite', (text) => text.replace(/\r\n/g, '\n').trim())
    : ticket.source;
  // A rewrite is scrubbed too: it may repeat a link the ticket had.
  const scrubbed = scrubTicketText(source, { key: issue.key, jiraHost: hostOf(issue.self) });
  const cleanedText = redactCredentials(scrubbed.text);
  if (!cleanedText)
    throw intakeError(
      'EVAL_INTAKE_EMPTY',
      'No task text is left after cleaning',
      'Check the ticket and the --sanitized-file content.',
    );
  const result: EvalIntakeResult = {
    mode,
    before: new Date(cutoff).toISOString(),
    originalText: ticket.text,
    cleanedText,
    beforeAfterDiff: textDiff(ticket.text, cleanedText),
    removedTokens: scrubbed.removed.map((token) => ({
      ...token,
      value: redactCredentials(token.value),
    })),
    antiSteeringCheck:
      mode === 'minimal-sanitized'
        ? checkAntiSteering(ticket.text, cleanedText)
        : { status: 'not-applicable', introducedPaths: [], introducedSymbols: [] },
    objectiveHash: createHash('sha256').update(cleanedText).digest('hex'),
    commentsIncluded: ticket.included,
    commentsExcluded: ticket.excluded,
    warnings: ticket.warnings,
  };
  const { status, introducedPaths, introducedSymbols } = result.antiSteeringCheck;
  if (status === 'rejected')
    throw intakeError(
      'EVAL_INTAKE_STEERING',
      `The sanitized text names code the ticket did not: ${[...introducedPaths, ...introducedSymbols].join(', ')}`,
      'Remove those names from the sanitized file, or use --mode verbatim-scrubbed.',
      result,
    );
  return result;
}

export function registerEvalIntakeCommand(evals: Command): void {
  evals
    .command('intake')
    .description(
      'Read a Jira ticket as it stood before its PR and print link-free task text as JSON. Starts no run and calls no model',
    )
    .option('--jira <key>', 'Ticket to read with keys-jira')
    .option(
      '--jira-json <file>',
      'Saved Jira issue (REST v3 with expand=changelog) to read instead',
    )
    .option('--before <iso>', 'Use only ticket text from before this time')
    .option('--pr <owner/repo#N>', "Use the PR's first commit as the cutoff, if it is earlier")
    .option(
      '--mode <mode>',
      'verbatim-scrubbed, or minimal-sanitized to check a rewrite',
      'verbatim-scrubbed',
    )
    .option('--sanitized-file <file>', 'Rewritten ticket text for minimal-sanitized')
    .action(async (options: EvalIntakeOptions, cmd: Command) => {
      // No gateway is contacted, so none has to be configured.
      const emit = createEmitter(new OutputContext(cmd.optsWithGlobals().json ?? false), cmd);
      try {
        emit.ok(await evalIntake(options));
      } catch (error) {
        emit.fail(error);
      }
    });
}
