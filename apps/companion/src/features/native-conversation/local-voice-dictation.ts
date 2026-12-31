import type { StartRecordingErrorCode } from '@siteed/audio-studio';
import type { WaveformPoint } from '@siteed/audio-ui';

import type { VoiceAsrSetupModelStatus } from '../../lib/voice-asr-models';

export type LocalVoiceDictationPhase =
  | 'idle'
  | 'preparing'
  | 'recording'
  /** Stopping the recorder and handing the file over; transcription is the clip's own. */
  | 'saving'
  | 'downloading'
  | 'model_unavailable'
  | 'permission_denied'
  | 'error';

export interface LocalVoiceDictationWaveformPoint {
  amplitude?: number;
  rms?: number;
  dB?: number;
  silent?: boolean;
}

export interface LocalVoiceReadinessInput {
  runtimeReady: boolean | null;
  runtimeMessage?: string | null;
  modelStatus?: VoiceAsrSetupModelStatus | null;
  modelName?: string | null;
  modelMessage?: string | null;
}

export interface LocalVoiceReadiness {
  ready: boolean;
  pending: boolean;
  needsModelSetup: boolean;
  runtimeUnavailable: boolean;
  message: string | null;
}

export interface LocalVoiceMicButtonInput {
  phase: LocalVoiceDictationPhase;
  editable: boolean;
  attachModalOpen: boolean;
  needsModelSetup: boolean;
  runtimeUnavailable: boolean;
  voiceEngineMode?: 'gateway' | 'device';
}

export interface LocalVoiceMicButtonState {
  disabled: boolean;
  active: boolean;
  busy: boolean;
  needsSetup: boolean;
  accessibilityLabel: string;
  accessibilityHint?: string;
}

export const LOCAL_VOICE_DICTATION_BAR_COUNT = 28;
export const DICTATION_TEMP_FILE_PREFIX = 'farmslot-voice-dictation-';

/**
 * Append a dictated transcript into an existing composer draft with smart whitespace:
 * - Empty/whitespace-only transcripts leave the existing draft untouched.
 * - Empty/whitespace-only drafts are replaced cleanly by the trimmed transcript.
 * - Existing drafts ending in whitespace keep their separator (space or newline);
 *   otherwise a single space separates existing text from the dictated phrase.
 */
export function mergeDictatedTranscript(existingDraft: string, transcript: string): string {
  const trimmedTranscript = transcript.trim();
  if (!trimmedTranscript) return existingDraft;
  if (!existingDraft.trim()) return trimmedTranscript;
  if (/\s$/u.test(existingDraft)) {
    return `${existingDraft}${trimmedTranscript}`;
  }
  return `${existingDraft} ${trimmedTranscript}`;
}

/**
 * Format elapsed dictation duration in `M:SS` for the inline recording indicator.
 */
export function formatDictationElapsed(elapsedMs: number): string {
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return '0:00';
  const totalSeconds = Math.floor(elapsedMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

/**
 * Build a uniquely prefixed temp recording filename (without extension) so dictation WAVs
 * in `@siteed/audio-studio`'s native default directory can be swept safely without touching
 * unrelated app files or triggering `@siteed/audio-studio`'s `outputDirectory` leading-slash trim bug.
 */
export function buildDictationTempFilename(nowMs: number, operationId: number): string {
  return `${DICTATION_TEMP_FILE_PREFIX}${Math.max(0, Math.floor(nowMs))}-${Math.max(0, Math.floor(operationId))}`;
}

export const DICTATION_TEMP_FILE_EXTENSIONS = [
  '.wav',
  '.m4a',
  '.aac',
  '.opus',
  '.ogg',
  '.webm',
] as const;

/**
 * Identify abandoned temp dictation audio files created by Companion voice dictation
 * (both on-device PCM WAV and gateway-compressed AAC/M4A/Opus clips).
 */
export function isAbandonedDictationAudioFile(
  filename: string,
  activeBaseFilename?: string | null,
): boolean {
  if (!filename.startsWith(DICTATION_TEMP_FILE_PREFIX)) {
    return false;
  }
  const matchedExt = DICTATION_TEMP_FILE_EXTENSIONS.find((ext) => filename.endsWith(ext));
  if (!matchedExt) {
    return false;
  }
  if (activeBaseFilename && filename === `${activeBaseFilename}${matchedExt}`) {
    return false;
  }
  return true;
}

/**
 * Detect expected "already removed / file not found" errors during temp audio cleanup.
 */
export function isMissingFileError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    const text = String(error ?? '');
    return /enoent|no such file|does not exist|not found/i.test(text);
  }
  const code = 'code' in error ? String((error as { code?: unknown }).code ?? '') : '';
  const message = 'message' in error ? String((error as { message?: unknown }).message ?? '') : '';
  return /enoent/i.test(code) || /enoent|no such file|does not exist|not found/i.test(message);
}

const SILENT_WAVEFORM_POINT: WaveformPoint = { amplitude: 0, silent: true };

/**
 * Loudness of a point as linear RMS. The recorder's `amplitude` is the peak of the segment,
 * about three times higher in speech, which would pin normal speech to the top of the strip.
 */
function waveformPointLevel({ rms, amplitude, dB }: LocalVoiceDictationWaveformPoint): number {
  if (typeof rms === 'number' && Number.isFinite(rms)) return Math.max(0, rms);
  if (typeof amplitude === 'number' && Number.isFinite(amplitude)) return Math.max(0, amplitude);
  if (typeof dB === 'number' && Number.isFinite(dB)) return 10 ** (dB / 20);
  return 0;
}

/**
 * Latest audio-studio analysis points for the inline waveform strip, unscaled: `WaveformPreview`
 * applies the range, curve and sensitivity. Padded with leading silence to `maxBars` points so
 * the wave enters from the right instead of stretching while the first points arrive.
 */
export function buildDictationWaveformBars(
  dataPoints: readonly LocalVoiceDictationWaveformPoint[] | null | undefined,
  maxBars = LOCAL_VOICE_DICTATION_BAR_COUNT,
): WaveformPoint[] {
  const count = Math.max(0, Math.floor(maxBars));
  const latest = count ? (dataPoints ?? []).slice(-count) : [];
  return [
    ...Array.from({ length: count - latest.length }, () => SILENT_WAVEFORM_POINT),
    ...latest.map((point) => ({
      amplitude: waveformPointLevel(point),
      silent: point.silent ?? false,
    })),
  ];
}

/**
 * Evaluate whether the on-device ASR runtime and model are ready for 1-tap dictation.
 */
export function resolveLocalVoiceReadiness(input: LocalVoiceReadinessInput): LocalVoiceReadiness {
  if (input.runtimeReady === false) {
    return {
      ready: false,
      pending: false,
      needsModelSetup: false,
      runtimeUnavailable: true,
      message:
        input.runtimeMessage?.trim() ||
        'On-device voice runtime is unavailable in this build. Rebuild the app or type your message.',
    };
  }
  if (input.runtimeReady === null) {
    return {
      ready: false,
      pending: true,
      needsModelSetup: false,
      runtimeUnavailable: false,
      message: 'Checking on-device voice runtime…',
    };
  }
  if (input.modelStatus && input.modelStatus !== 'ready') {
    const label = input.modelName?.trim() || 'Voice transcription model';
    const fallbackMessage =
      input.modelStatus === 'incomplete'
        ? `${label} is incomplete. Download it again to use on-device dictation.`
        : `${label} is not downloaded yet. Download it to enable on-device dictation.`;
    return {
      ready: false,
      pending: false,
      needsModelSetup: true,
      runtimeUnavailable: false,
      message: input.modelMessage?.trim() || fallbackMessage,
    };
  }
  if (input.modelStatus === 'ready') {
    return {
      ready: true,
      pending: false,
      needsModelSetup: false,
      runtimeUnavailable: false,
      message: null,
    };
  }
  return {
    ready: false,
    pending: true,
    needsModelSetup: false,
    runtimeUnavailable: false,
    message: 'Checking on-device voice model…',
  };
}

/**
 * Decide mic button interaction state and accessibility copy for the native composer.
 */
export function resolveLocalVoiceMicButtonState(
  input: LocalVoiceMicButtonInput,
): LocalVoiceMicButtonState {
  if (input.phase === 'recording') {
    return {
      disabled: false,
      active: true,
      busy: false,
      needsSetup: false,
      accessibilityLabel: 'Stop voice dictation',
      accessibilityHint: 'Stops recording and transcribes it into the message draft',
    };
  }

  if (input.phase === 'preparing' || input.phase === 'saving' || input.phase === 'downloading') {
    return {
      disabled: true,
      active: false,
      busy: true,
      needsSetup: false,
      accessibilityLabel:
        input.phase === 'preparing'
          ? 'Preparing microphone'
          : input.phase === 'downloading'
            ? 'Downloading voice model'
            : 'Saving recording',
    };
  }

  if (!input.editable || input.attachModalOpen) {
    return {
      disabled: true,
      active: false,
      busy: false,
      needsSetup: input.needsModelSetup,
      accessibilityLabel: 'Voice dictation unavailable',
      accessibilityHint: input.attachModalOpen
        ? 'Close attachment picker before dictating'
        : 'Wait until the message input is editable',
    };
  }

  if (input.runtimeUnavailable) {
    return {
      disabled: false,
      active: false,
      busy: false,
      needsSetup: true,
      accessibilityLabel: 'Dictate message (runtime unavailable)',
      accessibilityHint: 'Shows on-device voice runtime status',
    };
  }

  if (input.needsModelSetup) {
    return {
      disabled: false,
      active: false,
      busy: false,
      needsSetup: true,
      accessibilityLabel: 'Dictate message (voice model setup required)',
      accessibilityHint: 'Shows inline download action for the on-device voice model',
    };
  }

  if (input.voiceEngineMode === 'gateway') {
    return {
      disabled: false,
      active: false,
      busy: false,
      needsSetup: false,
      accessibilityLabel: 'Dictate message via gateway',
      accessibilityHint: 'Records compressed speech and transcribes via the paired gateway',
    };
  }

  return {
    disabled: false,
    active: false,
    busy: false,
    needsSetup: false,
    accessibilityLabel: 'Dictate message locally',
    accessibilityHint: 'Records speech and transcribes locally on-device into the composer',
  };
}

/**
 * Whether the active dictation bar should offer the 1-tap "Stop & Send" shortcut.
 */
export function canStopAndSendDictation(input: {
  phase: LocalVoiceDictationPhase;
  canSendInput: boolean;
  hasUploadingAttachments: boolean;
}): boolean {
  return input.phase === 'recording' && input.canSendInput && !input.hasUploadingAttachments;
}

/**
 * Whether the inline dictation status bar should be visible above the composer.
 */
export function shouldShowVoiceDictationBar(
  phase: LocalVoiceDictationPhase,
  statusMessage: string | null,
): boolean {
  return phase !== 'idle' || Boolean(statusMessage?.trim());
}

/**
 * Map a typed `@siteed/audio-studio` v4 `StartRecordingErrorCode` to a clear, user-facing message.
 */
export function formatStartRecordingError(
  code: StartRecordingErrorCode,
  fallbackDetail?: string | null,
): string {
  switch (code) {
    case 'ONGOING_CALL':
      return 'Microphone is unavailable during an active phone call. Try again after the call ends.';
    case 'ALREADY_RECORDING':
      return 'A recording is already in progress. Finish or cancel it before starting dictation.';
    case 'RECORDING_STOPPING':
      return 'The previous recording is still finishing. Wait a moment and try again.';
    case 'FILE_CREATION_FAILED':
      return 'Could not save temporary dictation audio. Check available device storage and try again.';
    case 'PERMISSION_DENIED':
      return 'Microphone permission is required for voice dictation.';
    case 'AUDIO_FOCUS_ERROR':
      return 'Another app is holding the microphone. Pause audio playback or calls and try again.';
    case 'INVALID_SETTINGS':
    case 'INVALID_CONFIG':
    case 'INITIALIZATION_FAILED':
    case 'BUFFER_SIZE_ERROR':
    case 'COMPRESSED_INIT_FAILED':
    case 'COMPRESSED_START_FAILED':
    case 'NOTIFICATION_PERMISSION_DENIED':
    case 'UNEXPECTED_ERROR':
    case 'START_FAILED': {
      const detail = fallbackDetail?.trim();
      return detail ? `Could not start dictation: ${detail}` : 'Could not start dictation.';
    }
  }
}

/**
 * Whether a dictation session currently owns the microphone and must block competing
 * audio recording (such as the multimodal attachment picker).
 */
export function isVoiceDictationActive(phase: LocalVoiceDictationPhase): boolean {
  return phase === 'preparing' || phase === 'recording' || phase === 'saving';
}
