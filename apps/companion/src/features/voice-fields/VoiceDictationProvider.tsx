import { type ReactNode, useEffect, useMemo } from 'react';

import { VoiceFieldContext } from '../../components/VoiceTextInput';
import { useVoiceClipOwner } from '../voice-clips/use-voice-clips';
import { voiceClips } from '../voice-clips/voice-clips';

import { discardForgottenFieldClips, VOICE_FIELD_CLIP_SCOPE } from './voice-field-clips';
import { VoiceFieldDictation } from './VoiceFieldDictation';

/** Gives every `VoiceTextInput` below it a microphone. `activeMic` lets one of them record. */
export function VoiceDictationProvider({ children }: { children: ReactNode }) {
  useEffect(() => {
    voiceClips.restore().then(
      () => discardForgottenFieldClips(voiceClips),
      (cause) => console.warn('[voice-fields] Could not read saved recordings:', cause),
    );
  }, []);
  const owner = useVoiceClipOwner(VOICE_FIELD_CLIP_SCOPE);
  const fields = useMemo(
    () => ({
      Field: VoiceFieldDictation,
      forget: (field: string) => voiceClips.forgetField(owner, field),
    }),
    [owner],
  );
  return <VoiceFieldContext.Provider value={fields}>{children}</VoiceFieldContext.Provider>;
}
