import type { NativeTurnTokens, NativeTurnUsage } from '@farmslot/protocol';

import { type AcpObject, acpObject, AcpRpcError, acpString } from './acp-rpc.js';
import { acpTurnTokens } from './acp-usage.js';
import type { NativeEventInput } from './types.js';

export type AcpPromptOutcome = { result: unknown } | { error: unknown };

interface PendingSteer {
  seq: number;
  commandId: string;
}

function addTokens(a: NativeTurnTokens | undefined, b: NativeTurnTokens | undefined) {
  if (!a || !b) return a ?? b;
  const optional = (key: 'cachedReadTokens' | 'cachedWriteTokens' | 'thoughtTokens') =>
    a[key] === undefined && b[key] === undefined ? {} : { [key]: (a[key] ?? 0) + (b[key] ?? 0) };
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    totalTokens: a.totalTokens + b.totalTokens,
    ...optional('cachedReadTokens'),
    ...optional('cachedWriteTokens'),
    ...optional('thoughtTokens'),
  };
}

function acpPromptErrorData(error: unknown): Record<string, unknown> | undefined {
  if (!(error instanceof AcpRpcError)) return undefined;
  return {
    error: {
      code: error.code,
      message: error.message,
      ...(error.data !== undefined ? { data: error.data } : {}),
    },
  };
}

/** The events that end a turn once its last prompt settled. */
export function acpPromptSettledEvents(
  outcome: AcpPromptOutcome,
  usage: NativeTurnUsage,
): NativeEventInput[] {
  if ('error' in outcome) {
    const { error } = outcome;
    const errorText = error instanceof Error ? error.message : String(error);
    const errorData = acpPromptErrorData(error);
    return [
      { type: 'error', text: errorText, ...(errorData ? { data: errorData } : {}) },
      { type: 'turn.completed', status: 'failed', data: errorData ?? { error: errorText } },
    ];
  }
  const stopReason = acpString(acpObject(outcome.result).stopReason);
  return [
    {
      type: 'turn.completed',
      status:
        stopReason === 'cancelled'
          ? 'interrupted'
          : stopReason === 'end_turn'
            ? 'completed'
            : 'failed',
      ...(Object.keys(usage).length ? { usage } : {}),
      data: { stopReason },
    },
  ];
}

/** An error reply proves the runner never took the steer: queued messages it carried go back. */
function acpSteerRefusedEvent(commandId: string, error: unknown): NativeEventInput {
  const reason = error instanceof Error ? error.message : String(error);
  return {
    type: 'error',
    commandId,
    text: `The runner did not add the message to its turn: ${reason}`,
    data: { steerReplayMissing: true, steerRefused: true },
  };
}

/** The turn goes on with the next prompt; an error the earlier one reported still shows. */
function acpSupersededEvents(outcome: AcpPromptOutcome): NativeEventInput[] {
  const [first] = acpPromptSettledEvents(outcome, {});
  return 'error' in outcome ? [first!] : [];
}

const resultTokens = (outcome: AcpPromptOutcome) =>
  'result' in outcome ? acpTurnTokens(acpObject(outcome.result)) : undefined;

/**
 * One ACP turn can span several `session/prompt` requests. Antigravity (`agy acp` 1.5.32, wire
 * probed) takes a prompt sent during its running turn into that turn, keeps its async subagents
 * running, and answers the earlier prompt with `end_turn`. That answer hands the turn to the
 * next prompt, so only the newest taken prompt's reply ends the turn.
 */
export function createAcpPromptChain(options: {
  prompt(blocks: AcpObject[]): Promise<unknown>;
  closed(): boolean;
  /** The agent answered the earlier prompt: the steered message is now part of the turn. */
  taken(commandId: string): void;
  /** A refused steer, or an error from a prompt a steer took over from; the turn goes on. */
  report(event: NativeEventInput): void;
  /** The turn's last prompt settled. `tokens` covers every prompt the turn took. */
  finish(outcome: AcpPromptOutcome, tokens: NativeTurnTokens | undefined): void;
  protocolFailure(error: unknown): void;
}) {
  let seq = 0;
  let live: number | undefined;
  let earlierTokens: NativeTurnTokens | undefined;
  const steers: PendingSteer[] = [];
  const send = (blocks: AcpObject[]) => {
    const mine = ++seq;
    void options
      .prompt(blocks)
      .then(
        (result) => settle(mine, { result }),
        (error) => settle(mine, { error }),
      )
      .catch(options.protocolFailure);
    return mine;
  };
  const settle = (mine: number, outcome: AcpPromptOutcome) => {
    if (options.closed()) return;
    if (mine !== live) {
      const index = steers.findIndex((steer) => steer.seq === mine);
      if (index < 0) return;
      const [steer] = steers.splice(index, 1);
      if ('error' in outcome)
        return options.report(acpSteerRefusedEvent(steer.commandId, outcome.error));
      // Answered before the prompt it joined: it ran inside this turn all the same.
      earlierTokens = addTokens(earlierTokens, resultTokens(outcome));
      return options.taken(steer.commandId);
    }
    const tokens = addTokens(earlierTokens, resultTokens(outcome));
    const next = steers.shift();
    if (next) {
      for (const event of acpSupersededEvents(outcome)) options.report(event);
      earlierTokens = tokens;
      live = next.seq;
      return options.taken(next.commandId);
    }
    live = undefined;
    earlierTokens = undefined;
    options.finish(outcome, tokens);
  };
  return {
    /** A prompt the turn is waiting on is open. */
    active: () => live !== undefined,
    start(blocks: AcpObject[]) {
      live = send(blocks);
    },
    steer(commandId: string, blocks: AcpObject[]) {
      steers.push({ seq: send(blocks), commandId });
    },
  };
}
