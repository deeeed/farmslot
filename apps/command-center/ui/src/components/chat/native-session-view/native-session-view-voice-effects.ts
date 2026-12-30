// Dictation in a conversation: recordings go to the clip store, and their text joins the draft.
import { voiceContextForConversation } from '@farmslot/protocol/voice';

import { getState } from '../../../state.js';
import { safeLsSet } from '../../../utils/storage.js';
import { voiceClips } from '../voice/voice-clips.js';
import type { VoiceEngine } from '../voice/voice-engine.js';
import { mergeDictatedText, type VoiceDictationTarget } from '../voice-dictation-controller.js';

import type { NativeSessionViewState } from './native-session-view-state.js';

/** The draft a recording joins, by its storage key: that names the account and conversation too. */
export function voiceClipScope(
  host: NativeSessionViewState,
  target: VoiceDictationTarget = host.selectedId && !host.creating ? 'draft' : 'new-prompt',
): string {
  return target === 'new-prompt'
    ? host.key('new-prompt')
    : host.sessionKey(`draft:${host.selectedId}`);
}

export function startVoiceDictation(
  host: NativeSessionViewState,
  target: VoiceDictationTarget,
  engine: VoiceEngine,
): void {
  // Read now: the view can show another conversation by the time the recording ends.
  const owner = { scope: voiceClipScope(host, target), account: host.storageScope };
  const context = voiceContextForConversation(
    target === 'draft' ? host.session : undefined,
    getState().fleet?.slots,
  );
  void host.voiceDictation.start(engine, target, (recording) => {
    voiceClips.add({ ...recording, ...owner, context });
  });
}

/** Puts the texts that are ready into the draft on screen. Typing meanwhile is kept. */
export function deliverVoiceClips(host: NativeSessionViewState): void {
  // Before it connects the view does not know whose drafts these are.
  if (!host.storageScope) return;
  const scope = voiceClipScope(host);
  voiceClips.deliver(scope, (text, unsaved) => {
    const draft = mergeDictatedText(composerText(host), text);
    if (!safeLsSet(scope, draft) && !unsaved) return false;
    if (host.selectedId && !host.creating) host.draft = draft;
    else host.prompt = draft;
    return true;
  });
}

const composerText = (host: NativeSessionViewState): string =>
  host.selectedId && !host.creating ? host.draft : host.prompt;

/** The view shows this composer from now on. */
export function openVoiceClips(host: NativeSessionViewState): void {
  host.voiceClipsShown?.abort();
  if (!host.storageScope) return;
  host.voiceClipsShown = new AbortController();
  deliverVoiceClips(host);
  void voiceClips.restore(voiceClipScope(host), host.voiceClipsShown.signal);
}

export function followVoiceClips(host: NativeSessionViewState): () => void {
  const show = () => {
    host.voiceClips = voiceClips.snapshot;
    deliverVoiceClips(host);
  };
  const stop = voiceClips.subscribe(show);
  show();
  openVoiceClips(host);
  return () => {
    stop();
    host.voiceClipsShown?.abort();
  };
}
