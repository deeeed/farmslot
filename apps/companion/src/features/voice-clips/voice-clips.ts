import { voiceClipRecords } from './voice-clip-records';
import { VoiceClipStore } from './voice-clip-store';
import {
  downloadSelectedVoiceModel,
  transcribeClipOnDevice,
  transcribeClipOnGateway,
} from './voice-clip-transcription';

export function abortableWait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cancelled = () => {
      clearTimeout(timer);
      reject(new Error('Cancelled.'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancelled);
      resolve();
    }, ms);
    if (signal.aborted) cancelled();
    else signal.addEventListener('abort', cancelled, { once: true });
  });
}

/** The app's recordings. One instance: every conversation and terminal shares it. */
export const voiceClips = new VoiceClipStore({
  records: voiceClipRecords,
  transcribeOnGateway: transcribeClipOnGateway,
  transcribeOnDevice: transcribeClipOnDevice,
  downloadModel: downloadSelectedVoiceModel,
  wait: abortableWait,
  createId: () => `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
  now: () => Date.now(),
  warn: (message, cause) => console.warn(message, cause),
});
