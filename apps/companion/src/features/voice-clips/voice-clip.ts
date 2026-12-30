import type {
  ComposerPaste,
  ComposerReplyTarget,
} from '@farmslot/protocol/native-session-models/composer-extras';
import type { VoiceTranscriptionContext } from '@farmslot/protocol/voice';

import type { CompanionDraftAttachment } from '../../lib/native-attachments';

export const VOICE_MESSAGE_SLOT = '\uE000voice-message\uE000';

export type VoiceClipEngine = 'gateway' | 'device';

/** `send`: goes out as a message once transcribed. `draft`: its text joins the composer. */
export type VoiceClipIntent = 'send' | 'draft';

export type VoiceClipStage =
  /** On disk only: names the owner of a recording that is still running. */
  | 'recording'
  | 'uploading'
  | 'retrying'
  | 'downloading'
  | 'transcribing'
  /** Transcribed: waits for its conversation to take the text. */
  | 'ready'
  | 'sending'
  /** The host took it, but the agent has not said it has it. */
  | 'unconfirmed'
  | 'failed';

/** The person of a profile without sign-in, told apart from one who is not known yet. */
export const NO_SIGN_IN = 'no-sign-in';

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
  /**
   * What Co-Pilot wraps around the message, with `VOICE_MESSAGE_SLOT` in its place: the screen the
   * user spoke on, not the one that is open when the message goes out.
   */
  wrapper?: string;
  /** Where the composer was saved, to clear it there once this is saved instead. */
  storageKey?: string;
}

export interface VoiceClip extends VoiceClipOwner {
  id: string;
  intent: VoiceClipIntent;
  /** The text field it was spoken into, on a screen with several. */
  field: string | null;
  /** The saved outboxes a send attempt may have left its command in. */
  outboxKeys: string[];
  /** Its text went into a draft whose save then failed, so the draft may hold it already. */
  textAdded: boolean;
  engine: VoiceClipEngine;
  /** The on-device model checked when recording began. */
  modelId: string | null;
  /** Empty when the recorder failed and only the typed part could be kept. */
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
  /** Of the upload or the model download, from 0 to 1; null while it is not known. */
  progress: number | null;
  /** The names its speaker was likely to say. Absent on clips of older versions. */
  context?: VoiceTranscriptionContext;
  /** Its record could not be written, so it lasts only until the app closes. */
  unsaved: boolean;
}

/**
 * Whether to show a clip to this owner. One recorded before the gateway said who is signed in
 * belongs to the profile; it is shown, but `voiceClipMayUpload` keeps it on this device.
 */
export function voiceClipOwnedBy(clip: VoiceClipOwner, owner: VoiceClipOwner): boolean {
  return (
    clip.scope === owner.scope &&
    clip.gatewayKey === owner.gatewayKey &&
    (clip.principalId === null ||
      clip.principalId === NO_SIGN_IN ||
      clip.principalId === owner.principalId)
  );
}

/** A recording goes only to the gateway and the person it was made for, both known. */
export function voiceClipMayUpload(
  clip: Pick<VoiceClipOwner, 'gatewayKey' | 'principalId'>,
  account: Pick<VoiceClipOwner, 'gatewayKey' | 'principalId'>,
): boolean {
  return (
    clip.gatewayKey === account.gatewayKey &&
    clip.principalId !== null &&
    clip.principalId === account.principalId
  );
}

export function voiceClipHasRecording(clip: Pick<VoiceClip, 'fileUri'>): boolean {
  return clip.fileUri !== '';
}

/** Whether the draft lacks the clip's text. It can hold it already after a failed save. */
export function draftLacksVoiceText(
  clip: Pick<VoiceClip, 'textAdded' | 'transcript'>,
  draft: string,
): boolean {
  return !(clip.textAdded && draft.includes((clip.transcript ?? '').trim()));
}

/** Still moving on its own. */
export function voiceClipInProgress(clip: Pick<VoiceClip, 'stage'>): boolean {
  return clip.stage !== 'failed' && clip.stage !== 'unconfirmed';
}

/**
 * The clip whose text its conversation takes next: the oldest one that has not failed, once it is
 * transcribed, so messages go out in the order they were spoken.
 */
export function nextVoiceClipToDeliver(clips: readonly VoiceClip[]): VoiceClip | undefined {
  const first = clips.find(voiceClipInProgress);
  return first?.stage === 'ready' ? first : undefined;
}

const percent = (label: string, progress: number | null) =>
  progress === null ? `${label}…` : `${label} ${Math.round(progress * 100)}%`;

export function voiceClipStageLabel(clip: VoiceClip): string {
  switch (clip.stage) {
    case 'recording':
      return 'Recording…';
    case 'uploading':
      return percent('Uploading', clip.progress);
    case 'retrying':
      return 'Retrying gateway…';
    case 'downloading':
      return percent('Downloading voice model', clip.progress);
    case 'transcribing':
      return clip.engine === 'device' ? 'Transcribing on device…' : 'Transcribing…';
    case 'ready':
      return clip.intent === 'send' ? 'Waiting to send…' : 'Adding to your draft…';
    case 'sending':
      return 'Sending…';
    case 'unconfirmed':
      return 'Waiting for the agent to take it…';
    case 'failed':
      return clip.error ?? 'Voice message failed.';
  }
}
