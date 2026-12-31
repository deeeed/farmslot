import { type ReactNode, useEffect } from 'react';

import { VoiceFieldContext } from '../../components/VoiceTextInput';
import { voiceClips } from '../voice-clips/voice-clips';

import { discardForgottenFieldClips } from './voice-field-clips';
import { VoiceFieldDictation } from './VoiceFieldDictation';

/** Gives every `VoiceTextInput` below it a microphone. `activeMic` lets one of them record. */
export function VoiceDictationProvider({ children }: { children: ReactNode }) {
  useEffect(() => {
    voiceClips.restore().then(
      () => discardForgottenFieldClips(voiceClips, Date.now()),
      (cause) => console.warn('[voice-fields] Could not read saved recordings:', cause),
    );
  }, []);
  return (
    <VoiceFieldContext.Provider value={VoiceFieldDictation}>{children}</VoiceFieldContext.Provider>
  );
}
