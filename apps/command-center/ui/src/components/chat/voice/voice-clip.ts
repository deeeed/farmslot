// A dictated recording from the moment it stops until its text is in the composer.
import type { VoiceTranscriptionContext } from '@farmslot/protocol/voice';

import type { VoiceEngineId } from './voice-engine.js';

export type VoiceClipStage =
  | 'uploading'
  | 'retrying'
  | 'transcribing'
  | 'downloading'
  /** Transcribed: waits for its composer to take the text. */
  | 'ready'
  | 'failed';

/** Where a recording belongs: it is shown in, and sent for, that composer and account alone. */
export interface VoiceClipOwner {
  /** The storage key of the draft its text joins. */
  scope: string;
  /** The gateway and person it was spoken for. */
  account: string;
}

/** What is kept in the browser until the clip is delivered or discarded. */
export interface VoiceClipRecord extends VoiceClipOwner {
  id: string;
  audio: Blob;
  durationMs: number;
  /** The device it was recorded with, when the browser named it. */
  microphone?: string;
  createdAt: number;
  context: VoiceTranscriptionContext;
  transcript: string | null;
  error: string | null;
}

export interface VoiceClip extends VoiceClipRecord {
  engine: VoiceEngineId;
  stage: VoiceClipStage;
  /** Of the upload or the model download, from 0 to 1; null while it is not known. */
  progress: number | null;
  /** What the engine has recognized so far. */
  partial: string;
  /** Not in the browser's storage, so it lasts only as long as this page. */
  unsaved: boolean;
  /** Its text joins the draft although this browser cannot save that. */
  addUnsaved: boolean;
}

const percent = (label: string, progress: number | null) =>
  progress === null ? `${label}…` : `${label} ${Math.round(progress * 100)}%`;

export function voiceClipStageLabel(clip: VoiceClip): string {
  switch (clip.stage) {
    case 'uploading':
      return percent('Uploading', clip.progress);
    case 'retrying':
      return 'Gateway unreachable, retrying…';
    case 'downloading':
      return percent('Downloading voice model', clip.progress);
    case 'transcribing':
      return clip.engine === 'local' ? 'Transcribing on this device…' : 'Transcribing…';
    case 'ready':
      return 'Adding to your message…';
    case 'failed':
      return clip.error ?? 'Voice transcription failed.';
  }
}
