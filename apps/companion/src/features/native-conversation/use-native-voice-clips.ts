import { useCallback, useEffect, useMemo, useRef } from 'react';

import { nativeMessageDropped, nativeMessageShown } from '@farmslot/protocol/client-cache';

import { useConnectionStore } from '../../store/connection';
import type { VoiceClipCells } from '../voice-clips/components/VoiceClipCell';
import {
  useGatewayTranscriptionAllowed,
  useVoiceClipOwner,
  useVoiceClips,
} from '../voice-clips/use-voice-clips';
import { nextVoiceClipToDeliver, type VoiceClip } from '../voice-clips/voice-clip';
import { voiceClips } from '../voice-clips/voice-clips';

import { mergeDictatedTranscript } from './local-voice-dictation';
import { errorMessage } from './native-conversation-controller.types';
import type { useNativeConversationController } from './use-native-conversation-controller';

type Controller = ReturnType<typeof useNativeConversationController>;

type VoiceClipConversation = Pick<
  Controller['viewModel'],
  'draft' | 'events' | 'commands' | 'writable' | 'canSendInput' | 'busy'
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
      voiceClips.failDelivery(clip.id, outcome.error);
    } else {
      voiceClips.complete(clip.id);
    }
  } catch (cause) {
    voiceClips.failDelivery(clip.id, `Could not send: ${errorMessage(cause)}`);
  }
  notNowCounts.delete(clip.id);
}

/** A failed send whose message arrived after all: the conversation or its receipts show it. */
function arrivedClip(clips: readonly VoiceClip[], vm: VoiceClipConversation) {
  return clips.find(
    ({ stage, transcript, commandId }) =>
      stage === 'failed' &&
      transcript !== null &&
      (nativeMessageShown(vm.events, commandId) ||
        vm.commands.some(
          (receipt) => receipt.commandId === commandId && !nativeMessageDropped(receipt),
        )),
  );
}

/**
 * This conversation's undelivered recordings, and their delivery: a transcribed one is sent, or
 * joins the draft, as soon as the conversation takes input.
 */
export function useNativeVoiceClips(params: {
  vm: VoiceClipConversation;
  actions: Pick<Controller['actions'], 'sendVoice' | 'setDraft' | 'saveDraft' | 'restoreFromVoice'>;
  sessionScope: string;
  selected: boolean;
}): { clipIds: string; cells: VoiceClipCells } {
  const { vm, actions, sessionScope, selected } = params;
  const clips = useVoiceClips(useVoiceClipOwner(sessionScope));
  const gatewayAllowed = useGatewayTranscriptionAllowed();
  // The view model stays writable through a short reconnect; a send needs the live connection.
  const online = useConnectionStore((state) => state.status === 'connected');
  const latest = useRef({ draft: vm.draft, actions });
  latest.current = { draft: vm.draft, actions };

  const next = selected ? nextVoiceClipToDeliver(clips) : undefined;
  const deliverable =
    next && (next.intent === 'send' ? online && vm.canSendInput : vm.writable && !vm.busy);
  useEffect(() => {
    if (!next || !deliverable || !voiceClips.beginDelivery(next.id)) return;
    const { draft, actions: current } = latest.current;
    if (next.intent === 'send') {
      void sendClip(next, current.sendVoice);
      return;
    }
    current.setDraft(mergeDictatedTranscript(draft, next.transcript ?? ''));
    // Saved before the recording is deleted.
    void current.saveDraft().then(() => voiceClips.complete(next.id));
  }, [deliverable, next]);

  const arrived = arrivedClip(clips, vm)?.id;
  useEffect(() => {
    if (arrived) voiceClips.complete(arrived);
  }, [arrived]);

  const onDiscard = useCallback((clipId: string) => {
    const held = voiceClips.discard(clipId)?.held;
    if (held) latest.current.actions.restoreFromVoice(held);
  }, []);
  const clipIds = clips.map((clip) => clip.id).join(',');
  const cells = useMemo(
    () => ({ clips, gatewayAllowed, onDiscard }),
    [clips, gatewayAllowed, onDiscard],
  );
  return { clipIds, cells };
}
