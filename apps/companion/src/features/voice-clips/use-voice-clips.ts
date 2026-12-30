import AsyncStorage from '@react-native-async-storage/async-storage';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';

import { useConnectionStore } from '../../store/connection';
import {
  normalizeVoiceDictationEngine,
  subscribeVoiceDictationEngine,
  VOICE_DICTATION_ENGINE_STORAGE_KEY,
} from '../native-conversation/gateway-voice-dictation';

import { NO_SIGN_IN, type VoiceClip, voiceClipOwnedBy, type VoiceClipOwner } from './voice-clip';
import { voiceClips } from './voice-clips';

/** Who a recording made in this conversation or pane belongs to. */
export function useVoiceClipOwner(scope: string): VoiceClipOwner {
  const gatewayKey = useConnectionStore((state) => state.activeProfileId || state.gatewayUrl);
  // Before the gateway answers, the person whose saved login this app starts with.
  const principalId = useConnectionStore((state) => {
    if (state.principalId) return state.principalId;
    if (state.activeProfileAuthMode === 'none') return NO_SIGN_IN;
    const start = state.startupWorkspace;
    return start?.profileId && start.profileId === state.activeProfileId ? start.principalId : null;
  });
  return useMemo(() => ({ scope, gatewayKey, principalId }), [scope, gatewayKey, principalId]);
}

/** The undelivered recordings of one owner, oldest first, including those of earlier launches. */
export function useVoiceClips(owner: VoiceClipOwner): readonly VoiceClip[] {
  const clips = useSyncExternalStore(
    voiceClips.subscribe,
    voiceClips.getSnapshot,
    voiceClips.getSnapshot,
  );
  useEffect(() => {
    // The next screen that shows clips tries the read again.
    void voiceClips.restore().catch((cause) => {
      console.warn('[voice-clips] Could not read saved recordings:', cause);
    });
  }, []);
  return useMemo(() => clips.filter((clip) => voiceClipOwnedBy(clip, owner)), [clips, owner]);
}

/**
 * Whether a recording may go to the gateway. False until the saved choice is read, and when it is
 * on-device only.
 */
export function useGatewayTranscriptionAllowed(): boolean {
  const [allowed, setAllowed] = useState(false);
  useEffect(() => {
    let active = true;
    const apply = (engine: string | null) => {
      if (active) setAllowed(normalizeVoiceDictationEngine(engine) !== 'device');
    };
    AsyncStorage.getItem(VOICE_DICTATION_ENGINE_STORAGE_KEY).then(apply, (cause) => {
      console.warn('[voice-clips] Could not read the voice engine choice:', cause);
    });
    const unsubscribe = subscribeVoiceDictationEngine(apply);
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);
  return allowed;
}
