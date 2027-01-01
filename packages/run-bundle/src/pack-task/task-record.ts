// Builds the `Run` of a skill-only task field by field. Unknown input fields are never copied.
import {
  type AcceptanceCriterionStatus,
  type AcceptanceStatusLedger,
  FLOW_TYPES,
  type FlowType,
  isRecord,
  isTerminalWorkerSignalStatus,
  type Run,
  type RunMetrics,
  validateAcceptanceStatusLedger,
  type WorkerSignalChecklistEvent,
  type WorkerSignalChecklistTiming,
  type WorkerTerminalDisposition,
  type WorkerTerminalEvidence,
} from '@farmslot/protocol';

import { parseJson, refusePack } from './types.js';

type Json = Record<string, unknown>;

export interface TaskHandoff {
  attemptId: string;
  project: string | undefined;
  repo: string | undefined;
  flow: FlowType;
  startedAt: string;
  title: string;
  ticket: string | undefined;
  acceptanceCriteria: string[];
}

export interface TaskSignal {
  status: 'done' | 'failed';
  blocked: boolean;
  timestamp: string;
  raw: Json;
}

export const CONFIDENCES = ['low', 'medium', 'high'] as const;
export const OUTCOMES = ['success', 'failure', 'partial'] as const;
export const DISPOSITIONS: readonly WorkerTerminalDisposition[] = [
  'fixed',
  'already_fixed',
  'not_reproducible',
  'blocked',
  'failed',
];

const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value : undefined);
const oneOf = <T extends string>(allowed: readonly T[], value: unknown) =>
  allowed.find((entry) => entry === value);
const strings = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.every((entry) => typeof entry === 'string') ? value : undefined;
const isoDate = (value: unknown) =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) && !Number.isNaN(Date.parse(value))
    ? new Date(value).toISOString()
    : undefined;

function jsonObject(raw: string, file: string): Json {
  const value = parseJson(raw);
  if (!isRecord(value)) refusePack(`${file} is not a JSON object.`);
  return value;
}

export function readHandoff(raw: string): TaskHandoff {
  const file = 'inputs/handoff.json';
  const handoff = jsonObject(raw, file);
  if (handoff.surface === 'farmslot')
    refusePack('a gateway dispatched this task. Use `farmslot runs export <runId>`.');
  const malformed = (field: string) => refusePack(`${file} has no valid ${field}.`);
  const task = isRecord(handoff.task) ? handoff.task : malformed('task');
  const optional = (value: unknown, field: string) =>
    value === undefined || value === '' ? undefined : (text(value) ?? malformed(field));
  return {
    attemptId: text(handoff.attemptId) ?? malformed('attemptId'),
    project: optional(handoff.project, 'project'),
    repo: optional(handoff.repo, 'repo'),
    flow: oneOf(FLOW_TYPES, handoff.flow) ?? malformed('flow'),
    startedAt: isoDate(handoff.startedAt) ?? malformed('startedAt'),
    title: text(task.title) ?? malformed('task.title'),
    ticket: optional(task.ticket, 'task.ticket'),
    acceptanceCriteria:
      task.acceptanceCriteria === undefined
        ? []
        : (strings(task.acceptanceCriteria) ?? malformed('task.acceptanceCriteria')),
  };
}

export function readSignal(raw: string): TaskSignal {
  const signal = jsonObject(raw, 'SIGNAL.json');
  if (signal.status === 'running')
    refusePack(
      'the task is still running. End it with `./mark complete` or `./mark blocked --reason "<text>"`.',
    );
  if (typeof signal.status !== 'string' || !isTerminalWorkerSignalStatus(signal.status))
    refusePack('SIGNAL.json has no terminal status.');
  const timestamp = isoDate(signal.timestamp);
  if (!timestamp) refusePack('SIGNAL.json has no valid timestamp.');
  return {
    status: signal.status === 'complete' || signal.status === 'done' ? 'done' : 'failed',
    blocked: signal.status === 'blocked',
    timestamp,
    raw: signal,
  };
}

/** The text under `## Description`, up to the next heading of its level outside a code fence. */
export function taskDescription(taskMarkdown: string): string {
  const lines: string[] = [];
  let inside = false;
  let fence: string | undefined;
  for (const line of taskMarkdown.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker && !fence) fence = marker;
    else if (marker && fence && marker[0] === fence[0] && marker.length >= fence.length)
      fence = undefined;
    else if (!fence && /^##? /.test(line)) {
      if (inside) break;
      inside = /^## Description\s*$/.test(line);
      continue;
    }
    if (inside) lines.push(line);
  }
  return lines.join('\n').trim();
}

/** An optional input field: an absent one stays out of the run, and a malformed one is refused. */
function supplied<T>(
  value: unknown,
  parse: (value: unknown) => T | undefined,
  field: string,
): T | undefined {
  if (value === undefined) return undefined;
  return parse(value) ?? refusePack(`${field} is not valid.`);
}
const anyText = (value: unknown) => (typeof value === 'string' ? value : undefined);
const positiveInteger = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
const defined = <T extends object>(fields: T): T =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as T;

function checklistEvent(event: unknown, index: number): WorkerSignalChecklistEvent {
  const field = (name: string) => `SIGNAL.json checklistTiming.events[${index}].${name}`;
  if (!isRecord(event)) return refusePack(`${field('')} is not an object.`);
  const required = <T>(value: unknown, parse: (value: unknown) => T | undefined, name: string) =>
    supplied(value, parse, field(name)) ?? refusePack(`${field(name)} is missing.`);
  const skipped = supplied(
    event.skipped,
    (value) => (typeof value === 'boolean' ? value : undefined),
    field('skipped'),
  );
  return {
    stepNumber: required(event.stepNumber, positiveInteger, 'stepNumber'),
    label: required(event.label, anyText, 'label'),
    checkedAt: required(event.checkedAt, isoDate, 'checkedAt'),
    ...(skipped ? { skipped } : {}),
    ...defined({
      reason: supplied(event.reason, anyText, field('reason')),
      note: supplied(event.note, anyText, field('note')),
      remarkedAt: supplied(event.remarkedAt, isoDate, field('remarkedAt')),
      caller: supplied(event.caller, positiveInteger, field('caller')),
    }),
  };
}

function checklistTiming(value: unknown): WorkerSignalChecklistTiming | undefined {
  if (!isRecord(value) || value.schemaVersion !== 1 || !Array.isArray(value.events))
    return undefined;
  const late = (row: unknown) => {
    if (!isRecord(row)) return undefined;
    const stepNumber = positiveInteger(row.stepNumber);
    const checkedAt = isoDate(row.checkedAt);
    const after = positiveInteger(row.after);
    return stepNumber && checkedAt && after ? [{ stepNumber, checkedAt, after }] : undefined;
  };
  const source = supplied(value.source, anyText, 'SIGNAL.json checklistTiming.source');
  const outOfOrder = supplied(
    value.outOfOrder,
    (rows) => {
      const parsed = Array.isArray(rows) ? rows.map(late) : [undefined];
      return parsed.includes(undefined) ? undefined : parsed.flatMap((row) => row ?? []);
    },
    'SIGNAL.json checklistTiming.outOfOrder',
  );
  return {
    schemaVersion: 1,
    events: value.events.map(checklistEvent),
    ...defined({ source, outOfOrder }),
  };
}

function terminalEvidence(value: unknown): WorkerTerminalEvidence | undefined {
  if (!isRecord(value)) return undefined;
  const field = (name: string) => `SIGNAL.json evidence.${name}`;
  return defined({
    reportPath: supplied(value.reportPath, anyText, field('reportPath')),
    artifacts: supplied(value.artifacts, strings, field('artifacts')),
    confidence: supplied(
      value.confidence,
      (entry) => oneOf(CONFIDENCES, entry),
      field('confidence'),
    ),
  });
}

function signalMetrics({ raw, blocked }: TaskSignal): Partial<RunMetrics> {
  const disposition = supplied(
    raw.disposition,
    (value) => oneOf(DISPOSITIONS, value),
    'SIGNAL.json disposition',
  );
  return defined({
    outcome: supplied(raw.outcome, (value) => oneOf(OUTCOMES, value), 'SIGNAL.json outcome'),
    disposition: blocked ? ('blocked' as const) : disposition,
    terminalEvidence: supplied(raw.evidence, terminalEvidence, 'SIGNAL.json evidence'),
    checklistTiming: supplied(raw.checklistTiming, checklistTiming, 'SIGNAL.json checklistTiming'),
  });
}

/** `live-cost.json` uses the field names of `LiveSessionUsage`. */
export function readLiveCost(raw: string): Partial<RunMetrics> {
  const file = 'artifacts/live-cost.json';
  const cost = jsonObject(raw, file);
  const amount = (field: string): number | undefined => {
    const value = cost[field];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
      refusePack(`${file} has an invalid ${field}.`);
    return value;
  };
  const amounts = {
    costEstimate: amount('costUsd'),
    sessionTurns: amount('turns'),
    sessionInputTokens: amount('inputTokens'),
    sessionOutputTokens: amount('outputTokens'),
    sessionCacheRead: amount('cacheReadTokens'),
    sessionCacheCreation: amount('cacheWriteTokens'),
    sessionTotalTokens: amount('totalTokens'),
  };
  return {
    runner: supplied(cost.runner ?? undefined, text, `${file} runner`) ?? null,
    model: supplied(cost.model ?? undefined, text, `${file} model`) ?? null,
    ...defined(amounts),
  };
}

/** Only the fields `validateAcceptanceStatusLedger` checks for this schema, plus plain text. */
function ledgerCriterion(
  row: AcceptanceCriterionStatus,
  schemaVersion: AcceptanceStatusLedger['schemaVersion'],
): AcceptanceCriterionStatus {
  const { id, verdict, evidence, recipeNodes, proofMode, evidenceClass, note } = row;
  const common = {
    id,
    text: row.text,
    verdict,
    evidence,
    recipeNodes,
    ...defined({ proofMode, evidenceClass, note }),
    ...defined({ updatedAt: text(row.updatedAt), parentId: text(row.parentId) }),
  };
  if (schemaVersion === 1) return common;
  const { kind, assertionIndices, retainedFrom, recipeRunId } = row;
  const moments = row.moments?.map(({ recipeRunId: run, videoDigest, traceIndex }) => ({
    recipeRunId: run,
    videoDigest,
    traceIndex,
  }));
  return { ...common, ...defined({ kind, assertionIndices, moments, retainedFrom, recipeRunId }) };
}

/** Schema 2 requires the capture state, which `AcceptanceStatusLedger` does not declare. */
function ledgerRecording(recording: unknown) {
  if (!isRecord(recording) || !Array.isArray(recording.segments)) return {};
  const segments = recording.segments.filter(isRecord).map((segment) => ({
    videoPath: text(segment.videoPath),
    videoDigest: text(segment.videoDigest),
    ...defined({ timelinePath: text(segment.timelinePath) }),
  }));
  return { recording: { status: text(recording.status), segments } };
}

/** The ledger as the skill reported it. The gateway does not claim to have verified it. */
export function readAcceptance(raw: string): AcceptanceStatusLedger {
  const file = 'artifacts/acceptance-status.json';
  const ledger = jsonObject(raw, file);
  const valid = (value: unknown): value is AcceptanceStatusLedger =>
    validateAcceptanceStatusLedger(value).length === 0;
  const { recording } = ledger;
  if (!valid(ledger)) refusePack(`${file} is not a valid acceptance ledger.`);
  const { schemaVersion } = ledger;
  return {
    schemaVersion,
    ...(schemaVersion === 2
      ? { recipeRunId: ledger.recipeRunId, ...ledgerRecording(recording) }
      : {}),
    criteria: ledger.criteria.map((row) => ledgerCriterion(row, schemaVersion)),
  };
}

export interface TaskRecordInput {
  handoff: TaskHandoff;
  signal: TaskSignal;
  taskMarkdown: string;
  liveCost: string | undefined;
  acceptance: string | undefined;
  branch: string | null;
}

/** The fields that hold the task's own words. They are scrubbed before they join the run. */
export type TaskRecordText = Pick<Run, 'ticketOrPr' | 'branch' | 'metrics'> &
  Partial<Pick<Run, 'summary' | 'ticketData' | 'error' | 'completionAcceptance'>>;

export function taskRecordText(input: TaskRecordInput): TaskRecordText {
  const { handoff, signal } = input;
  const given = supplied(signal.raw.reason, anyText, 'SIGNAL.json reason');
  const reason = signal.status === 'failed' ? given : undefined;
  return {
    ticketOrPr: handoff.ticket ?? handoff.title,
    summary: handoff.title,
    branch: input.branch,
    ticketData: {
      source: 'manual',
      title: handoff.title,
      description: taskDescription(input.taskMarkdown),
      acceptanceCriteria: handoff.acceptanceCriteria,
      affectedArea: '',
      stepsToReproduce: [],
      screenshots: [],
      labels: [],
    },
    ...(reason ? { error: reason } : {}),
    metrics: {
      nudgeCount: 0,
      runner: null,
      model: null,
      ...signalMetrics(signal),
      ...(input.liveCost === undefined ? {} : readLiveCost(input.liveCost)),
    },
    ...(input.acceptance === undefined
      ? {}
      : { completionAcceptance: readAcceptance(input.acceptance) }),
  };
}

export const taskPrNumber = (signal: TaskSignal): number | undefined =>
  supplied(signal.raw.prNumber, positiveInteger, 'SIGNAL.json prNumber');
