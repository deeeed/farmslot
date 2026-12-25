import { randomUUID } from 'node:crypto';

import type { NativeSessionResponse } from '@farmslot/protocol';

import { buildClaudeUserContent } from './attachment-delivery.js';
import { claudeApprovalReply } from './bypass-approval.js';
import { NativeRequestRefused } from './process.js';
import { onTimer } from './timer-failure.js';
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

const STEER_REPLAY_GRACE_MS = 10_000;

interface SteeredInput {
  uuid: string;
  commandId: string;
  text: string;
}

function mergedReplay(
  waiting: readonly SteeredInput[],
  text: string,
  uuid: string | undefined,
): SteeredInput[] | undefined {
  // A merged replay can carry one input UUID and flatten several user messages.
  for (const separator of ['\n\n', '\n', '']) {
    let offset = 0;
    for (const [index, input] of waiting.entries()) {
      const part = (index ? separator : '') + input.text;
      if (!text.startsWith(part, offset)) break;
      offset += part.length;
      if (offset !== text.length) continue;
      const inputs = waiting.slice(0, index + 1);
      if (inputs.length > 1 && (!uuid || inputs.some((input) => input.uuid === uuid)))
        return inputs;
      break;
    }
  }
  return undefined;
}

export function createClaudeInputs(
  write: (message: JsonRecord) => void,
  steerState: () => ClaudeSteerState,
  replayMissing: (id: string) => void,
) {
  const pending = new Map<string, string>();
  const steered = new Map<string, SteeredInput>();
  let replayGrace: ReturnType<typeof setTimeout> | undefined;
  const clearReplayGrace = () => {
    clearTimeout(replayGrace);
    replayGrace = undefined;
  };
  const expireSteers = () => {
    clearReplayGrace();
    const expired = [...steered.values()];
    steered.clear();
    for (const input of expired) replayMissing(input.commandId);
  };
  return {
    /** Ordinary sends awaiting replay; interactive compaction settles at its boundary too. */
    pending,
    send(text: string, id: string, attachments?: NativeAdapterAttachment[]) {
      const payload = buildClaudeUserContent(text, attachments);
      pending.set(payload.correlationText, id);
      try {
        write({ type: 'user', message: { role: 'user', content: payload.content } });
      } catch (error) {
        pending.delete(payload.correlationText);
        throw error;
      }
    },
    /** Written to stdin without interrupting: the running tool call finishes first. */
    async steer(text: string, id: string, attachments?: NativeAdapterAttachment[]) {
      const state = steerState();
      if (state.closed) throw new NativeRequestRefused('Claude session is closed');
      if (state.compacting)
        throw new NativeRequestRefused('Compaction must finish before adding a message');
      if (!state.turnRunning)
        throw new NativeRequestRefused('Claude has no running turn to add the message to');
      const uuid = randomUUID();
      const payload = buildClaudeUserContent(text, attachments);
      steered.set(uuid, { uuid, commandId: id, text: payload.correlationText });
      try {
        write({ type: 'user', uuid, message: { role: 'user', content: payload.content } });
      } catch (error) {
        steered.delete(uuid);
        throw new NativeRequestRefused(
          error instanceof Error ? error.message : 'Claude did not take the message',
        );
      }
    },
    replayed(
      text: string | undefined,
      { uuid: replayUuid, isReplay }: JsonRecord,
    ): { commandId: string; ownsTurn: boolean; text: string; late?: boolean }[] {
      if (!text) return [];
      const uuid = typeof replayUuid === 'string' ? replayUuid : undefined;
      const exact = uuid ? steered.get(uuid) : undefined;
      const ordinary = pending.get(text);
      if (!exact && ordinary) {
        pending.delete(text);
        return [{ commandId: ordinary, ownsTurn: true, text }];
      }
      const matched = exact?.text === text ? [exact] : [];
      if (!matched.length && steered.size && (exact || !uuid || isReplay === true)) {
        const waiting = [...steered.values()];
        const merged = mergedReplay(waiting, text, exact ? uuid : undefined);
        const first = exact ?? (!uuid ? waiting.find((input) => input.text === text) : undefined);
        if (merged) matched.push(...merged);
        else if (first) matched.push(first);
      }
      for (const input of matched) steered.delete(input.uuid);
      if (!steered.size) clearReplayGrace();
      const ownsTurn = !steerState().turnRunning;
      return matched.map((input, index) => ({
        commandId: input.commandId,
        ownsTurn: ownsTurn && index === 0,
        text: input.text,
        late: ownsTurn && index === 0,
      }));
    },
    finishTurn(commandId: string | undefined) {
      for (const [text, id] of pending) if (id === commandId) pending.delete(text);
      if (steered.size && !replayGrace) {
        // Late delivery may replay after the result. A missing replay must eventually release
        // the host queue, even if the provider never emits another frame.
        replayGrace = setTimeout(onTimer(expireSteers), STEER_REPLAY_GRACE_MS);
        replayGrace.unref();
      }
    },
    startTurn: clearReplayGrace,
    expireSteers,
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
