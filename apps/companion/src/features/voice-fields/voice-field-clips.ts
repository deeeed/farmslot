import type { VoiceClip } from '../voice-clips/voice-clip';
import type { VoiceClipStore } from '../voice-clips/voice-clip-store';

/** One scope for every dictated field: `VoiceClip.field` tells them apart. */
export const VOICE_FIELD_CLIP_SCOPE = 'voice-field';

/** Names a field that nothing else names. It is never shown again under this name. */
export function unnamedField(): string {
  unnamed += 1;
  return `${UNNAMED_PREFIX}${Date.now()}-${unnamed}`;
}

const UNNAMED_PREFIX = 'unnamed:';
let unnamed = 0;

/** Hands a transcribed clip to its field. False when another view of that field has taken it. */
export function deliverFieldClip(
  store: Pick<VoiceClipStore, 'beginDelivery' | 'complete'>,
  clip: Pick<VoiceClip, 'id' | 'transcript'>,
  insert: (transcript: string) => void,
): boolean {
  if (!store.beginDelivery(clip.id)) return false;
  insert(clip.transcript ?? '');
  store.complete(clip.id);
  return true;
}

/**
 * Deletes the recordings of unnamed fields when none is on screen yet. They were for a form that
 * drops its text when it closes, such as a new chat, so nothing can ask for them again.
 */
export function discardForgottenFieldClips(
  store: Pick<VoiceClipStore, 'getSnapshot' | 'discard'>,
): void {
  for (const clip of store.getSnapshot()) {
    if (clip.scope !== VOICE_FIELD_CLIP_SCOPE) continue;
    if (clip.field?.startsWith(UNNAMED_PREFIX)) store.discard(clip.id);
  }
}
