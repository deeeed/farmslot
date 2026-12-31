import { getResourceWorkspaceKey } from '../../../resource-cache.js';

import { gatewayTranscriber } from './gateway-transcriber.js';
import { downloadLocalModel, localTranscriber } from './local-transcriber.js';
import { voiceClipRecords } from './voice-clip-records.js';
import { VoiceClipStore, type VoiceClipStoreDeps } from './voice-clip-store.js';
import { readVoiceEngineChoice, subscribeVoiceEngineChoice } from './voice-engine.js';

function abortableWait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cancel = () => {
      clearTimeout(timer);
      reject(new DOMException('Cancelled.', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel);
      resolve();
    }, ms);
    if (signal.aborted) cancel();
    else signal.addEventListener('abort', cancel, { once: true });
  });
}

const gatewayAllowed = () => readVoiceEngineChoice() !== 'local';

const deps: Omit<VoiceClipStoreDeps, 'records'> = {
  gateway: gatewayTranscriber(),
  local: localTranscriber(),
  downloadModel: downloadLocalModel,
  account: getResourceWorkspaceKey,
  gatewayAllowed,
  wait: abortableWait,
  createId: () => crypto.randomUUID(),
  now: () => Date.now(),
  warn: (message, cause) => console.warn(message, cause),
};

/** This page's recordings. One instance: every conversation shares it. */
export const voiceClips = new VoiceClipStore({ ...deps, records: voiceClipRecords });

/** Recordings for text fields. Their drafts are not saved in the browser, so neither are these. */
export const fieldVoiceClips = new VoiceClipStore({
  ...deps,
  records: { load: async () => [], save: async () => {}, remove: async () => {} },
});

subscribeVoiceEngineChoice(() => {
  if (gatewayAllowed()) return;
  voiceClips.stopUploads();
  fieldVoiceClips.stopUploads();
});
