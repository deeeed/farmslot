import { useCallback, useEffect, useMemo, useRef } from 'react';

import { useConnectionStore } from '../../store/connection';
import type { VoiceClipCells } from '../voice-clips/components/VoiceClipCell';
import {
  useGatewayTranscriptionAllowed,
  useVoiceClipOwner,
  useVoiceClips,
} from '../voice-clips/use-voice-clips';
import { nextVoiceClipToDeliver, type VoiceClip } from '../voice-clips/voice-clip';
import { voiceClips } from '../voice-clips/voice-clips';

import { errorMessage } from './native-conversation-controller.types';
import type { useNativeConversationController } from './use-native-conversation-controller';
import { voiceReceiptOutcome } from './voice-send-outcome';

type Controller = ReturnType<typeof useNativeConversationController>;

type VoiceClipConversation = Pick<
  Controller['viewModel'],
  'events' | 'commands' | 'writable' | 'canSendInput' | 'busy'
>;

/** Pause before a clip that could not start is offered again, and how often that is done. */
const NOT_NOW_DELAY_MS = 1_000;
const NOT_NOW_LIMIT = 15;

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** How often each waiting clip could not start; it fails instead of waiting without end. */
const notNowCounts = new Map<string, number>();

/**
 * One attempt per call. A clip that could not start goes back to waiting rather than repeating
 * here: by then these controls may belong to another conversation.
 */
async function sendClip(clip: VoiceClip, send: Controller['actions']['sendVoice']): Promise<void> {
  try {
    const outcome = await send(clip);
    if (outcome.status === 'not-now') {
      const count = (notNowCounts.get(clip.id) ?? 0) + 1;
      if (count < NOT_NOW_LIMIT) {
        notNowCounts.set(clip.id, count);
        await pause(NOT_NOW_DELAY_MS);
        voiceClips.releaseDelivery(clip.id);
        return;
      }
      voiceClips.failDelivery(clip.id, outcome.reason);
    } else if (outcome.status === 'failed') {
      voiceClips.failDelivery(clip.id, outcome.error, outcome.rejected);
    } else if (outcome.status === 'unconfirmed') {
      voiceClips.awaitConfirmation(clip.id);
    } else {
      voiceClips.complete(clip.id);
    }
  } catch (cause) {
    voiceClips.failDelivery(clip.id, `Could not send: ${errorMessage(cause)}`);
  }
  notNowCounts.delete(clip.id);
}

/** What the conversation proves about a clip that went out: it arrived, or the agent refused it. */
function settledClip(clips: readonly VoiceClip[], vm: VoiceClipConversation) {
  for (const { id, stage, transcript, commandId } of clips) {
    if (transcript === null || (stage !== 'failed' && stage !== 'unconfirmed')) continue;
    const receipt = vm.commands.find((item) => item.commandId === commandId);
    const outcome = receipt && voiceReceiptOutcome(receipt);
    const accepted = vm.events.some(
      (event) =>
        event.commandId === commandId &&
        (event.type === 'command.accepted' || event.type === 'turn.completed'),
    );
    if (accepted || outcome?.status === 'sent') return { id, error: undefined };
    if (stage === 'unconfirmed' && outcome?.status === 'failed')
      return { id, error: outcome.error };
  }
  return undefined;
}

/**
 * This conversation's undelivered recordings, and their delivery: a transcribed one is sent, or
 * joins the draft, as soon as the conversation takes input.
 */
export function useNativeVoiceClips(params: {
  vm: VoiceClipConversation;
  actions: Pick<
    Controller['actions'],
    'sendVoice' | 'addVoiceText' | 'saveVoiceText' | 'restoreFromVoice' | 'dropVoiceCommand'
  >;
  sessionScope: string;
  selected: boolean;
}): { clipIds: string; cells: VoiceClipCells } {
  const { vm, actions, sessionScope, selected } = params;
  const clips = useVoiceClips(useVoiceClipOwner(sessionScope));
  const gatewayAllowed = useGatewayTranscriptionAllowed();
  // The view model stays writable through a short reconnect; a send needs the live connection.
  const online = useConnectionStore((state) => state.status === 'connected');
  const latest = useRef(actions);
  latest.current = actions;
  /** Clips whose text is in the composer while its save has failed: a retry only saves again. */
  const added = useRef(new Set<string>());
  useEffect(() => () => added.current.clear(), [sessionScope]);

  const next = selected ? nextVoiceClipToDeliver(clips) : undefined;
  const deliverable =
    next && (next.intent === 'send' ? online && vm.canSendInput : vm.writable && !vm.busy);
  useEffect(() => {
    if (!next || !deliverable || !voiceClips.beginDelivery(next.id)) return;
    const current = latest.current;
    const { id, intent, transcript } = next;
    if (intent === 'send') {
      void sendClip(next, current.sendVoice);
      return;
    }
    if (!added.current.has(id)) current.addVoiceText(transcript ?? '');
    added.current.add(id);
    current.saveVoiceText().then(
      () => voiceClips.complete(id),
      (cause: unknown) =>
        voiceClips.failDelivery(id, `Its text could not be saved: ${errorMessage(cause)}`),
    );
  }, [deliverable, next]);

  const settled = settledClip(clips, vm);
  const settledId = settled?.id;
  const refusal = settled?.error;
  useEffect(() => {
    if (!settledId) return;
    if (refusal) voiceClips.failDelivery(settledId, refusal, true);
    else voiceClips.complete(settledId);
  }, [settledId, refusal]);

  const onDiscard = useCallback((clipId: string) => {
    const discarded = voiceClips.discard(clipId);
    if (!discarded) return;
    // One that went out is only taken off this device: its text is not wanted again.
    if (discarded.held && discarded.stage !== 'unconfirmed')
      latest.current.restoreFromVoice(discarded.held);
    // An attempt whose conversation was left meanwhile may still be in the saved outbox.
    void latest.current.dropVoiceCommand(discarded.commandId).catch((cause: unknown) => {
      console.warn('[voice-clips] Could not drop a discarded message:', cause);
    });
  }, []);
  const clipIds = clips.map((clip) => clip.id).join(',');
  const cells = useMemo(
    () => ({ clips, gatewayAllowed, onDiscard }),
    [clips, gatewayAllowed, onDiscard],
  );
  return { clipIds, cells };
}
