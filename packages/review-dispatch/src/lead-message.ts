// Delivers one message to a chat and says whether the chat took it. The caller brings the gateway.
import type {
  NativeCommandReceipt,
  NativeCommandState,
  NativeSessionTargetParams,
} from '@farmslot/protocol';

export type LeadMessageTarget = Pick<NativeSessionTargetParams, 'sessionId' | 'executionNodeId'>;

export interface LeadMessageGateway {
  /** The farm it reaches. */
  farm: string;
  send(target: LeadMessageTarget, commandId: string, text: string): Promise<NativeCommandState>;
  /** The chat's command receipts, read anew. */
  receipts(
    target: LeadMessageTarget,
  ): Promise<readonly Pick<NativeCommandReceipt, 'commandId' | 'state'>[]>;
  wait(ms: number): Promise<void>;
}

const RETRY = 'Sending it again will not repeat it.';

/** Waits between reads of a message its runner has not confirmed; a cold start takes seconds. */
export const CONFIRM_AFTER_MS: readonly number[] = [300, 700, 1_500, 3_000, 5_000];

/**
 * Sends past the chat's composer and draft; a busy chat queues the message. A chat takes one
 * command ID once, so the sender keeps the ID of the last message each farm has not confirmed, and a
 * retry there repeats it.
 */
export function createLeadMessageSender(newCommandId: () => string) {
  const unconfirmed = new Map<string, LeadMessageTarget & { text: string; commandId: string }>();

  /** Some runners confirm a message only after the send returned; the receipts then say so. */
  async function confirmed(
    gateway: LeadMessageGateway,
    target: LeadMessageTarget,
    commandId: string,
  ): Promise<NativeCommandState> {
    for (const ms of CONFIRM_AFTER_MS) {
      await gateway.wait(ms);
      const receipts = await gateway.receipts(target);
      const state = receipts.find((receipt) => receipt.commandId === commandId)?.state;
      if (state && state !== 'unknown') return state;
    }
    return 'unknown';
  }

  return async function sendLeadMessage(
    gateway: LeadMessageGateway,
    { sessionId, executionNodeId }: LeadMessageTarget,
    text: string,
  ): Promise<void> {
    const target = { sessionId, executionNodeId };
    const last = unconfirmed.get(gateway.farm);
    const repeated =
      last?.sessionId === sessionId &&
      last.executionNodeId === executionNodeId &&
      last.text === text;
    const commandId = repeated ? last.commandId : newCommandId();
    unconfirmed.set(gateway.farm, { ...target, text, commandId });
    let state: NativeCommandState;
    try {
      state = await gateway.send(target, commandId, text);
      if (state === 'unknown') state = await confirmed(gateway, target, commandId);
    } catch (error) {
      throw new Error(`${error instanceof Error ? error.message : String(error)}. ${RETRY}`, {
        cause: error,
      });
    }
    if (state === 'unknown')
      throw new Error(`The chat has not confirmed your message yet. ${RETRY}`);
    if (unconfirmed.get(gateway.farm)?.commandId === commandId) unconfirmed.delete(gateway.farm);
    if (state === 'failed') throw new Error('The chat refused the message.');
  };
}
