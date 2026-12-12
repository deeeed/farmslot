import type { NativeSessionResponse } from '@farmslot/protocol';

import { buildClaudeUserContent } from './attachment-delivery.js';
import { claudeApprovalReply } from './bypass-approval.js';
import { NativeRequestRefused } from './process.js';
import type { NativeAdapterAttachment } from './types.js';

type JsonRecord = Record<string, unknown>;

const record = (value: unknown): JsonRecord =>
  value !== null && typeof value === 'object' ? (value as JsonRecord) : {};

/** What a steer needs from the session at the moment it is written. */
export interface ClaudeSteerState {
  closed: boolean;
  compacting: boolean;
  turnRunning: boolean;
}

/**
 * User messages written to Claude's stream-json stdin, keyed by the text Claude replays when it
 * takes one in. An ordinary send starts a turn. A steered message is written into the running
 * turn: Claude Code queues it and takes it in at the next tool boundary, or as the next turn
 * when the running one ends first.
 */
export function createClaudeInputs(
  write: (message: JsonRecord) => void,
  steerState: () => ClaudeSteerState,
) {
  const pending = new Map<string, string>();
  const steered = new Map<string, string>();
  const writeUser = (
    commands: Map<string, string>,
    text: string,
    id: string,
    attachments?: NativeAdapterAttachment[],
  ) => {
    const payload = buildClaudeUserContent(text, attachments);
    commands.set(payload.correlationText, id);
    try {
      write({ type: 'user', message: { role: 'user', content: payload.content } });
    } catch (error) {
      commands.delete(payload.correlationText);
      throw error;
    }
  };
  return {
    /** Ordinary sends awaiting their replay; compaction settles these too. */
    pending,
    send: (text: string, id: string, attachments?: NativeAdapterAttachment[]) =>
      writeUser(pending, text, id, attachments),
    /** Written to stdin without interrupting: the running tool call finishes first. */
    async steer(text: string, id: string, attachments?: NativeAdapterAttachment[]) {
      const state = steerState();
      if (state.closed) throw new NativeRequestRefused('Claude session is closed');
      if (state.compacting)
        throw new NativeRequestRefused('Compaction must finish before adding a message');
      if (!state.turnRunning)
        throw new NativeRequestRefused('Claude has no running turn to add the message to');
      try {
        writeUser(steered, text, id, attachments);
      } catch (error) {
        throw new NativeRequestRefused(
          error instanceof Error ? error.message : 'Claude did not take the message',
        );
      }
    },
    /**
     * The command a replayed user message belongs to, once, and whether the turn is now its own:
     * always for an ordinary send; for a steered message only when it missed the turn it was
     * written into and starts the next one.
     */
    replayed(text: string | undefined): { commandId: string; ownsTurn: boolean } | undefined {
      if (!text) return undefined;
      const steeredId = steered.get(text);
      if (steeredId) {
        steered.delete(text);
        return { commandId: steeredId, ownsTurn: !steerState().turnRunning };
      }
      const commandId = pending.get(text);
      if (!commandId) return undefined;
      pending.delete(text);
      return { commandId, ownsTurn: true };
    },
  };
}

/** Claude's reply to a pending tool approval or AskUserQuestion request. */
export function claudeRequestReply(
  requestId: string,
  request: JsonRecord,
  response: NativeSessionResponse,
): JsonRecord {
  if (request.tool_name !== 'AskUserQuestion') {
    if (!response.decision) throw new Error('Approval response requires a decision');
    return claudeApprovalReply(requestId, response.decision === 'approve', request.input);
  }
  if (!response.answers) throw new Error('Question response requires answers');
  const input = record(request.input);
  const answers: Record<string, string | string[]> = {};
  for (const rawQuestion of Array.isArray(input.questions) ? input.questions : []) {
    const question = record(rawQuestion);
    if (typeof question.question !== 'string') continue;
    const selected = response.answers[question.question];
    if (!selected || selected.length === 0) continue;
    answers[question.question] = question.multiSelect === true ? selected : selected[0]!;
  }
  return {
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: requestId,
      response: { behavior: 'allow', updatedInput: { ...input, answers } },
    },
  };
}
