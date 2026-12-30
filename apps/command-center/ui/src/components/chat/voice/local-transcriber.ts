// TinyASR in this browser. It cannot be biased, so it ignores the context and runs at full speed.
import type { VoiceTranscriber } from '@farmslot/protocol/voice';

import {
  localVoiceModel,
  type LocalVoiceModelFiles,
  TINYASR_ENGLISH_BYTES,
} from './tinyasr-model.js';

/** Without `files` the model is read for each clip. The engine is a separate script. */
export function localTranscriber(files?: LocalVoiceModelFiles): VoiceTranscriber<Blob> {
  return async (audio, _context, onProgress, signal) => {
    onProgress?.({ stage: 'transcribing' });
    const [model, { transcribeOnDevice }] = await Promise.all([
      files ?? localVoiceModel.read(),
      import('./tinyasr-runtime.js'),
    ]);
    if (!model) throw new Error('The English voice model is not downloaded.');
    const { text, audioMs } = await transcribeOnDevice(model, audio, signal);
    return { text, language: 'en', durationMs: audioMs };
  };
}

/** Joins a download that is already running, and leaves it running when only this caller gives up. */
export async function downloadLocalModel(
  onProgress: (fraction: number) => void,
  signal: AbortSignal,
): Promise<void> {
  await localVoiceModel.refresh();
  if (localVoiceModel.state.status === 'ready') return;
  void localVoiceModel.download();
  await new Promise<void>((resolve, reject) => {
    const settle = (error?: Error) => {
      stop();
      signal.removeEventListener('abort', cancelled);
      if (error) reject(error);
      else resolve();
    };
    const cancelled = () => settle(new DOMException('Cancelled.', 'AbortError'));
    const read = () => {
      const { state } = localVoiceModel;
      if (state.status === 'downloading') onProgress(state.receivedBytes / TINYASR_ENGLISH_BYTES);
      else if (state.status === 'ready') settle();
      else if (state.status === 'missing')
        settle(new Error(state.error ?? 'The model download was stopped.'));
    };
    const stop = localVoiceModel.subscribe(read);
    signal.addEventListener('abort', cancelled, { once: true });
    if (signal.aborted) cancelled();
    else read();
  });
}
