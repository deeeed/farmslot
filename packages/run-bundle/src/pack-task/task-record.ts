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
  type WorkerTerminalDisposition,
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

const OUTCOMES = ['success', 'failure', 'partial'] as const;
const DISPOSITIONS: readonly WorkerTerminalDisposition[] = [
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

function checklistTiming(value: unknown): RunMetrics['checklistTiming'] {
  if (!isRecord(value) || !Array.isArray(value.events)) return undefined;
  const events = value.events.flatMap((event): WorkerSignalChecklistEvent[] => {
    if (!isRecord(event) || typeof event.stepNumber !== 'number') return [];
    const checkedAt = isoDate(event.checkedAt);
    if (!checkedAt || typeof event.label !== 'string') return [];
    const { reason, note, remarkedAt } = event;
    return [
      {
        stepNumber: event.stepNumber,
        label: event.label,
        checkedAt,
        ...(event.skipped === true ? { skipped: true } : {}),
        ...(typeof reason === 'string' ? { reason } : {}),
        ...(typeof note === 'string' ? { note } : {}),
        ...(typeof remarkedAt === 'string' ? { remarkedAt } : {}),
      },
    ];
  });
  const source = text(value.source);
  return { schemaVersion: 1, ...(source ? { source } : {}), events };
}

function signalMetrics({ raw, blocked }: TaskSignal): Partial<RunMetrics> {
  const outcome = oneOf(OUTCOMES, raw.outcome);
  const disposition = blocked ? 'blocked' : oneOf(DISPOSITIONS, raw.disposition);
  const timing = checklistTiming(raw.checklistTiming);
  const evidence = isRecord(raw.evidence) ? raw.evidence : undefined;
  const reportPath = text(evidence?.reportPath);
  const artifacts = strings(evidence?.artifacts);
  const confidence = oneOf(['low', 'medium', 'high'] as const, evidence?.confidence);
  return {
    ...(outcome ? { outcome } : {}),
    ...(disposition ? { disposition } : {}),
    ...(evidence
      ? {
          terminalEvidence: {
            ...(reportPath ? { reportPath } : {}),
            ...(artifacts ? { artifacts } : {}),
            ...(confidence ? { confidence } : {}),
          },
        }
      : {}),
    ...(timing ? { checklistTiming: timing } : {}),
  };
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
    runner: text(cost.runner) ?? null,
    model: text(cost.model) ?? null,
    ...Object.fromEntries(Object.entries(amounts).filter(([, value]) => value !== undefined)),
  };
}

function ledgerCriterion(row: AcceptanceCriterionStatus): AcceptanceCriterionStatus {
  const { id, verdict, evidence, recipeNodes, kind, parentId, assertionIndices } = row;
  const { proofMode, evidenceClass, note, updatedAt, retainedFrom, recipeRunId } = row;
  const moments = row.moments?.map((moment) => ({
    recipeRunId: moment.recipeRunId,
    videoDigest: moment.videoDigest,
    traceIndex: moment.traceIndex,
  }));
  const known = { proofMode, evidenceClass, note, updatedAt, kind, parentId, assertionIndices };
  const optional = { ...known, moments, retainedFrom, recipeRunId };
  return {
    id,
    text: row.text,
    verdict,
    evidence,
    recipeNodes,
    ...Object.fromEntries(Object.entries(optional).filter(([, value]) => value !== undefined)),
  };
}

/** Schema 2 requires the capture state, which `AcceptanceStatusLedger` does not declare. */
function ledgerRecording(recording: unknown) {
  if (!isRecord(recording) || !Array.isArray(recording.segments)) return {};
  const segments = recording.segments.filter(isRecord).map((segment) => ({
    videoPath: segment.videoPath,
    videoDigest: segment.videoDigest,
    ...(typeof segment.timelinePath === 'string' ? { timelinePath: segment.timelinePath } : {}),
  }));
  return { recording: { status: recording.status, segments } };
}

/** The ledger as the skill reported it. The gateway does not claim to have verified it. */
export function readAcceptance(raw: string): AcceptanceStatusLedger {
  const file = 'artifacts/acceptance-status.json';
  const ledger = jsonObject(raw, file);
  const valid = (value: unknown): value is AcceptanceStatusLedger =>
    validateAcceptanceStatusLedger(value).length === 0;
  const recording = ledgerRecording(ledger.recording);
  if (!valid(ledger)) refusePack(`${file} is not a valid acceptance ledger.`);
  return {
    schemaVersion: ledger.schemaVersion,
    ...(ledger.recipeRunId ? { recipeRunId: ledger.recipeRunId } : {}),
    ...recording,
    criteria: ledger.criteria.map(ledgerCriterion),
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
  const reason = signal.status === 'failed' ? text(signal.raw.reason) : undefined;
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

export function taskPrNumber(signal: TaskSignal): number | undefined {
  const { prNumber } = signal.raw;
  return typeof prNumber === 'number' && Number.isSafeInteger(prNumber) && prNumber > 0
    ? prNumber
    : undefined;
}
