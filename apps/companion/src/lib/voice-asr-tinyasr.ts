import TinyAsr, {
  isTinyAsrAvailable,
  TINYASR_MODEL_PACKS,
  TINYASR_VAD_FILE,
  type TinyAsrModel,
  type TinyAsrModelFile,
  type TinyAsrModelPack,
} from '@siteed/tinyasr.rn';
import * as FileSystem from 'expo-file-system/legacy';

import type { TinyVoiceAsrModel } from './voice-asr-models';
import { runSerializedVoiceAsr } from './voice-asr-queue';

interface TinyAsrFiles {
  recognizer: TinyAsrModelPack;
  vad: TinyAsrModelFile;
}

export interface TinyAsrInstallHandlers {
  onProgress: (progress: number) => void;
  onUnpacking: () => void;
}

export function getTinyAsrFiles(model: TinyVoiceAsrModel): TinyAsrFiles {
  const recognizer = TINYASR_MODEL_PACKS.find((pack) => pack.id === model.packId);
  if (!recognizer) throw new Error(`TinyASR has no model pack '${model.packId}'.`);
  return { recognizer, vad: TINYASR_VAD_FILE };
}

export function getTinyAsrModelDir(model: TinyVoiceAsrModel): string {
  if (!FileSystem.documentDirectory) throw new Error('This device has no document directory.');
  return `${FileSystem.documentDirectory}tinyasr/${model.packId}`;
}

function unpackedName(file: TinyAsrModelFile): string {
  return file.fileName.replace(/\.gz$/, '');
}

/**
 * Throws unless the native library loads and can read the model. An over-the-air update can bring a
 * model that is too new for the installed app.
 */
export async function assertTinyAsrRuntime(model: TinyVoiceAsrModel): Promise<string> {
  if (!isTinyAsrAvailable()) throw new Error('the native module is not in this build');
  const { engineVersion } = await TinyAsr.getEngineInfo();
  const { minEngineVersion } = getTinyAsrFiles(model).recognizer;
  if (engineVersion < minEngineVersion) {
    throw new Error(
      `${model.name} needs engine ${minEngineVersion}, and this build has engine ${engineVersion}`,
    );
  }
  return `engine ${engineVersion}`;
}

export async function isTinyAsrModelDownloaded(model: TinyVoiceAsrModel): Promise<boolean> {
  return (await FileSystem.getInfoAsync(getTinyAsrModelDir(model))).exists;
}

export async function getMissingTinyAsrFiles(model: TinyVoiceAsrModel): Promise<string[]> {
  const modelDir = getTinyAsrModelDir(model);
  const missing: string[] = [];
  for (const file of Object.values(getTinyAsrFiles(model))) {
    const name = unpackedName(file);
    const info = await FileSystem.getInfoAsync(`${modelDir}/${name}`);
    if (!info.exists || info.size !== file.unpackedBytes) missing.push(name);
  }
  return missing;
}

/** Loads the unpacked files, or the packed ones, which the engine unpacks beside them. */
function loadTinyAsrModel(
  model: TinyVoiceAsrModel,
  nameOf: (file: TinyAsrModelFile) => string,
): Promise<TinyAsrModel> {
  const modelDir = getTinyAsrModelDir(model);
  const { recognizer, vad } = getTinyAsrFiles(model);
  return TinyAsr.loadModel({
    model: `${modelDir}/${nameOf(recognizer)}`,
    vad: `${modelDir}/${nameOf(vad)}`,
  });
}

/**
 * Downloads the pinned model files and loads them once, so a model is only reported ready after
 * the engine has unpacked and read it. A failed install leaves nothing behind. Another screen may
 * have installed the model already, and a retry must not delete files that work.
 */
export async function installTinyAsrModel(
  model: TinyVoiceAsrModel,
  { onProgress, onUnpacking }: TinyAsrInstallHandlers,
): Promise<void> {
  if ((await getMissingTinyAsrFiles(model)).length === 0) return;
  await assertTinyAsrRuntime(model);
  const modelDir = getTinyAsrModelDir(model);
  const files = Object.values(getTinyAsrFiles(model));
  const totalBytes = files.reduce((total, file) => total + file.packedBytes, 0);
  await deleteTinyAsrModel(model);
  try {
    await FileSystem.makeDirectoryAsync(modelDir, { intermediates: true });
    let finishedBytes = 0;
    for (const file of files) {
      const target = `${modelDir}/${file.fileName}`;
      const result = await FileSystem.createDownloadResumable(
        file.url,
        target,
        {},
        ({ totalBytesWritten }) => onProgress((finishedBytes + totalBytesWritten) / totalBytes),
      ).downloadAsync();
      if (result?.status !== 200) {
        throw new Error(`Downloading ${file.fileName} failed (HTTP ${result?.status ?? 'none'}).`);
      }
      const info = await FileSystem.getInfoAsync(target);
      if (!info.exists || info.size !== file.packedBytes) {
        throw new Error(`Downloading ${file.fileName} stopped early.`);
      }
      finishedBytes += file.packedBytes;
    }
    onUnpacking();
    await runSerializedVoiceAsr(async () => {
      const loaded = await loadTinyAsrModel(model, (file) => file.fileName);
      await loaded.unload();
    });
    for (const file of files) {
      await FileSystem.deleteAsync(`${modelDir}/${file.fileName}`, { idempotent: true });
    }
  } catch (error) {
    await deleteTinyAsrModel(model);
    throw error;
  }
}

/** Waits for a running transcription, which reads these files. */
export async function deleteTinyAsrModel(model: TinyVoiceAsrModel): Promise<void> {
  await runSerializedVoiceAsr(() =>
    FileSystem.deleteAsync(getTinyAsrModelDir(model), { idempotent: true }),
  );
}

export async function transcribeTinyAsrFile(
  model: TinyVoiceAsrModel,
  fileUri: string,
  signal?: AbortSignal,
): Promise<string> {
  const loaded = await loadTinyAsrModel(model, unpackedName);
  try {
    const { text } = await loaded.transcribeFile(fileUri, {
      language: model.language,
      signal,
    });
    return text;
  } finally {
    await loaded.unload();
  }
}
