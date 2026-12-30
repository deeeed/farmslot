// The TinyASR engine. Import it only with `import()`: it brings the worker source along.
import TinyAsr, { configureTinyAsrWeb, TinyAsrError } from '@siteed/tinyasr.rn';

import { localVoiceModel } from './tinyasr-model.js';

declare const __FARMSLOT_TINYASR_WASM_DIR__: string;

/** What Vite writes in place of `import.meta.env`. */
interface BuildMeta extends ImportMeta {
  env: { BASE_URL: string };
}

configureTinyAsrWeb({
  wasmBasePath: `${(import.meta as BuildMeta).env.BASE_URL}${__FARMSLOT_TINYASR_WASM_DIR__}/`,
});

export interface OnDeviceTranscription {
  text: string;
  /** Reading, checking, unpacking and loading the model. */
  loadMs: number;
  audioMs: number;
  processingMs: number;
}

/**
 * Loads the model, reads `audio` or the address it names, transcribes and unloads it, so its memory is only held while it is used. The
 * worker stops an aborted transcription; an abort while loading takes effect once that ends.
 */
export async function transcribeOnDevice(
  audio: Blob | string,
  signal?: AbortSignal,
): Promise<OnDeviceTranscription> {
  const started = performance.now();
  const files = await localVoiceModel.read();
  signal?.throwIfAborted();
  try {
    const model = await TinyAsr.loadModel(files);
    const loadMs = performance.now() - started;
    try {
      const { text, audioMs, processingMs } = await model.transcribeFile(audio, {
        language: 'en',
        signal,
      });
      return { text, loadMs, audioMs, processingMs };
    } finally {
      await model.unload();
    }
  } catch (error) {
    if (error instanceof TinyAsrError)
      throw new Error(`On-device transcription failed: ${error.message}`, { cause: error });
    throw error;
  }
}
