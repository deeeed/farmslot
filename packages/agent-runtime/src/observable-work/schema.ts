import { isDeepStrictEqual } from 'node:util';

import { invalid } from './errors.js';
import {
  isJsonObject,
  type JsonObject,
  MAX_SNAPSHOT_BYTES,
  parseStrictJsonObject,
} from './json.js';

// Observable Work Spec v1 §2: the snapshot, checked field by field. Nothing here knows a vendor.

export const WORK_STATES = ['queued', 'running', 'blocked', 'done', 'failed', 'cancelled'] as const;
export type WorkState = (typeof WORK_STATES)[number];
const TERMINAL_STATES: readonly WorkState[] = ['done', 'failed', 'cancelled'];
export const isTerminalWorkState = (state: WorkState): boolean => TERMINAL_STATES.includes(state);
export const isWorkState = (value: unknown): value is WorkState =>
  WORK_STATES.some((state) => state === value);

export const WORK_STEP_STATUSES = ['pending', 'in_progress', 'done', 'skipped', 'failed'] as const;
export type WorkStepStatus = (typeof WORK_STEP_STATUSES)[number];
export const isWorkStepStatus = (value: unknown): value is WorkStepStatus =>
  WORK_STEP_STATUSES.some((status) => status === value);
export const MAX_WORK_STEPS = 20;

export interface WorkStep {
  id: string;
  title: string;
  status: WorkStepStatus;
}
export interface WorkPlan {
  total: number;
  done: number;
  current?: string;
}
export interface WorkAsk {
  text: string;
  choices: Record<string, string>;
  reply?: string;
}
export interface WorkProof {
  format: string;
  digest: string;
}
export interface WorkSnapshot {
  v: 1;
  id: string;
  producer: string;
  title: string;
  state: WorkState;
  seq: number;
  at: number;
  note?: string;
  parent?: string;
  plan?: WorkPlan;
  /** The plan's named steps. When present, `plan` is exactly what `planOfSteps` derives. */
  steps?: WorkStep[];
  progressAt?: number;
  change?: { added: number; removed: number; files: number };
  review?: {
    ref: string;
    revision?: string;
    checks: 'pending' | 'passing' | 'failing' | 'unknown';
  };
  cost?: { usd: number; basis: 'metered' | 'estimate' };
  ask?: WorkAsk;
  last?: { q: number; accepted?: string };
  proof?: WorkProof;
  ext?: Record<string, JsonObject>;
}

export const WORK_ID = /^[0-9a-f]{32}$/;
const KEY = /^[a-z][a-z0-9_-]{0,31}$/;
const NAME = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/;

/** Returns what the value must be, or null when it is right. */
type Rule = (value: unknown) => string | null;

const text =
  (max: number): Rule =>
  (value) => {
    if (typeof value !== 'string') return `text of 1 to ${max} characters`;
    const length = [...value].length;
    return length >= 1 && length <= max ? null : `text of 1 to ${max} characters`;
  };
const matching =
  (pattern: RegExp, what: string): Rule =>
  (value) =>
    typeof value === 'string' && pattern.test(value) ? null : what;
const integer =
  (min: number, max: number): Rule =>
  (value) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
      ? null
      : `a whole number from ${min} to ${max}`;
const oneOf =
  (...values: readonly unknown[]): Rule =>
  (value) =>
    values.includes(value) ? null : `one of ${values.join(', ')}`;
const name: Rule = (value) =>
  typeof value === 'string' && value.length <= 96 && NAME.test(value)
    ? null
    : 'a lowercase slug or dotted name of at most 96 characters, like org.example.agent';

function record(required: Record<string, Rule>, optional: Record<string, Rule> = {}): Rule {
  return (value) => {
    if (!isJsonObject(value)) return 'an object';
    const issues = Object.keys(value)
      .filter((key) => !Object.hasOwn(required, key) && !Object.hasOwn(optional, key))
      .map((key) => `without the unknown field ${JSON.stringify(key)}`);
    for (const [key, rule] of [...Object.entries(required), ...Object.entries(optional)]) {
      if (!Object.hasOwn(value, key)) {
        if (Object.hasOwn(required, key)) issues.push(`with ${key}`);
        continue;
      }
      const issue = rule(value[key]);
      if (issue) issues.push(`with ${key} as ${issue}`);
    }
    return issues.length ? `an object ${issues.join(' and ')}` : null;
  };
}

const choices: Rule = (value) => {
  if (!isJsonObject(value)) return 'an object of 2 to 12 choices';
  const entries = Object.entries(value);
  if (entries.length < 2 || entries.length > 12) return 'an object of 2 to 12 choices';
  if (entries.some(([key, label]) => !KEY.test(key) || text(120)(label)))
    return 'choice keys like keep-all with labels of 1 to 120 characters';
  return new Set(Object.values(value)).size === entries.length
    ? null
    : 'choices with distinct labels';
};
const extensions: Rule = (value) => {
  if (!isJsonObject(value)) return 'an object';
  const entries = Object.entries(value);
  if (entries.length > 8) return 'an object of at most 8 extensions';
  return entries.every(([key, entry]) => !name(key) && key.includes('.') && isJsonObject(entry))
    ? null
    : 'dotted names like org.example.agent, each holding an object';
};

const step = record({
  id: matching(KEY, 'a key like s1'),
  title: text(120),
  status: oneOf(...WORK_STEP_STATUSES),
});
const steps: Rule = (value) => {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_WORK_STEPS)
    return `a list of 1 to ${MAX_WORK_STEPS} steps`;
  const ids = new Set<unknown>();
  for (const [index, entry] of value.entries()) {
    const issue = step(entry);
    if (issue) return `a list whose step ${index + 1} is ${issue}`;
    if (ids.has(entry.id))
      return `a list of distinct ids (${JSON.stringify(entry.id)} is given twice)`;
    ids.add(entry.id);
  }
  return null;
};

export function assertWorkSteps(value: unknown): asserts value is WorkStep[] {
  const issue = steps(value);
  if (issue) throw invalid(`steps must be ${issue}`);
}

/** The progress named steps amount to. A skipped step needs no more work, a failed one does. */
export function planOfSteps(steps: readonly WorkStep[]): WorkPlan {
  const current = steps.find(({ status }) => status === 'in_progress')?.title;
  return {
    total: steps.length,
    done: steps.filter(({ status }) => status === 'done' || status === 'skipped').length,
    ...(current === undefined ? {} : { current }),
  };
}

const workId = matching(WORK_ID, '32 lowercase hex characters');
const sequence = integer(1, Number.MAX_SAFE_INTEGER);
const milliseconds = integer(0, Number.MAX_SAFE_INTEGER);
const count = integer(0, 100_000_000);
const choiceKey = matching(KEY, 'a choice key');

const REQUIRED: Record<string, Rule> = {
  v: oneOf(1),
  id: workId,
  producer: name,
  title: text(120),
  state: oneOf(...WORK_STATES),
  seq: sequence,
  at: milliseconds,
};
const OPTIONAL: Record<string, Rule> = {
  note: text(512),
  parent: workId,
  plan: record({ total: integer(1, 10_000), done: integer(0, 10_000) }, { current: text(120) }),
  steps,
  progressAt: milliseconds,
  change: record({ added: count, removed: count, files: count }),
  review: record(
    { ref: text(256), checks: oneOf('pending', 'passing', 'failing', 'unknown') },
    { revision: matching(/^[0-9a-f]{7,64}$/, '7 to 64 lowercase hex characters') },
  ),
  cost: record({
    usd: (value) =>
      typeof value === 'number' && value >= 0 && value <= 1_000_000
        ? null
        : 'a number from 0 to 1000000',
    basis: oneOf('metered', 'estimate'),
  }),
  ask: record({ text: text(512), choices }, { reply: choiceKey }),
  last: record({ q: sequence }, { accepted: choiceKey }),
  proof: record({ format: name, digest: matching(/^sha256:[0-9a-f]{64}$/, 'sha256:<64 hex>') }),
  ext: extensions,
};
const FIELD_ORDER = [...Object.keys(REQUIRED), ...Object.keys(OPTIONAL)];

function relationIssues(value: WorkSnapshot): string[] {
  const issues: string[] = [];
  if (value.parent === value.id) issues.push('parent must be another unit');
  if (value.ask && value.state !== 'blocked') issues.push('ask requires state blocked');
  if (value.ask?.reply !== undefined && !Object.hasOwn(value.ask.choices, value.ask.reply))
    issues.push('ask.reply must be one of its choices');
  if (value.steps && !isDeepStrictEqual(value.plan, planOfSteps(value.steps)))
    issues.push('plan must be what steps add up to');
  return issues;
}

export function workSnapshotIssues(value: unknown): string[] {
  if (!isJsonObject(value)) return ['the snapshot must be an object'];
  const issues: string[] = [];
  for (const key of Object.keys(value))
    if (!FIELD_ORDER.includes(key)) issues.push(`${JSON.stringify(key)} is not a snapshot field`);
  for (const [key, rule] of [...Object.entries(REQUIRED), ...Object.entries(OPTIONAL)]) {
    if (!Object.hasOwn(value, key)) {
      if (Object.hasOwn(REQUIRED, key)) issues.push(`${key} is required`);
      continue;
    }
    const issue = rule(value[key]);
    if (issue) issues.push(`${key} must be ${issue}`);
  }
  return issues;
}

export function assertWorkSnapshot(value: unknown): asserts value is WorkSnapshot {
  const issues = workSnapshotIssues(value);
  if (!issues.length) issues.push(...relationIssues(value as WorkSnapshot));
  if (issues.length) throw invalid(`Invalid work snapshot: ${issues.join('; ')}`, { issues });
}

export function parseWorkSnapshot(bytes: Uint8Array): WorkSnapshot {
  const value: unknown = parseStrictJsonObject(bytes);
  assertWorkSnapshot(value);
  return value;
}

/** The exact bytes to publish. They are read back, so nothing invalid can leave a writer. */
export function serializeWorkSnapshot(snapshot: WorkSnapshot): Buffer {
  const ordered = Object.fromEntries(
    Object.entries(snapshot)
      .filter(([, value]) => value !== undefined)
      .sort(([a], [b]) => FIELD_ORDER.indexOf(a) - FIELD_ORDER.indexOf(b)),
  );
  const bytes = Buffer.from(`${JSON.stringify(ordered)}\n`, 'utf8');
  if (bytes.byteLength > MAX_SNAPSHOT_BYTES)
    throw invalid(`The snapshot is ${bytes.byteLength} bytes; the limit is ${MAX_SNAPSHOT_BYTES}`);
  parseWorkSnapshot(bytes);
  return bytes;
}
