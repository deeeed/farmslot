import { type Dispatch, useEffect, useState } from 'react';

import { mergeDictatedTranscript } from '../../native-conversation/local-voice-dictation';
import { VoiceClipList } from '../../voice-clips/components/VoiceClipList';
import { useVoiceClipOwner, useVoiceClipText } from '../../voice-clips/use-voice-clips';
import {
  type UniversalAnnotatorAction,
  universalAnnotatorOverallNote,
  type UniversalAnnotatorState,
} from '../universal-annotator-state';

/** One scope for every image: a captured image can be gone when its recording is recovered. */
export const ANNOTATOR_CLIP_SCOPE = 'universal-annotator';

export function annotatorClipField(targetIdentity: string, annotationId: string): string {
  return `${targetIdentity}|${annotationId}`;
}

/**
 * Recordings dictated in the annotator that are not text yet. The text joins the comment it was
 * spoken for, or the overall note when that comment is gone.
 */
export function AnnotatorVoiceClips({
  targetIdentity,
  state,
  disabled,
  dispatch,
}: {
  targetIdentity: string;
  state: UniversalAnnotatorState;
  disabled: boolean;
  dispatch: Dispatch<UniversalAnnotatorAction>;
}) {
  // The annotator clears its notes right after it opens; text added before that would be lost.
  const [opened, setOpened] = useState(false);
  useEffect(() => setOpened(true), []);
  const cells = useVoiceClipText(
    useVoiceClipOwner(ANNOTATOR_CLIP_SCOPE),
    opened && !disabled,
    (transcript, clip) => {
      const annotation = state.draft.annotations.find(
        ({ id }) => annotatorClipField(targetIdentity, id) === clip.field,
      );
      dispatch(
        annotation
          ? {
              type: 'update-annotation',
              annotationId: annotation.id,
              patch: { body: mergeDictatedTranscript(annotation.body, transcript) },
            }
          : {
              type: 'set-overall-note',
              body: mergeDictatedTranscript(universalAnnotatorOverallNote(state), transcript),
            },
      );
    },
  );
  return <VoiceClipList {...cells} />;
}
