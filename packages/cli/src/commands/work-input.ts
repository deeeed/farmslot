import { fstatSync, readFileSync } from 'node:fs';

import {
  isJsonObject,
  type JsonObject,
  type JsonValue,
  ObservableWorkError,
  parseStrictJsonObject,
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

const usage = (message: string) => new ObservableWorkError('invalid', message);

export function wholeNumber(value: string, flag: string): number {
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number))
    throw usage(`${flag} must be a whole number, got ${JSON.stringify(value)}`);
  return number;
}

function choices(entries: readonly string[]): JsonObject {
  const result: JsonObject = {};
  for (const entry of entries) {
    const split = entry.indexOf('=');
    const key = entry.slice(0, split);
    if (split < 1) throw usage(`--choice must be key=label, got ${JSON.stringify(entry)}`);
    if (Object.hasOwn(result, key)) throw usage(`--choice ${key} is given twice`);
    result[key] = entry.slice(split + 1);
  }
  return result;
}

function planChange(options: WorkFieldOptions, plan: JsonValue | undefined): JsonObject {
  const next: JsonObject = isJsonObject(plan) ? { ...plan } : {};
  if (options.total !== undefined) next.total = wholeNumber(options.total, '--total');
  if (options.done !== undefined) next.done = wholeNumber(options.done, '--done');
  next.done ??= 0;
  if (options.current === '') delete next.current;
  else if (options.current !== undefined) next.current = options.current;
  if (next.total === undefined) throw usage('a new plan needs --total <n>');
  if (Number(next.done) > Number(next.total))
    throw usage(`--done ${String(next.done)} is more than the plan's total ${String(next.total)}`);
  return next;
}

/** The fields the flags name. `current` supplies the parts of a plan the flags leave out. */
export function fieldsFromFlags(options: WorkFieldOptions, current: JsonObject = {}): JsonObject {
  const fields: JsonObject = {};
  for (const key of options.clear ?? []) fields[key] = null;
  for (const key of ['title', 'state', 'note'] as const)
    if (options[key] !== undefined) fields[key] = options[key];
  if ([options.total, options.done, options.current].some((value) => value !== undefined))
    fields.plan = planChange(options, current.plan);
  if (options.ask !== undefined) {
    fields.ask = { text: options.ask, choices: choices(options.choice ?? []) };
    fields.state ??= 'blocked';
  } else if (options.choice?.length) throw usage('--choice needs --ask <question>');
  if (options.cost !== undefined) {
    if (!/^\d+(\.\d+)?$/.test(options.cost)) throw usage('--cost must be US dollars, like 1.25');
    fields.cost = { usd: Number(options.cost), basis: options.costBasis ?? 'estimate' };
  }
  if (options.change !== undefined) {
    const counts = options.change.split(',');
    if (counts.length !== 3) throw usage('--change must be added,removed,files, like 120,14,6');
    const [added, removed, files] = counts.map((count) => wholeNumber(count, '--change'));
    fields.change = { added: added!, removed: removed!, files: files! };
  }
  if (options.review !== undefined)
    fields.review = {
      ref: options.review,
      checks: options.checks ?? 'unknown',
      ...(options.revision === undefined ? {} : { revision: options.revision }),
    };
  else if (options.revision !== undefined || options.checks !== undefined)
    throw usage('--revision and --checks need --review <ref>');
  if (options.proof !== undefined) {
    if (options.proofFormat === undefined) throw usage('--proof needs --proof-format <name>');
    fields.proof = { format: options.proofFormat, digest: options.proof };
  }
  return fields;
}

const hasFlags = ({ stdin: _stdin, ...fields }: WorkFieldOptions) =>
  Object.values(fields).some((value) => value !== undefined);

/**
 * JSON from stdin when `--stdin` is given or no field flag is. A terminal is never waited on, so
 * a bare `farmslot work init` teaches its usage instead of hanging.
 */
export function readStdinFields(options: WorkFieldOptions): JsonObject {
  if (!options.stdin && hasFlags(options)) return {};
  if (fstatSync(0).isCharacterDevice()) {
    throw usage(
      options.stdin
        ? '--stdin needs a JSON object on standard input'
        : 'nothing to write was given',
    );
  }
  return parseStrictJsonObject(readFileSync(0));
}
