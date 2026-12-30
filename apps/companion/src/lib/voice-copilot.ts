import type { AudioRecording } from '@siteed/audio-studio';
import SherpaOnnx, { ASR } from '@siteed/sherpa-onnx.rn';
import Constants from 'expo-constants';
import * as FileSystem from 'expo-file-system/legacy';

import {
  DEFAULT_SHERPA_VOICE_ASR_MODEL_ID,
  DEFAULT_VOICE_ASR_MODEL_ID,
  formatVoiceAsrModelSize,
  getVoiceAsrArchiveFileName,
  getVoiceAsrMinimumFreeBytes,
  getVoiceAsrModel,
  getVoiceAsrModelIdFromDirectory,
  getVoiceAsrRequiredRelativePaths,
  isVoiceAsrModelId,
  type SherpaVoiceAsrModel,
  type VoiceAsrModel,
  type VoiceAsrModelSource,
  type VoiceAsrSmokeTestResult,
  voiceAsrTranscriptMatchesExpected,
} from './voice-asr-models';
import { runSerializedVoiceAsr } from './voice-asr-queue';
import {
  assertTinyAsrRuntime,
  deleteTinyAsrModel,
  getMissingTinyAsrFiles,
  getTinyAsrModelDir,
  installTinyAsrModel,
  isTinyAsrModelDownloaded,
  transcribeTinyAsrFile,
} from './voice-asr-tinyasr';

export {
  DEFAULT_VOICE_ASR_MODEL_ID,
  formatVoiceAsrModelSize,
  formatVoiceAsrSmokeTestResult,
  getDefaultVoiceAsrModel,
  getStoredVoiceAsrModelPreference,
  getVoiceAsrArchiveFileName,
  getVoiceAsrMinimumFreeBytes,
  getVoiceAsrModel,
  getVoiceAsrModelBadge,
  getVoiceAsrModelIdFromDirectory,
  getVoiceAsrModelSourceLabel,
  getVoiceAsrRequiredRelativePaths,
  getVoiceAsrSetupAction,
  getVoiceAsrStorageRequirementLabel,
  isVoiceAsrModelId,
  resolveVoiceAsrModelPreference,
  VOICE_ASR_MODELS,
  type VoiceAsrModel,
  type VoiceAsrModelSource,
  type VoiceAsrSmokeTestResult,
  voiceAsrTranscriptMatchesExpected,
} from './voice-asr-models';

export const VOICE_MODEL_STORAGE_KEY = '@farmslot:voiceCopilot:selectedAsrModel';
export const VOICE_ASR_TEST_CLIP_TEXT = 'Please report current status.';

export type VoiceCopilotStatus =
  | 'idle'
  | 'recording'
  | 'transcribing'
  | 'model_unavailable'
  | 'transcript_ready'
  | 'error';

export interface VoiceTranscriptResult {
  status: Exclude<VoiceCopilotStatus, 'idle' | 'recording' | 'transcribing'>;
  transcript: string;
  confidence: number | null;
  recordingUri: string | null;
  message: string;
}

export type VoiceAsrModelStatus =
  | 'not_downloaded'
  | 'downloading'
  | 'extracting'
  | 'incomplete'
  | 'ready';

export interface VoiceAsrModelState {
  model: VoiceAsrModel;
  status: VoiceAsrModelStatus;
  source: VoiceAsrModelSource;
  progress: number | null;
  modelDir: string | null;
  message: string;
  missingFiles?: string[];
}

export interface VoiceCopilotRuntimeState {
  available: boolean;
  message: string;
}

type ExpoExtra = {
  sherpaAsrModelId?: string;
  sherpaAsrModelDir?: string;
};

export function getSherpaAsrModelDir(): string | null {
  const extra = Constants.expoConfig?.extra as ExpoExtra | undefined;
  const modelDir = extra?.sherpaAsrModelDir?.trim();
  return modelDir ? modelDir : null;
}

export function getConfiguredSherpaAsrModelId(): string | null {
  const extra = Constants.expoConfig?.extra as ExpoExtra | undefined;
  const configuredModelId = extra?.sherpaAsrModelId?.trim();
  if (isVoiceAsrModelId(configuredModelId)) return configuredModelId;
  return getVoiceAsrModelIdFromDirectory(getSherpaAsrModelDir());
}

export function getPreferredVoiceAsrModelId(modelId?: string | null): string {
  const requestedModelId = modelId?.trim();
  if (requestedModelId) return requestedModelId;
  return (
    getConfiguredSherpaAsrModelId() ??
    (getSherpaAsrModelDir() ? DEFAULT_SHERPA_VOICE_ASR_MODEL_ID : DEFAULT_VOICE_ASR_MODEL_ID)
  );
}

export function getVoiceCopilotAvailability(): { available: boolean; message: string } {
  const modelDir = getSherpaAsrModelDir();
  if (!modelDir) {
    return {
      available: true,
      message:
        'On-device transcription is available after downloading a model. Manual transcript entry remains available.',
    };
  }
  return {
    available: true,
    message: `Local Sherpa ASR model configured at ${modelDir}.`,
  };
}

/** Whether the native engine behind a model is in this build and loads. */
export async function getVoiceCopilotRuntimeState(
  modelId?: string | null,
): Promise<VoiceCopilotRuntimeState> {
  const { engine } = getVoiceAsrModel(getPreferredVoiceAsrModelId(modelId));
  const label = engine === 'tinyasr' ? 'TinyASR' : 'Sherpa';
  try {
    const detail =
      engine === 'tinyasr' ? await assertTinyAsrRuntime() : await assertSherpaRuntime();
    return {
      available: true,
      message: detail
        ? `${label} native runtime ready: ${detail}.`
        : `${label} native runtime ready.`,
    };
  } catch (error) {
    return {
      available: false,
      message: `${label} native runtime is unavailable: ${getErrorMessage(error)}. Rebuild the development app before using on-device ASR.`,
    };
  }
}

async function assertSherpaRuntime(): Promise<string> {
  const result = await SherpaOnnx.validateLibraryLoaded();
  if (!result.loaded) throw new Error(result.status);
  return result.status;
}

export async function getVoiceAsrModelState(modelId?: string | null): Promise<VoiceAsrModelState> {
  const model = getVoiceAsrModel(getPreferredVoiceAsrModelId(modelId));
  const configuredModelDir = getSherpaAsrModelDir();
  if (model.engine === 'sherpa' && configuredModelDir) {
    const missingFiles = await getMissingVoiceAsrModelFiles(model, configuredModelDir);
    if (missingFiles.length > 0) {
      return {
        model,
        status: 'incomplete',
        source: 'configured',
        progress: null,
        modelDir: null,
        missingFiles,
        message: `Configured ${model.name} directory is incomplete. Missing ${missingFiles
          .slice(0, 3)
          .join(', ')}${
          missingFiles.length > 3 ? ` and ${missingFiles.length - 3} more` : ''
        }. Fix EXPO_PUBLIC_SHERPA_ASR_MODEL_DIR or rebuild before using on-device transcription.`,
      };
    }
    return {
      model,
      status: 'ready',
      source: 'configured',
      progress: 1,
      modelDir: configuredModelDir,
      message: `${model.name} is ready from configured model directory.`,
    };
  }
  return getManagedVoiceAsrModelState(model);
}

async function getSherpaModelDir(model: SherpaVoiceAsrModel): Promise<string> {
  return `${await SherpaOnnx.Archive.getModelPath('asr', model.id)}/${model.archiveRoot}`;
}

async function getManagedVoiceAsrModelState(model: VoiceAsrModel): Promise<VoiceAsrModelState> {
  const downloaded =
    model.engine === 'tinyasr'
      ? await isTinyAsrModelDownloaded(model)
      : await SherpaOnnx.Archive.isModelDownloaded('asr', model.id);
  if (!downloaded) {
    return {
      model,
      status: 'not_downloaded',
      source: 'managed',
      progress: null,
      modelDir: null,
      message: `${model.name} is not downloaded (${formatVoiceAsrModelSize(model.compressedSizeBytes)} compressed).`,
    };
  }
  const modelDir =
    model.engine === 'tinyasr' ? getTinyAsrModelDir(model) : await getSherpaModelDir(model);
  const missingFiles =
    model.engine === 'tinyasr'
      ? await getMissingTinyAsrFiles(model)
      : await getMissingVoiceAsrModelFiles(model, modelDir);
  if (missingFiles.length > 0) {
    return {
      model,
      status: 'incomplete',
      source: 'managed',
      progress: null,
      modelDir: null,
      missingFiles,
      message: `${model.name} is incomplete. Missing ${missingFiles.slice(0, 3).join(', ')}${
        missingFiles.length > 3 ? ` and ${missingFiles.length - 3} more` : ''
      }. Download again before using on-device transcription.`,
    };
  }
  return {
    model,
    status: 'ready',
    source: 'managed',
    progress: 1,
    modelDir,
    message: `${model.name} is ready for on-device transcription.`,
  };
}

interface ActiveVoiceModelDownload {
  promise: Promise<VoiceAsrModelState>;
  listeners: Set<(state: VoiceAsrModelState) => void>;
  getLastState: () => VoiceAsrModelState | null;
}

const activeVoiceModelDownloads = new Map<string, ActiveVoiceModelDownload>();

interface VoiceModelInstallHandlers {
  onProgress: (progress: number) => void;
  onUnpacking: () => void;
}

/** Resolves with a warning when the model is usable but its archive could not be removed. */
async function installSherpaModel(
  model: SherpaVoiceAsrModel,
  { onProgress, onUnpacking }: VoiceModelInstallHandlers,
): Promise<string | null> {
  const archivePath = await SherpaOnnx.Archive.downloadModel(
    'asr',
    getVoiceAsrArchiveFileName(model),
    model.url,
    onProgress,
  );
  const modelBaseDir = await SherpaOnnx.Archive.getModelPath('asr', model.id);
  onUnpacking();
  const extraction = await SherpaOnnx.Archive.extractTarBz2(archivePath, modelBaseDir);
  if (!extraction.success) {
    throw new Error(extraction.message || `Failed to extract ${model.name}.`);
  }
  try {
    await FileSystem.deleteAsync(archivePath, { idempotent: true });
    return null;
  } catch (error) {
    return ` Extracted model is usable, but archive cleanup failed: ${getErrorMessage(error)}`;
  }
}

export async function downloadVoiceAsrModel(
  modelId?: string | null,
  onState?: (state: VoiceAsrModelState) => void,
): Promise<VoiceAsrModelState> {
  const model = getVoiceAsrModel(getPreferredVoiceAsrModelId(modelId));
  const existing = activeVoiceModelDownloads.get(model.id);
  if (existing) {
    if (onState) {
      existing.listeners.add(onState);
      const last = existing.getLastState();
      if (last) onState(last);
    }
    try {
      return await existing.promise;
    } finally {
      if (onState) existing.listeners.delete(onState);
    }
  }

  const listeners = new Set<(state: VoiceAsrModelState) => void>(onState ? [onState] : []);
  let lastState: VoiceAsrModelState | null = null;
  const emitState = (next: VoiceAsrModelState) => {
    lastState = next;
    for (const listener of listeners) {
      listener(next);
    }
  };

  const runDownload = async (): Promise<VoiceAsrModelState> => {
    const freeDiskBytes = await FileSystem.getFreeDiskStorageAsync();
    const requiredFreeBytes = getVoiceAsrMinimumFreeBytes(model);
    if (freeDiskBytes < requiredFreeBytes) {
      throw new Error(
        `Not enough free storage for ${model.name}. Need at least ${formatVoiceAsrModelSize(
          requiredFreeBytes,
        )} free before download/extraction; device reports ${formatVoiceAsrModelSize(freeDiskBytes)} free.`,
      );
    }
    const emitDownloading = (progress: number, message: string) =>
      emitState({
        model,
        status: 'downloading',
        source: 'managed',
        progress,
        modelDir: null,
        message,
      });
    emitDownloading(0, `Downloading ${model.name}…`);
    const handlers: VoiceModelInstallHandlers = {
      onProgress: (progress) =>
        emitDownloading(progress, `Downloading ${model.name}: ${Math.round(progress * 100)}%`),
      onUnpacking: () =>
        emitState({
          model,
          status: 'extracting',
          source: 'managed',
          progress: 1,
          modelDir: null,
          message: `Extracting ${model.name}…`,
        }),
    };
    let cleanupWarning: string | null = null;
    if (model.engine === 'tinyasr') await installTinyAsrModel(model, handlers);
    else cleanupWarning = await installSherpaModel(model, handlers);
    const state = await getManagedVoiceAsrModelState(model);
    return cleanupWarning ? { ...state, message: `${state.message}${cleanupWarning}` } : state;
  };

  const promise = runDownload().finally(() => {
    activeVoiceModelDownloads.delete(model.id);
    listeners.clear();
  });
  activeVoiceModelDownloads.set(model.id, {
    promise,
    listeners,
    getLastState: () => lastState,
  });
  return promise;
}

export async function resetVoiceAsrModel(modelId?: string | null): Promise<VoiceAsrModelState> {
  const model = getVoiceAsrModel(getPreferredVoiceAsrModelId(modelId));
  if (model.engine === 'tinyasr') {
    await deleteTinyAsrModel(model);
  } else {
    await SherpaOnnx.Archive.deleteModel('asr', model.id);
    await SherpaOnnx.Archive.deleteModel('asr', getVoiceAsrArchiveFileName(model));
  }
  return getManagedVoiceAsrModelState(model);
}

export async function transcribeVoiceInstruction(
  recording: AudioRecording | null,
  modelId?: string | null,
): Promise<VoiceTranscriptResult> {
  if (!recording) {
    return {
      status: 'error',
      transcript: '',
      confidence: null,
      recordingUri: null,
      message: 'Recording stopped without producing an audio file.',
    };
  }
  return transcribeVoiceInstructionFile(recording.fileUri, modelId);
}

export async function smokeTestVoiceAsrModelFile(
  fileUri: string,
  modelId?: string | null,
): Promise<VoiceAsrSmokeTestResult> {
  const result = await transcribeVoiceInstructionFile(fileUri, modelId);
  if (result.status !== 'transcript_ready') {
    throw new Error(result.message);
  }
  if (!voiceAsrTranscriptMatchesExpected(result.transcript, VOICE_ASR_TEST_CLIP_TEXT)) {
    throw new Error(
      `ASR smoke test mismatch: heard “${result.transcript}”; expected “${VOICE_ASR_TEST_CLIP_TEXT}”.`,
    );
  }
  return { transcript: result.transcript, expectedText: VOICE_ASR_TEST_CLIP_TEXT };
}

async function transcribeSherpaFile(
  model: SherpaVoiceAsrModel,
  modelDir: string,
  fileUri: string,
): Promise<string> {
  let transcriptionError: unknown = null;
  let transcript = '';
  try {
    const init = await ASR.initialize({ ...model.asrConfig, modelDir });
    if (!init.success) {
      throw new Error(init.error || `Failed to initialize ${model.name}.`);
    }
    const result = await ASR.recognizeFromFile(fileUri);
    if (!result.success) throw new Error(result.error || `${model.name} failed.`);
    transcript = result.text ?? '';
  } catch (error) {
    transcriptionError = error;
  }
  try {
    await ASR.release();
  } catch (releaseError) {
    const cause = transcriptionError ? `${getErrorMessage(transcriptionError)} ` : '';
    throw new Error(`${cause}Release failed: ${getErrorMessage(releaseError)}`, {
      cause: transcriptionError ?? releaseError,
    });
  }
  if (transcriptionError) throw transcriptionError;
  return transcript;
}

/** `signal` drops a transcription that has not started, and stops one TinyASR is running. */
export async function transcribeVoiceInstructionFile(
  fileUri: string,
  modelId?: string | null,
  signal?: AbortSignal,
): Promise<VoiceTranscriptResult> {
  const { model, modelDir, message } = await getVoiceAsrModelState(modelId);
  if (!modelDir) {
    return {
      status: 'model_unavailable',
      transcript: '',
      confidence: null,
      recordingUri: fileUri,
      message,
    };
  }
  try {
    const text = await runSerializedVoiceAsr(async () => {
      if (signal?.aborted) throw new Error('The transcription was cancelled.');
      return model.engine === 'tinyasr'
        ? transcribeTinyAsrFile(model, fileUri, signal)
        : transcribeSherpaFile(model, modelDir, fileUri);
    });
    const transcript = text.trim();
    if (!transcript) throw new Error(`${model.name} returned no transcript.`);
    return {
      status: 'transcript_ready',
      transcript,
      confidence: null,
      recordingUri: fileUri,
      message: `Transcribed locally with ${model.name}. Review and format before sending.`,
    };
  } catch (error) {
    return {
      status: 'error',
      transcript: '',
      confidence: null,
      recordingUri: fileUri,
      message: `Transcription failed: ${getErrorMessage(error)}`,
    };
  }
}

async function getMissingVoiceAsrModelFiles(
  model: SherpaVoiceAsrModel,
  modelDir: string,
): Promise<string[]> {
  const missingFiles: string[] = [];
  for (const relativePath of getVoiceAsrRequiredRelativePaths(model)) {
    const fileInfo = await FileSystem.getInfoAsync(`${modelDir}/${relativePath}`);
    if (!fileInfo.exists) missingFiles.push(relativePath);
  }
  return missingFiles;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
