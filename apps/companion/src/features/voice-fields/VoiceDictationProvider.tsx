import { type ReactNode, useEffect } from 'react';

import { VoiceFieldContext } from '../../components/VoiceTextInput';
import { voiceClips } from '../voice-clips/voice-clips';

import { discardForgottenFieldClips, ForgottenFields } from './voice-field-clips';
import { VoiceFieldDictation } from './VoiceFieldDictation';

const forgottenFields = new ForgottenFields(voiceClips, Date.now);
const VOICE_FIELDS = {
  Field: VoiceFieldDictation,
  forget: (field: string) => forgottenFields.forget(field),
};

/** Gives every `VoiceTextInput` below it a microphone. `activeMic` lets one of them record. */
export function VoiceDictationProvider({ children }: { children: ReactNode }) {
  useEffect(() => {
    voiceClips.restore().then(
      () => discardForgottenFieldClips(voiceClips),
      (cause) => console.warn('[voice-fields] Could not read saved recordings:', cause),
    );
  }, []);
  return <VoiceFieldContext.Provider value={VOICE_FIELDS}>{children}</VoiceFieldContext.Provider>;
}
