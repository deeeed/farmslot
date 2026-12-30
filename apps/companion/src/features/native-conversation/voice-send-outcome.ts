import type { NativeCommandReceipt } from '@farmslot/protocol';

export type VoiceSendOutcome =
  | { status: 'sent' }
  /** The host has it; whether the agent took it is not known yet. */
  | { status: 'unconfirmed' }
  /** Nothing left this device: the same clip can go out as soon as the controls are current. */
  | { status: 'not-now'; reason: string }
  /** `rejected`: the host settled this command as failed, and repeating it changes nothing. */
  | { status: 'failed'; error: string; rejected: boolean };

type VoiceReceipt = Pick<
  NativeCommandReceipt,
  'state' | 'submitted' | 'accepted' | 'queued' | 'steered'
>;

/** What the host's record of a voice message proves. Going out is no proof that it arrived. */
export function voiceReceiptOutcome(receipt: VoiceReceipt): VoiceSendOutcome {
  if (receipt.state === 'failed')
    return { status: 'failed', error: 'The agent did not take this message.', rejected: true };
  if (
    receipt.accepted ||
    receipt.queued ||
    receipt.state === 'completed' ||
    (receipt.steered && receipt.submitted)
  )
    return { status: 'sent' };
  return { status: 'unconfirmed' };
}
