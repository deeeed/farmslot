import { nativeSubagentIdFromToolCallId } from '@farmslot/protocol/client-cache';

import { type AcpObject, acpString } from './acp-rpc.js';
import { onTimer } from './timer-failure.js';
import type { NativeEventInput } from './types.js';

/**
 * A model step ends with a usage update; the tool calls it makes follow in the same burst (90 ms
 * at most in 30 recorded ones). One that makes none ends the turn.
 */
const STEP_END_MS = 2_000;
/** Nothing at all for this long, with no tool open: the model request may have failed unreported. */
const SILENT_MS = 120_000;

const ACTIVITY = new Set<unknown>([
  'tool_call',
  'agent_message_chunk',
  'agent_thought_chunk',
  'plan',
]);

export interface AcpSelfTurn {
  /** Takes in an update of the session itself, before it is handled. */
  update(update: AcpObject, nativeSessionId: string): void;
  /** The runner asks for something: it, or a subagent it left running, is at work. */
  asked(subagent: boolean): void;
  /** The turn was cancelled: it ends once the updates stop. */
  cancelled(): void;
  active(): boolean;
  /** Runs `work` once no turn is active: now, or as soon as this one has ended. */
  afterwards(work: () => void): void;
  /** The session is over, and its turn with it. */
  stop(): void;
}

/** `unconfirmed`: the updates stopped with no sign that its work was done. */
export type AcpSelfTurnEnd = 'completed' | 'interrupted' | 'unconfirmed';

export function acpSelfTurnCompleted(
  outcome: AcpSelfTurnEnd,
  usage: NativeEventInput['usage'],
): NativeEventInput {
  return {
    type: 'turn.completed',
    ...(outcome === 'unconfirmed'
      ? {
          status: 'failed',
          text: 'The runner went silent in a turn it started itself. Its outcome is unknown.',
        }
      : { status: outcome }),
    ...(usage && Object.keys(usage).length ? { usage } : {}),
    data: { selfStarted: true },
  };
}

/**
 * Turns a runner starts itself, such as Antigravity's daemon schedules. ACP answers only a prompt,
 * so nothing reports their end.
 */
export function createAcpSelfTurn(options: {
  /** Whether the runner may be starting one: the session is open and works on no prompt. */
  free(): boolean;
  /** Whether a person still has to answer the runner. */
  waiting(): boolean;
  begin(): void;
  end(outcome: AcpSelfTurnEnd): void;
}): AcpSelfTurn {
  const openTools = new Set<string>();
  let active = false;
  let cancelled = false;
  let timer: NodeJS.Timeout | undefined;
  let next: (() => void) | undefined;
  const begin = () => {
    if (active || !options.free()) return false;
    active = true;
    options.begin();
    return true;
  };
  const finish = (outcome: AcpSelfTurnEnd) => {
    clearTimeout(timer);
    if (!active) return;
    active = cancelled = false;
    openTools.clear();
    options.end(outcome);
    const work = next;
    next = undefined;
    work?.();
  };
  const endAfter = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(
      onTimer(() => {
        if (options.waiting()) endAfter(ms);
        else if (cancelled) finish('interrupted');
        else finish(ms === SILENT_MS ? 'unconfirmed' : 'completed');
      }),
      ms,
    );
    timer.unref();
  };
  return {
    update(update, nativeSessionId) {
      const kind = update.sessionUpdate;
      const id =
        kind === 'tool_call' || kind === 'tool_call_update'
          ? acpString(update.toolCallId)
          : undefined;
      // A subagent's tools are its own.
      if (nativeSubagentIdFromToolCallId(id, nativeSessionId)) return;
      if (ACTIVITY.has(kind)) begin();
      if (!active) return;
      if (id !== undefined) {
        if (update.status === 'completed' || update.status === 'failed') openTools.delete(id);
        else if (kind === 'tool_call') openTools.add(id);
      }
      if (cancelled) endAfter(STEP_END_MS);
      else if (openTools.size) clearTimeout(timer);
      else endAfter(kind === 'usage_update' ? STEP_END_MS : SILENT_MS);
    },
    asked(subagent) {
      // A subagent's work is not the turn's: one started only for its request ends once answered.
      if (begin()) endAfter(subagent ? STEP_END_MS : SILENT_MS);
      else if (active && !cancelled && !subagent && !openTools.size) endAfter(SILENT_MS);
    },
    cancelled() {
      if (!active) return;
      cancelled = true;
      endAfter(STEP_END_MS);
    },
    active: () => active,
    afterwards(work) {
      if (active) next = work;
      else work();
    },
    stop: () => finish('interrupted'),
  };
}
