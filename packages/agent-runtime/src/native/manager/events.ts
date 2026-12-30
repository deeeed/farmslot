import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import {
  activeSubagentSummary,
  classifyContextTooLargeError,
  CONTEXT_TOO_LARGE_ERROR_CODE,
  CONTEXT_TOO_LARGE_USER_ACTION,
  foldNativeSessionAnalyticsEvent,
  hasNativeSessionAnalyticsAccumulatorData,
  isRecord,
  type NativeSessionAnalyticsAccumulator,
  type NativeSessionEvent,
} from '@farmslot/protocol';
import { appendToolOutputTail, MAX_TOOL_OUTPUT_DELTA_BYTES } from '@farmslot/protocol/client-cache';
import { nativeStructuredResult } from '@farmslot/protocol/recipe/pipeline-visual-judgments';

import { redactAuthDiagnostic } from '../auth-error.js';
import { applySessionStartedEvent } from '../commands.js';
import { splitNativeText } from '../conversation.js';
import type { NativeEventInput } from '../types.js';

import { checkpointAfter } from './checkpoints.js';
import { appendDelta, flushDeltas } from './delta-batch.js';
import { compactEventDiagnostics } from './diagnostics.js';
import { eventCount, retainEvent } from './event-window.js';
import { persistRecord } from './journal.js';
import { hydrateRecord } from './journal-replay.js';
import { stopSessionTaskWatch } from './session-task-watch.js';
import { noteTurnReport } from './turn-report.js';
import {
  type ManagerState,
  markClosed,
  markFailed,
  type SessionRecord,
  type StoredCommand,
} from './types.js';

function markSessionContextTooLarge(record: SessionRecord, detail: string): void {
  record.info.errorCode = CONTEXT_TOO_LARGE_ERROR_CODE;
  record.info.error = detail;
  record.info.errorUserAction = CONTEXT_TOO_LARGE_USER_ACTION;
}

function classifyEventContextTooLargeDetail(event: NativeEventInput): string | undefined {
  const classified = classifyContextTooLargeError({
    errorCode: event.errorCode,
    text: event.text,
    data: event.data,
  });
  return classified ? redactAuthDiagnostic(classified.detail) : undefined;
}

/**
 * The runner refused a steer before taking it, so the queued messages drained into it were never
 * delivered: they return to the queue as they were. A lost reply is not a refusal and keeps them.
 */
function restoreMergedQueue(record: SessionRecord, steerId: string): void {
  for (const command of record.commands.values()) {
    if (
      command.mergedIntoCommandId !== steerId ||
      command.outcome !== 'cancelled' ||
      command.submitted ||
      command.generation !== record.info.generation ||
      command.leaseId !== record.info.workerLeaseId
    )
      continue;
    command.queued = true;
    command.state = 'pending';
    delete command.outcome;
    delete command.mergedIntoCommandId;
  }
}

function applyErrorEvent(
  record: SessionRecord,
  event: NativeEventInput,
  enriched: NativeSessionEvent,
): void {
  if (
    event.data?.steerReplayMissing === true &&
    event.commandId &&
    record.steering?.delete(event.commandId)
  ) {
    const command = record.commands.get(event.commandId);
    if (command?.state === 'unknown') {
      command.state = 'failed';
      command.outcome = 'failed';
      if (event.data.steerRefused === true) restoreMergedQueue(record, event.commandId);
    }
  }
  if (event.status === 'failed') record.info.state = 'closing';
  const detail = classifyEventContextTooLargeDetail(event);
  if (!detail) return;
  enriched.errorCode = CONTEXT_TOO_LARGE_ERROR_CODE;
  record.turnContextTooLarge = { detail };
  if (event.data?.willRetry !== true) markSessionContextTooLarge(record, detail);
}

/**
 * A question the runner still waits on (an async subagent asked it) outlives the turn, so queued
 * input stays held until it is answered instead of reaching the runner past it.
 */
function keepOpenQuestions(record: SessionRecord): void {
  for (const [id, pending] of record.pendingRequests)
    if (
      pending.type !== 'question.requested' ||
      !pending.nativeId ||
      !record.adapter?.holdsRequest?.(pending.nativeId)
    )
      record.pendingRequests.delete(id);
}

function applyTurnCompleted(
  record: SessionRecord,
  event: NativeEventInput,
  enriched: NativeSessionEvent,
  structuredResult: NativeSessionEvent['structuredResult'],
): void {
  keepOpenQuestions(record);
  if (record.info.state !== 'closing')
    record.info.state = record.pendingRequests.size ? 'waiting' : 'idle';
  delete record.info.turnStartedAt;
  const priorContextTooLarge = record.turnContextTooLarge;
  record.turnContextTooLarge = undefined;
  if (event.status === 'completed') {
    if (record.info.errorCode === CONTEXT_TOO_LARGE_ERROR_CODE) {
      delete record.info.error;
      delete record.info.errorCode;
      delete record.info.errorUserAction;
    }
  } else if (event.status === 'failed') {
    const detail =
      classifyEventContextTooLargeDetail(event) ??
      priorContextTooLarge?.detail ??
      (record.info.errorCode === CONTEXT_TOO_LARGE_ERROR_CODE ? record.info.error : undefined);
    if (detail) {
      enriched.errorCode = CONTEXT_TOO_LARGE_ERROR_CODE;
      markSessionContextTooLarge(record, detail);
    }
  }
  const settle = (command: StoredCommand) => {
    command.state = event.status === 'completed' ? 'completed' : 'failed';
    command.outcome = event.status;
    const limited = isRecord(event.data) ? event.data.usageLimited : undefined;
    if (typeof limited === 'boolean') command.usageLimited = limited;
  };
  const command = event.commandId && record.commands.get(event.commandId);
  if (command) {
    settle(command);
    command.structuredResult = structuredResult;
  }
  // Messages added to this turn end with it, so they never hold up queued input. A runner that
  // accepts on consumption has not taken an unaccepted one in yet: it runs as the next turn, so
  // it stays open and holds queued input until then.
  const awaitsConsumption = record.adapter?.steerAcceptance === 'consumption';
  for (const id of record.steering ?? []) {
    const steered = record.commands.get(id);
    if (steered?.state === 'unknown' && awaitsConsumption) continue;
    if (steered && ['unknown', 'accepted'].includes(steered.state)) settle(steered);
    record.steering!.delete(id);
  }
}

function applySessionClosed(
  state: ManagerState,
  record: SessionRecord,
  event: NativeEventInput,
  enriched: NativeSessionEvent,
): void {
  stopSessionTaskWatch(record);
  const priorContextTooLarge = record.turnContextTooLarge;
  record.turnContextTooLarge = undefined;
  if (event.data?.processStopped === true) record.info.processStopped = true;
  if (event.data?.exitCode === null || typeof event.data?.exitCode === 'number')
    record.info.exitCode = event.data.exitCode;
  if (event.data?.signal === null || typeof event.data?.signal === 'string')
    record.info.signal = event.data.signal;
  if (Array.isArray(event.data?.stderrTail))
    record.info.stderrTail = event.data.stderrTail
      .filter((line): line is string => typeof line === 'string')
      .slice(-50);
  if (record.info.processStopped)
    record.info.processStopReason =
      event.data?.processStopReason === 'process-missing-attested'
        ? 'process-missing-attested'
        : event.data?.processStopReason === 'process-missing'
          ? 'process-missing'
          : 'process-exit';
  if (event.status === 'failed') markFailed(record.info);
  else markClosed(record.info);
  delete record.info.turnStartedAt;
  if (event.status === 'failed') {
    const closedError = typeof event.data?.error === 'string' ? event.data.error : event.text;
    const contextTooLargeDetail =
      classifyEventContextTooLargeDetail(event) ?? priorContextTooLarge?.detail;
    if (contextTooLargeDetail) {
      enriched.errorCode = CONTEXT_TOO_LARGE_ERROR_CODE;
      markSessionContextTooLarge(record, contextTooLargeDetail);
    } else if (closedError) {
      record.info.error ??= closedError;
    }
    record.info.recovery ??= record.info.nativeSessionId
      ? 'Native runner stopped. Explicitly resume the saved identity after verifying its process group is stopped.'
      : 'Native runner stopped before its conversation identity was known. Automatic recovery is unavailable.';
  }
  for (const command of record.commands.values())
    if (command.state === 'pending' && !command.queued) command.state = 'unknown';
  record.pendingRequests.clear();
  state.attachments.cleanupSession(record.info.id);
}

function applyApprovalResolved(
  state: ManagerState,
  record: SessionRecord,
  event: NativeEventInput,
  enriched: NativeSessionEvent,
): void {
  if (!event.nativeId) return;
  let removed = 0;
  for (const [id, pending] of record.pendingRequests) {
    if (pending.nativeId !== event.nativeId) continue;
    enriched.request = pending.request;
    const response = state.delivering.get(id);
    if (response) enriched.response = response;
    record.pendingRequests.delete(id);
    removed += 1;
  }
  if (removed > 0 && record.pendingRequests.size === 0 && record.info.state === 'waiting') {
    // An answer after the turn ended leaves the session idle, and its queued input drains.
    record.info.state = record.info.turnStartedAt ? 'running' : 'idle';
  }
}

function applyCommandAccepted(record: SessionRecord, event: NativeEventInput): void {
  if (!event.commandId) return;
  const command = record.commands.get(event.commandId);
  if (!command) return;
  command.accepted = true;
  if (!['completed', 'failed'].includes(command.state)) command.state = 'accepted';
  if (
    event.data?.startsOwnTurn === true &&
    record.steering?.has(event.commandId) &&
    !record.readOnlyCheckout
  )
    record.turnStart = {
      commandId: event.commandId,
      unavailable:
        'The runner started this turn with a steered message before a checkpoint could be taken',
    };
}

function applyEventTransition(
  state: ManagerState,
  record: SessionRecord,
  event: NativeEventInput,
  enriched: NativeSessionEvent,
  structuredResult: NativeSessionEvent['structuredResult'],
): void {
  if (event.type === 'session.started')
    applySessionStartedEvent(record.info, event, record.discoveredSkills);
  else if (event.type === 'turn.started' && record.info.state !== 'closing') {
    if (record.pendingRequests.size === 0) record.info.state = 'running';
    record.info.turnStartedAt ??= enriched.at;
    record.info.lastTurnStartedAt = record.info.turnStartedAt;
    record.turnContextTooLarge = undefined;
    delete record.info.error;
    delete record.info.errorCode;
    delete record.info.errorUserAction;
  } else if (event.type === 'error') applyErrorEvent(record, event, enriched);
  else if (event.type === 'turn.completed')
    applyTurnCompleted(record, event, enriched, structuredResult);
  else if (event.type === 'session.closed') applySessionClosed(state, record, event, enriched);
  else if (
    (event.type === 'approval.requested' || event.type === 'question.requested') &&
    event.nativeId
  ) {
    record.pendingRequests.set(enriched.request!.id, enriched);
    if (record.info.state !== 'closing') record.info.state = 'waiting';
  } else if (event.type === 'approval.resolved')
    applyApprovalResolved(state, record, event, enriched);
  else if (event.type === 'command.accepted') applyCommandAccepted(record, event);
  else if (event.type === 'quota.updated' && event.quota) record.info.latestQuota = event.quota;
}

/**
 * The checkpoint the ended turn started from. A turn the runner started itself can end after the
 * next message's checkpoint was taken and before the runner has that message: it stays for the
 * message's own turn.
 */
function takeTurnStart(record: SessionRecord, ended: NativeEventInput): SessionRecord['turnStart'] {
  const start = record.turnStart;
  if (start && !ended.commandId && !record.commands.get(start.commandId)?.accepted)
    return undefined;
  record.turnStart = undefined;
  return start;
}

/** Whether session lists now show other subagents. Their activity and usage are not in a row. */
function activeSubagentsChanged(
  before: NativeSessionAnalyticsAccumulator | undefined,
  record: SessionRecord,
): boolean {
  const after = record.analytics;
  if (
    before?.subagents === after?.subagents &&
    before?.evictedSubagentTotals === after?.evictedSubagentTotals
  )
    return false;
  const row = (analytics: typeof before) =>
    JSON.stringify(activeSubagentSummary(analytics, record.info.state));
  return row(before) !== row(after);
}

/** Journal and publish one event. A streamed delta can wait briefly to share one write. */
export function appendSessionEvent(
  state: ManagerState,
  record: SessionRecord,
  event: NativeEventInput,
): void {
  if (appendDelta(record, event, (delta) => writeSessionEvent(state, record, delta))) return;
  flushDeltas(record);
  writeSessionEvent(state, record, event);
}

function writeSessionEvent(
  state: ManagerState,
  record: SessionRecord,
  event: NativeEventInput,
): void {
  // An evicted session continues from its replayed journal.
  hydrateRecord(state, record, { pin: false });
  if (
    (event.type === 'text.delta' || event.type === 'thinking.delta') &&
    event.text &&
    Buffer.byteLength(JSON.stringify(event.text)) > 60 * 1024
  ) {
    for (const text of splitNativeText(event.text))
      writeSessionEvent(state, record, { ...event, text });
    return;
  }
  if (event.type === 'tool.output.delta') {
    if (!event.chunk) return;
    if (Buffer.byteLength(event.chunk) > MAX_TOOL_OUTPUT_DELTA_BYTES) {
      event = {
        ...event,
        chunk: appendToolOutputTail('', event.chunk, MAX_TOOL_OUTPUT_DELTA_BYTES),
      };
    }
  }
  event = compactEventDiagnostics(event);
  const structuredResult =
    event.type === 'turn.completed' &&
    event.status === 'completed' &&
    event.structuredResult &&
    event.structuredResult.schema === record.info.resultSchema
      ? nativeStructuredResult(event.structuredResult.schema, event.structuredResult.value)
      : undefined;
  const enriched: NativeSessionEvent = {
    ...event,
    structuredResult,
    sessionId: record.info.id,
    generation: record.info.generation,
    sequence: eventCount(record) + 1,
    at: new Date().toISOString(),
    ...(event.request
      ? { request: { ...event.request, id: `${record.info.generation}:${randomUUID()}` } }
      : {}),
  };
  if (event.type === 'command.submitted' || event.type === 'turn.started')
    record.info.nativeSessionHasInput = true;
  retainEvent(record, join(state.root, `${record.info.id}.journal`), enriched);
  const analyticsBefore = record.analytics;
  const nextAnalytics = foldNativeSessionAnalyticsEvent(record.analytics, enriched);
  if (hasNativeSessionAnalyticsAccumulatorData(nextAnalytics)) {
    record.analytics = nextAnalytics;
  }
  applyEventTransition(state, record, event, enriched, structuredResult);
  noteTurnReport(record, enriched);
  persistRecord(state, record, enriched, activeSubagentsChanged(analyticsBefore, record));
  if (event.type === 'turn.completed') {
    const start = takeTurnStart(record, event);
    // Only once turn.completed is durable: its changes follow it in the journal.
    if (start)
      checkpointAfter(state, record, start, (target, next) =>
        appendSessionEvent(state, target, next),
      );
    state.scheduleQueuedInput(record);
  } else if (event.type === 'command.accepted' && event.data?.startsOwnTurn === true) {
    record.turnEnd?.abandon('The next turn started before its predecessor could be checkpointed');
  } else if (
    (event.type === 'error' && event.data?.steerReplayMissing === true) ||
    (event.type === 'approval.resolved' && record.info.state === 'idle')
  ) {
    state.scheduleQueuedInput(record);
  }
}
