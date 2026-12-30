import type {
  ComposerPaste,
  ComposerReplyTarget,
} from '@farmslot/protocol/native-session-models/composer-extras';

import type { CompanionDraftAttachment } from '../../lib/native-attachments';

export type VoiceClipEngine = 'gateway' | 'device';

/** `send`: goes out as a message once transcribed. `draft`: its text joins the composer. */
export type VoiceClipIntent = 'send' | 'draft';

export type VoiceClipStage =
  | 'uploading'
  | 'retrying'
  | 'downloading'
  | 'transcribing'
  /** Transcribed: waits for its conversation to take the text. */
  | 'ready'
  | 'sending'
  | 'failed';

/** Whose recording it is: it is only shown to, and uploaded for, the same gateway and person. */
export interface VoiceClipOwner {
  /** The conversation or terminal pane. */
  scope: string;
  gatewayKey: string;
  /** Null while the connection has not told who is signed in. */
  principalId: string | null;
}

/** What the composer held when the clip was sent: it goes out with it, or back on Discard. */
export interface VoiceClipHeldDraft {
  draft: string;
  pastes: ComposerPaste[];
  reply?: ComposerReplyTarget;
  files: CompanionDraftAttachment[];
}

export interface VoiceClip extends VoiceClipOwner {
  id: string;
  intent: VoiceClipIntent;
  /** The text field it was spoken into, on a screen with several. */
  field: string | null;
  engine: VoiceClipEngine;
  /** The on-device model checked when recording began. */
  modelId: string | null;
  fileUri: string;
  mimeType: string;
  durationMs: number;
  createdAt: number;
  /** The same for every send attempt, so the host never takes the message twice. */
  commandId: string;
  held: VoiceClipHeldDraft | null;
  stage: VoiceClipStage;
  transcript: string | null;
  error: string | null;
  /** On-device transcription failed because its model is not downloaded. */
  modelMissing: boolean;
  downloadProgress: number | null;
  /** Its record could not be written, so it lasts only until the app closes. */
  unsaved: boolean;
}

export function voiceClipOwnedBy(clip: VoiceClipOwner, owner: VoiceClipOwner): boolean {
  return clip.scope === owner.scope && voiceClipSameAccount(clip, owner);
}

export function voiceClipSameAccount(
  clip: Pick<VoiceClipOwner, 'gatewayKey' | 'principalId'>,
  owner: Pick<VoiceClipOwner, 'gatewayKey' | 'principalId'>,
): boolean {
  return (
    clip.gatewayKey === owner.gatewayKey &&
    (clip.principalId === null ||
      owner.principalId === null ||
      clip.principalId === owner.principalId)
  );
}

export function voiceClipInProgress(clip: Pick<VoiceClip, 'stage'>): boolean {
  return clip.stage !== 'failed';
}

/**
 * The clip whose text its conversation takes next: the oldest one that has not failed, once it is
 * transcribed, so messages go out in the order they were spoken.
 */
export function nextVoiceClipToDeliver(clips: readonly VoiceClip[]): VoiceClip | undefined {
  const first = clips.find(voiceClipInProgress);
  return first?.stage === 'ready' ? first : undefined;
}

export function voiceClipStageLabel(clip: VoiceClip): string {
  switch (clip.stage) {
    case 'uploading':
      return 'Uploading…';
    case 'retrying':
      return 'Retrying gateway…';
    case 'downloading':
      return clip.downloadProgress === null
        ? 'Downloading voice model…'
        : `Downloading voice model ${Math.round(clip.downloadProgress * 100)}%`;
    case 'transcribing':
      return clip.engine === 'device' ? 'Transcribing on device…' : 'Transcribing…';
    case 'ready':
      return clip.intent === 'send' ? 'Waiting to send…' : 'Adding to your draft…';
    case 'sending':
      return 'Sending…';
    case 'failed':
      return clip.error ?? 'Voice message failed.';
  }
}
