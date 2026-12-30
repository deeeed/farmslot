import { type Dispatch, useCallback, useEffect, useMemo, useRef } from 'react';

import { mergeDictatedTranscript } from '../native-conversation/local-voice-dictation';
import type { VoiceClipCells } from '../voice-clips/components/VoiceClipCell';
import {
  useGatewayTranscriptionAllowed,
  useVoiceClipOwner,
  useVoiceClips,
} from '../voice-clips/use-voice-clips';
import type { VoiceClip } from '../voice-clips/voice-clip';
import { voiceClips } from '../voice-clips/voice-clips';

import type { AnnotatorDelivery } from './annotator-delivery';
import {
  type UniversalAnnotatorAction,
  universalAnnotatorOverallNote,
  type UniversalAnnotatorState,
} from './universal-annotator-state';

/** One scope for every image: a captured image can be gone when its recording is recovered. */
export const ANNOTATOR_CLIP_SCOPE = 'universal-annotator';

/** The comment of one annotation, or the overall note, on one image. */
export function annotatorClipField(targetIdentity: string, annotationId = ''): string {
  return `${targetIdentity}|${annotationId}`;
}

/** Adds text to an annotation's comment, or to the overall note when that annotation is gone. */
function addAnnotatorText(
  state: UniversalAnnotatorState,
  annotationId: string | null,
  transcript: string,
): UniversalAnnotatorAction {
  const annotation = state.draft.annotations.find(({ id }) => id === annotationId);
  return annotation
    ? {
        type: 'update-annotation',
        annotationId: annotation.id,
        patch: { body: mergeDictatedTranscript(annotation.body, transcript) },
      }
    : {
        type: 'set-overall-note',
        body: mergeDictatedTranscript(universalAnnotatorOverallNote(state), transcript),
      };
}

/**
 * Recordings dictated in the annotator. Text joins by itself only on the image it was spoken for;
 * elsewhere the user decides. The notes live in memory, so a clip is kept until they are sent or
 * copied, and offered again when the annotator closes before that.
 */
export function useAnnotatorVoiceClips({
  visible,
  targetIdentity,
  state,
  busy,
  dispatch,
}: {
  visible: boolean;
  targetIdentity: string;
  state: UniversalAnnotatorState;
  busy: boolean;
  dispatch: Dispatch<UniversalAnnotatorAction>;
}): {
  cells: VoiceClipCells;
  /** Sends the notes out with `send`. Only its `true` ends the recordings in them. */
  deliverSpoken: (send: () => AnnotatorDelivery) => Promise<void>;
} {
  const clips = useVoiceClips(useVoiceClipOwner(ANNOTATOR_CLIP_SCOPE));
  const gatewayAllowed = useGatewayTranscriptionAllowed();
  const latest = useRef({ state, busy });
  latest.current = { state, busy };
  /** Clips whose text is in the notes that are open. */
  const added = useRef<string[]>([]);

  const add = useCallback(
    (clip: VoiceClip, annotationId: string | null) => {
      if (!voiceClips.beginDelivery(clip.id)) return;
      added.current.push(clip.id);
      dispatch(addAnnotatorText(latest.current.state, annotationId, clip.transcript ?? ''));
    },
    [dispatch],
  );

  useEffect(() => {
    if (!visible) return;
    return () => {
      for (const id of added.current.splice(0)) voiceClips.releaseDelivery(id);
    };
  }, [visible, targetIdentity]);

  const imagePrefix = annotatorClipField(targetIdentity);
  const next =
    visible && !busy
      ? clips.find((clip) => clip.stage === 'ready' && clip.field?.startsWith(imagePrefix))
      : undefined;
  useEffect(() => {
    if (next) add(next, next.field?.slice(imagePrefix.length) ?? null);
  }, [add, imagePrefix, next]);

  const deliverSpoken = useCallback(async (send: () => AnnotatorDelivery) => {
    // Sending may close the annotator, which gives its clips back before the answer is here.
    const spoken = [...added.current];
    if ((await send()) !== true) return;
    for (const id of spoken) voiceClips.complete(id);
    added.current = added.current.filter((id) => !spoken.includes(id));
  }, []);
  const cells = useMemo<VoiceClipCells>(
    () => ({
      // One in the notes already shows as their text.
      clips: clips.filter((clip) => clip.stage !== 'sending'),
      gatewayAllowed,
      onDiscard: (clipId) => void voiceClips.discard(clipId),
      onUse: (clipId) => {
        const clip = voiceClips.get(clipId);
        const { state: open, busy: sending } = latest.current;
        if (clip && !sending) add(clip, open.selectedAnnotationId);
      },
    }),
    [add, clips, gatewayAllowed],
  );
  return { cells, deliverSpoken };
}
