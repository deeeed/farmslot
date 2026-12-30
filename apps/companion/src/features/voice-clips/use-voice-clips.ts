import AsyncStorage from '@react-native-async-storage/async-storage';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import { useConnectionStore } from '../../store/connection';
import {
  normalizeVoiceDictationEngine,
  subscribeVoiceDictationEngine,
  VOICE_DICTATION_ENGINE_STORAGE_KEY,
} from '../native-conversation/gateway-voice-dictation';

import type { VoiceClipCells } from './components/VoiceClipCell';
import {
  nextVoiceClipToDeliver,
  type VoiceClip,
  voiceClipOwnedBy,
  type VoiceClipOwner,
} from './voice-clip';
import { voiceClips } from './voice-clips';

/** Who a recording made in this conversation or pane belongs to. */
export function useVoiceClipOwner(scope: string): VoiceClipOwner {
  const gatewayKey = useConnectionStore((state) => state.activeProfileId || state.gatewayUrl);
  const principalId = useConnectionStore((state) => state.principalId);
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

/**
 * The recordings of a screen whose dictation only fills text fields. A transcribed one is handed
 * to `onText`, and deleted once that resolves.
 */
export function useVoiceClipText(
  owner: VoiceClipOwner,
  ready: boolean,
  onText: (transcript: string, clip: VoiceClip) => Promise<void> | void,
): VoiceClipCells {
  const clips = useVoiceClips(owner);
  const gatewayAllowed = useGatewayTranscriptionAllowed();
  const onTextRef = useRef(onText);
  onTextRef.current = onText;
  const next = ready ? nextVoiceClipToDeliver(clips) : undefined;
  useEffect(() => {
    if (!next || !voiceClips.beginDelivery(next.id)) return;
    void (async () => {
      try {
        await onTextRef.current(next.transcript ?? '', next);
        voiceClips.complete(next.id);
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        voiceClips.failDelivery(next.id, `Its text could not be saved: ${message}`);
      }
    })();
  }, [next]);
  const onDiscard = useCallback((clipId: string) => void voiceClips.discard(clipId), []);
  return useMemo(() => ({ clips, gatewayAllowed, onDiscard }), [clips, gatewayAllowed, onDiscard]);
}
