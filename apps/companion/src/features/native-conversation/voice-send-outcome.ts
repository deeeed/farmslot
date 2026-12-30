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
  'state' | 'submitted' | 'accepted' | 'steered' | 'mergedIntoCommandId'
>;

/**
 * What the host's record of a voice message proves. Queued or submitted is not proof: the host can
 * still drop it before the agent has it. A turn that fails after the agent accepted the message
 * leaves a failed receipt too, and sending that message again would repeat its work.
 */
export function voiceReceiptOutcome(receipt: VoiceReceipt): VoiceSendOutcome {
  if (
    receipt.accepted ||
    receipt.state === 'completed' ||
    receipt.mergedIntoCommandId ||
    (receipt.steered && receipt.submitted)
  )
    return { status: 'sent' };
  if (receipt.state === 'failed')
    return { status: 'failed', error: 'The agent did not take this message.', rejected: true };
  return { status: 'unconfirmed' };
}
