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

const KEEP_MS = 7 * 24 * 60 * 60_000;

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
 * Deletes the recordings no field will ask for, when none is on screen yet: those of unnamed fields,
 * and those a week old. A card that was answered or a gate that was closed never shows its field
 * again, and nothing else lists them.
 */
export function discardForgottenFieldClips(
  store: Pick<VoiceClipStore, 'getSnapshot' | 'discard'>,
  now: number,
): void {
  for (const clip of store.getSnapshot()) {
    if (clip.scope !== VOICE_FIELD_CLIP_SCOPE) continue;
    if (clip.field?.startsWith(UNNAMED_PREFIX) || now - clip.createdAt > KEEP_MS)
      store.discard(clip.id);
  }
}
