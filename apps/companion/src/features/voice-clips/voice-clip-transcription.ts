import AsyncStorage from '@react-native-async-storage/async-storage';
import { trimAudio } from '@siteed/audio-studio';
import * as FileSystem from 'expo-file-system/legacy';

import type { VoiceTranscriptionProgress } from '@farmslot/protocol/voice';

import {
  downloadVoiceAsrModel,
  getConfiguredSherpaAsrModelId,
  getPreferredVoiceAsrModelId,
  resolveVoiceAsrModelPreference,
  transcribeVoiceInstructionFile,
  VOICE_MODEL_STORAGE_KEY,
} from '../../lib/voice-copilot';
import { useConnectionStore } from '../../store/connection';
import {
  type BinaryUploadResult,
  GatewayUploadTimeoutError,
  normalizeVoiceDictationEngine,
  transcribeAudioViaGateway,
  VOICE_DICTATION_ENGINE_STORAGE_KEY,
} from '../native-conversation/gateway-voice-dictation';

import { NO_SIGN_IN, type VoiceClip, voiceClipMayUpload } from './voice-clip';
import { normalizeFileUri, VOICE_CLIP_WAV_PREFIX } from './voice-clip-records';
import type { VoiceClipStoreDeps } from './voice-clip-store';

/** Longer than the gateway gives its own speech provider (60 s). */
const UPLOAD_TIMEOUT_MS = 90_000;

const LONGEST_CLIP_MS = 60 * 60_000;

export function currentVoiceClipAccount() {
  const { activeProfileId, gatewayUrl, principalId, activeProfileAuthMode } =
    useConnectionStore.getState();
  return {
    gatewayKey: activeProfileId || gatewayUrl,
    principalId: principalId ?? (activeProfileAuthMode === 'none' ? NO_SIGN_IN : null),
  };
}

async function selectedModelId(): Promise<string> {
  return resolveVoiceAsrModelPreference({
    configuredModelId: getConfiguredSherpaAsrModelId(),
    storedModelId: await AsyncStorage.getItem(VOICE_MODEL_STORAGE_KEY),
    currentModelId: getPreferredVoiceAsrModelId(),
  }).modelId;
}

async function uploadClip(
  url: string,
  fileUri: string,
  headers: Record<string, string>,
  onProgress: (progress: VoiceTranscriptionProgress) => void,
  signal: AbortSignal,
): Promise<BinaryUploadResult> {
  const task = FileSystem.createUploadTask(
    url,
    fileUri,
    {
      httpMethod: 'POST',
      uploadType: FileSystem.FileSystemUploadType.BINARY_CONTENT,
      headers,
    },
    ({ totalBytesSent, totalBytesExpectedToSend }) => {
      if (totalBytesExpectedToSend <= 0) onProgress({ stage: 'uploading', fraction: null });
      else if (totalBytesSent >= totalBytesExpectedToSend) onProgress({ stage: 'transcribing' });
      else onProgress({ stage: 'uploading', fraction: totalBytesSent / totalBytesExpectedToSend });
    },
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop: () => void = () => undefined;
  const stopped = new Promise<never>((_, reject) => {
    stop = () => reject(new Error('The upload was cancelled.'));
    signal.addEventListener('abort', stop);
    timer = setTimeout(
      () => reject(new GatewayUploadTimeoutError('The gateway did not answer in time.')),
      UPLOAD_TIMEOUT_MS,
    );
  });
  try {
    if (signal.aborted) throw new Error('The upload was cancelled.');
    const response = await Promise.race([task.uploadAsync(), stopped]);
    if (!response) throw new Error('The upload was cancelled.');
    return { status: response.status, body: response.body };
  } catch (cause) {
    // Ends a request that is still open; one that already failed has nothing left to cancel.
    await task.cancelAsync().catch((failure) => {
      console.warn('[voice-clips] Could not cancel an upload:', failure);
    });
    throw cause;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
}

const refusal = (message: string, retryable = false) => ({
  status: 'error' as const,
  text: '',
  message,
  retryable,
});

/** Why this clip may not leave the device now, checked again before every attempt. */
async function uploadRefusal(clip: VoiceClip) {
  const engine = await AsyncStorage.getItem(VOICE_DICTATION_ENGINE_STORAGE_KEY);
  if (normalizeVoiceDictationEngine(engine) === 'device')
    return refusal('Voice is set to on-device only in Settings. Transcribe this one locally.');
  const account = currentVoiceClipAccount();
  if (voiceClipMayUpload(clip, account)) return null;
  if (clip.gatewayKey !== account.gatewayKey)
    return refusal('Switch back to the gateway this was recorded for, then retry.');
  if (clip.principalId === null || clip.principalId === NO_SIGN_IN)
    return refusal('Recorded before sign-in was confirmed. Transcribe this one locally.');
  // Signing in again takes a moment after a gateway restart.
  if (account.principalId === null) return refusal('Not signed in to the gateway.', true);
  return refusal('This was recorded by another person. Sign in as them to send it.');
}

export const transcribeClipOnGateway: VoiceClipStoreDeps['transcribeOnGateway'] = async (
  clip,
  context,
  onProgress = () => undefined,
  signal = new AbortController().signal,
) => {
  const refused = await uploadRefusal(clip);
  if (refused) return refused;
  const file = await FileSystem.getInfoAsync(clip.fileUri);
  if (!file.exists) return refusal('The recording file is missing from this device.');
  // Read last, right before the request, and for each attempt: a reconnect refreshes the sign-in.
  const connection = useConnectionStore.getState();
  if (!voiceClipMayUpload(clip, currentVoiceClipAccount()))
    return refusal('The gateway or sign-in changed. Retry when it is back.');
  const { transcript: text, ...outcome } = await transcribeAudioViaGateway({
    recording: {
      fileUri: clip.fileUri,
      mimeType: clip.mimeType || undefined,
      size: file.size,
    },
    gatewayWsUrl: connection.gatewayUrl,
    authHeaders: connection.activeProfileHttpAuthHeaders,
    capability: connection.gatewayVoiceStt,
    context,
    uploadBinary: (url, fileUri, headers) => uploadClip(url, fileUri, headers, onProgress, signal),
  });
  return { ...outcome, text };
};

/** Runs `use` with a 16 kHz mono WAV of the clip, the only audio the on-device engines read. */
async function withWavFile<T>(clip: VoiceClip, use: (fileUri: string) => Promise<T>): Promise<T> {
  if (clip.fileUri.toLowerCase().endsWith('.wav')) return use(clip.fileUri);
  const converted = await trimAudio({
    fileUri: clip.fileUri,
    mode: 'single',
    startTimeMs: 0,
    // Past the end, which both platforms clamp: the duration is approximate, or unknown (0) for a
    // recording found after the app closed.
    endTimeMs: clip.durationMs > 0 ? Math.ceil(clip.durationMs) + 1_000 : LONGEST_CLIP_MS,
    outputFileName: `${VOICE_CLIP_WAV_PREFIX}${clip.id}`,
    outputFormat: { format: 'wav', sampleRate: 16_000, channels: 1, bitDepth: 16 },
  });
  const wavUri = normalizeFileUri(converted.uri);
  try {
    return await use(wavUri);
  } finally {
    await FileSystem.deleteAsync(wavUri, { idempotent: true }).catch((cause) => {
      console.warn('[voice-clips] Could not delete a converted recording:', cause);
    });
  }
}

export const transcribeClipOnDevice: VoiceClipStoreDeps['transcribeOnDevice'] = async (
  clip,
  context,
  _onProgress,
  signal,
) => {
  const model = clip.modelId ?? (await selectedModelId());
  return withWavFile(clip, async (fileUri) => {
    const result = await transcribeVoiceInstructionFile(fileUri, model, signal, context);
    return { text: result.transcript, status: result.status, message: result.message };
  });
};

export const downloadSelectedVoiceModel: VoiceClipStoreDeps['downloadModel'] = async (
  onProgress,
) => {
  await downloadVoiceAsrModel(await selectedModelId(), (state) => onProgress(state.progress));
};
