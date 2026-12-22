import { fstatSync, readFileSync } from 'node:fs';

import {
  isJsonObject,
  isWorkState,
  type JsonObject,
  type JsonValue,
  ObservableWorkError,
  parseStrictJsonObject,
  WORK_STATES,
} from '@farmslot/agent-runtime/observable-work';

// Turns `farmslot work` flags and JSON stdin into one change document for the runtime.

export interface WorkFieldOptions {
  stdin?: boolean;
  title?: string;
  state?: string;
  note?: string;
  total?: string;
  done?: string;
  current?: string;
  ask?: string;
  choice?: string[];
  cost?: string;
  costBasis?: string;
  change?: string;
  review?: string;
  revision?: string;
  checks?: string;
  proof?: string;
  proofFormat?: string;
  clear?: string[];
}

/**
 * Flags to add to, or replace in, the command that failed. Values are printed as they are, and an
 * empty one drops the flag.
 */
export type FlagFix = Readonly<Record<string, string>>;

/** A mistake in the command line, with the flags that fix it when they are known. */
export class WorkUsageError extends ObservableWorkError {
  constructor(
    message: string,
    readonly fix?: FlagFix,
  ) {
    super('invalid', message);
  }
}
export const usage = (message: string, fix?: FlagFix) => new WorkUsageError(message, fix);

export function wholeNumber(value: string, flag: string): number {
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number))
    throw usage(`${flag} must be a whole number, got ${JSON.stringify(value)}`, {
      [flag]: '<n>',
    });
  return number;
}

function choices(entries: readonly string[], lacksAsk: FlagFix): JsonObject {
  const fix = { ...lacksAsk, '--choice': '<key=label> --choice <key=label>' };
  const result: JsonObject = {};
  if (entries.length < 2) throw usage('--ask needs 2 to 12 --choice <key=label>', fix);
  for (const entry of entries) {
    const split = entry.indexOf('=');
    const key = entry.slice(0, split);
    if (split < 1) throw usage(`--choice must be key=label, got ${JSON.stringify(entry)}`, fix);
    if (Object.hasOwn(result, key)) throw usage(`--choice ${key} is given twice`, fix);
    result[key] = entry.slice(split + 1);
  }
  return result;
}

function askFromFlags(options: WorkFieldOptions): JsonObject {
  const lacksAsk: FlagFix = options.ask === undefined ? { '--ask': '"<question>"' } : {};
  const answers = choices(options.choice ?? [], lacksAsk);
  if (options.ask === undefined) throw usage('--choice needs --ask <question>', lacksAsk);
  return { text: options.ask, choices: answers };
}

function planChange(options: WorkFieldOptions, plan: JsonValue | undefined): JsonObject {
  const next: JsonObject = isJsonObject(plan) ? { ...plan } : {};
  if (options.total !== undefined) next.total = wholeNumber(options.total, '--total');
  if (options.done !== undefined) next.done = wholeNumber(options.done, '--done');
  next.done ??= 0;
  if (options.current === '') delete next.current;
  else if (options.current !== undefined) next.current = options.current;
  if (next.total === undefined) throw usage('a new plan needs --total <n>', { '--total': '<n>' });
  if (Number(next.done) > Number(next.total))
    throw usage(`--done ${String(next.done)} is more than the plan's total ${String(next.total)}`, {
      // Either may be the mistake, but progress already stored is not.
      '--total': '<n>',
      ...(options.done === undefined ? {} : { '--done': '<n>' }),
    });
  return next;
}

/** The fields the flags name. `current` supplies the parts of a plan the flags leave out. */
export function fieldsFromFlags(options: WorkFieldOptions, current: JsonObject = {}): JsonObject {
  const fields: JsonObject = {};
  for (const key of options.clear ?? []) fields[key] = null;
  if (options.state !== undefined && !isWorkState(options.state))
    throw usage(`--state must be one of ${WORK_STATES.join(', ')}`, { '--state': '<state>' });
  for (const key of ['title', 'state', 'note'] as const)
    if (options[key] !== undefined) fields[key] = options[key];
  if ([options.total, options.done, options.current].some((value) => value !== undefined))
    fields.plan = planChange(options, current.plan);
  if (options.ask !== undefined || options.choice?.length) {
    fields.ask = askFromFlags(options);
    fields.state ??= 'blocked';
  }
  if (options.cost !== undefined) {
    if (!/^\d+(\.\d+)?$/.test(options.cost))
      throw usage('--cost must be US dollars, like 1.25', { '--cost': '<usd>' });
    fields.cost = { usd: Number(options.cost), basis: options.costBasis ?? 'estimate' };
  }
  if (options.change !== undefined) {
    const counts = options.change.split(',').map((count) => (/^\d+$/.test(count) ? +count : NaN));
    if (counts.length !== 3 || !counts.every(Number.isSafeInteger))
      throw usage('--change must be added,removed,files, like 120,14,6', {
        '--change': '<added,removed,files>',
      });
    const [added, removed, files] = counts;
    fields.change = { added: added!, removed: removed!, files: files! };
  }
  if (options.review !== undefined)
    fields.review = {
      ref: options.review,
      checks: options.checks ?? 'unknown',
      ...(options.revision === undefined ? {} : { revision: options.revision }),
    };
  else if (options.revision !== undefined || options.checks !== undefined)
    throw usage('--revision and --checks need --review <ref>', { '--review': '<ref>' });
  if (options.proof !== undefined) {
    if (options.proofFormat === undefined)
      throw usage('--proof needs --proof-format <name>', { '--proof-format': '<name>' });
    fields.proof = { format: options.proofFormat, digest: options.proof };
  }
  return fields;
}

const hasFlags = ({ stdin: _stdin, ...fields }: WorkFieldOptions) =>
  Object.values(fields).some((value) => value !== undefined);

/**
 * JSON from stdin when `--stdin` is given or no field flag is. A terminal is never waited on, so
 * a bare `farmslot work init` teaches its usage instead of hanging; `missing` is what it lacks.
 */
export function readStdinFields(options: WorkFieldOptions, missing: FlagFix = {}): JsonObject {
  if (!options.stdin && hasFlags(options)) return {};
  if (fstatSync(0).isCharacterDevice()) {
    throw options.stdin
      ? usage('--stdin needs a JSON object on standard input', { '--stdin': '< fields.json' })
      : usage('nothing to write was given', missing);
  }
  return parseStrictJsonObject(readFileSync(0));
}
