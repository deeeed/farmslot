import { isDeepStrictEqual } from 'node:util';

import { fitAsks, withAsk } from './asks.js';
import { invalid, refused } from './errors.js';
import { isJsonObject, type JsonObject, parseStrictJsonObject } from './json.js';
import {
  assertWorkSnapshot,
  assertWorkSteps,
  isTerminalWorkState,
  planOfSteps,
  type WorkSnapshot,
  type WorkState,
} from './schema.js';
import { stampSteps } from './steps.js';

// Observable Work Spec v1 §2.4, §2.5 and §9: what an owner may create or change.

const MUTABLE_FIELDS = [
  'title',
  'state',
  'note',
  'plan',
  'steps',
  'progressAt',
  'change',
  'review',
  'cost',
  'ask',
  'proof',
  'ext',
];
const CREATE_FIELDS = ['v', 'producer', 'parent', ...MUTABLE_FIELDS];

const TRANSITIONS: Record<WorkState, readonly WorkState[]> = {
  queued: ['queued', 'running', 'blocked', 'done', 'failed', 'cancelled'],
  running: ['running', 'blocked', 'done', 'failed', 'cancelled'],
  blocked: ['blocked', 'running', 'done', 'failed', 'cancelled'],
  done: [],
  failed: [],
  cancelled: [],
};

/** The caller's fields read once into plain data, so what is checked is what is published. */
function detached(input: JsonObject): JsonObject {
  let text: string;
  try {
    text = JSON.stringify(input);
  } catch (error) {
    throw invalid(`The fields are not plain JSON: ${String(error)}`);
  }
  return parseStrictJsonObject(Buffer.from(text));
}

function assertFields(input: JsonObject, allowed: readonly string[], action: string): void {
  const unknown = Object.keys(input).filter((key) => !allowed.includes(key));
  if (unknown.length)
    throw invalid(`${action} cannot set ${unknown.join(', ')}; it accepts ${allowed.join(', ')}`);
  if (isJsonObject(input.ask) && Object.hasOwn(input.ask, 'reply'))
    throw invalid(`${action} cannot set ask.reply; only a responder's reply can`);
}

/** Named steps carry their own progress, so a writer names the steps or the plan, never both. */
function withDerivedPlan(input: JsonObject, at: number, current?: WorkSnapshot): JsonObject {
  const { steps } = input;
  const named = steps === undefined ? current?.steps !== undefined : steps !== null;
  if (!named) return input;
  if (Object.hasOwn(input, 'plan'))
    throw (current?.steps ? refused : invalid)(
      'plan follows from the named steps; set the steps alone, not plan too',
      current && { currentSeq: current.seq },
    );
  if (steps === undefined) return input;
  assertWorkSteps(steps);
  // A unit that names its steps only now has no earlier statuses to compare with.
  const stamped = stampSteps(steps, current?.steps, at).map((step): JsonObject => ({ ...step }));
  return { ...input, steps: stamped, plan: { ...planOfSteps(steps) } };
}

function nextSeq(current: WorkSnapshot): number {
  if (current.seq >= Number.MAX_SAFE_INTEGER) throw refused('seq is exhausted; start a new unit');
  return current.seq + 1;
}

/** Number and date a candidate as the successor of `current`, once the transition is legal. */
export function successor(
  current: WorkSnapshot,
  candidate: Omit<WorkSnapshot, 'seq' | 'at'>,
  at: number,
): WorkSnapshot {
  if (!TRANSITIONS[current.state].includes(candidate.state))
    throw refused(`state cannot go from ${current.state} to ${candidate.state}`, {
      currentSeq: current.seq,
    });
  const next = fitAsks({ ...candidate, seq: nextSeq(current), at });
  assertWorkSnapshot(next);
  return next;
}

/** A clock or `progressAt` moving on its own is a heartbeat, not a change. */
function substantiveChange(current: WorkSnapshot, next: WorkSnapshot): boolean {
  const content = ({ seq: _seq, at: _at, progressAt: _progressAt, ...rest }: WorkSnapshot) => rest;
  return !isDeepStrictEqual(content(current), content(next));
}

export function assertEditable(current: WorkSnapshot): void {
  const details = { currentSeq: current.seq };
  if (isTerminalWorkState(current.state))
    throw refused(`the unit is ${current.state} and final; reopening means a new unit`, details);
  if (current.ask)
    throw refused(
      'a question is open; close it with resolve (accept, reject or withdraw) first',
      details,
    );
}

export function createSnapshot(fields: JsonObject, id: string, at: number): WorkSnapshot {
  const given = detached(fields);
  assertFields(given, CREATE_FIELDS, 'init');
  const input = withDerivedPlan(given, at);
  const snapshot: unknown = {
    v: 1,
    ...input,
    id,
    seq: 1,
    at,
    ...(input.plan !== undefined && input.progressAt === undefined ? { progressAt: at } : {}),
  };
  assertWorkSnapshot(snapshot);
  return snapshot.ask
    ? fitAsks({ ...snapshot, asks: withAsk(undefined, 1, snapshot.ask, 'open', at) })
    : snapshot;
}

const progressOf = (plan: unknown) =>
  isJsonObject(plan) ? [plan.done, plan.current] : [undefined, undefined];

/**
 * Replace the named fields and keep the rest. `null` removes an optional field. `ext` merges by
 * extension name, so an entry this writer does not know survives unless it is named.
 */
export function applyEdit(current: WorkSnapshot, fields: JsonObject, at: number): WorkSnapshot {
  assertEditable(current);
  const given = detached(fields);
  assertFields(given, MUTABLE_FIELDS, 'put');
  const changes = withDerivedPlan(given, at, current);
  if (changes.ext === null) throw invalid('put removes extensions by name, not all at once');
  const merged: JsonObject = { ...changes };
  if (isJsonObject(changes.ext)) {
    const kept = Object.entries({ ...current.ext, ...changes.ext }).filter(
      ([, value]) => value !== null,
    );
    merged.ext = kept.length ? Object.fromEntries(kept) : null;
  }
  const moved =
    Object.hasOwn(changes, 'plan') &&
    !isDeepStrictEqual(progressOf(current.plan), progressOf(changes.plan));
  if (changes.plan === null) merged.progressAt = null;
  else if (moved) merged.progressAt = changes.progressAt ?? at;
  else if (Object.hasOwn(changes, 'progressAt'))
    throw refused('progressAt moves only when plan.done or plan.current changes', {
      currentSeq: current.seq,
    });
  const candidate: unknown = Object.fromEntries(
    Object.entries({ ...current, ...merged }).filter(([, value]) => value !== null),
  );
  // The schema check types the merged value; successor() then assigns the real seq and at.
  assertWorkSnapshot(candidate);
  // An editable unit has no open question, so an `ask` here opens one at the next revision.
  const asks = candidate.ask && withAsk(candidate.asks, current.seq + 1, candidate.ask, 'open', at);
  const next = successor(current, asks ? { ...candidate, asks } : candidate, at);
  if (!substantiveChange(current, next))
    throw refused('nothing changed; writes report real changes, never heartbeats', {
      currentSeq: current.seq,
    });
  return next;
}
