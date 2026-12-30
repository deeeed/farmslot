// The two places a dictated clip can be transcribed, and which one this browser uses.
import type { GatewayVoiceSttCapability, VoiceTranscribeResult } from '@farmslot/protocol';

import { isDesktopClient } from '../../../desktop-connection.js';
import { gatewayHttpFetch } from '../../../utils/gateway-origin.js';
import { safeLsGet, safeLsSet } from '../../../utils/storage.js';

import { resolveVoiceCapture } from './voice-recorder.js';

export type VoiceEngineId = 'local' | 'gateway';

export interface VoiceEngine {
  readonly id: VoiceEngineId;
  readonly maxDurationSec: number;
  readonly maxBytes?: number;
  readonly acceptedMimeTypes?: readonly string[];
  /** Rejects with a message to show as it is. */
  transcribe(audio: Blob, signal: AbortSignal): Promise<string>;
}

export const VOICE_ENGINE_LABELS: Readonly<Record<VoiceEngineId, string>> = {
  local: 'On device',
  gateway: 'Gateway',
};

const VOICE_ENGINE_KEY = 'farmslot.cc.voiceEngine';

export const localVoiceEngine: VoiceEngine = {
  id: 'local',
  maxDurationSec: 300,
  async transcribe(audio, signal) {
    // The engine is a separate download, so a page that never dictates does not pay for it.
    const { transcribeOnDevice } = await import('./tinyasr-runtime.js');
    return (await transcribeOnDevice(audio, signal)).text;
  },
};

export function gatewayVoiceEngine(
  capability: GatewayVoiceSttCapability,
  fetchImpl: (pathOrUrl: string, init?: RequestInit) => Promise<Response> = gatewayHttpFetch,
): VoiceEngine {
  return {
    id: 'gateway',
    maxDurationSec: capability.maxDurationSec,
    maxBytes: capability.maxBytes,
    acceptedMimeTypes: capability.acceptedMimeTypes,
    async transcribe(audio, signal) {
      let response: Response;
      try {
        response = await fetchImpl('/api/voice/transcribe', {
          method: 'POST',
          headers: { 'Content-Type': audio.type },
          body: audio,
          signal,
        });
      } catch (error) {
        throw new Error(
          `Voice transcription request failed: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
      if (!response.ok) {
        // A proxy's error page is not JSON; the status then says what is known.
        const refusal: { message?: string } = response.headers
          .get('Content-Type')
          ?.includes('application/json')
          ? await response.json()
          : {};
        throw new Error(refusal.message || `Voice transcription failed (HTTP ${response.status}).`);
      }
      const result: Partial<VoiceTranscribeResult> = await response.json();
      return typeof result.text === 'string' ? result.text : '';
    },
  };
}

/** Desktop refuses the microphone, and Cache storage and SHA-256 need a secure page. */
export function isLocalVoiceSupported(): boolean {
  return (
    typeof WebAssembly === 'object' &&
    typeof Worker === 'function' &&
    typeof caches === 'object' &&
    typeof OfflineAudioContext === 'function' &&
    globalThis.isSecureContext === true &&
    !isDesktopClient() &&
    Boolean(resolveVoiceCapture()?.selectMimeType())
  );
}

/** The engines this browser and gateway can use now. */
export function availableVoiceEngines(
  capability: GatewayVoiceSttCapability | null | undefined,
): VoiceEngine[] {
  return [
    ...(isLocalVoiceSupported() ? [localVoiceEngine] : []),
    ...(capability?.enabled && resolveVoiceCapture()?.selectMimeType(capability.acceptedMimeTypes)
      ? [gatewayVoiceEngine(capability)]
      : []),
  ];
}

export function readVoiceEngineChoice(): VoiceEngineId | null {
  const stored = safeLsGet(VOICE_ENGINE_KEY);
  return stored === 'local' || stored === 'gateway' ? stored : null;
}

/** False when this browser keeps no storage, so the choice would be lost. */
export function saveVoiceEngineChoice(id: VoiceEngineId): boolean {
  return safeLsSet(VOICE_ENGINE_KEY, id);
}

/** The chosen engine, or the one that works. Without a choice the gateway stays first. */
export function selectVoiceEngine(
  engines: readonly VoiceEngine[],
  choice: VoiceEngineId | null = readVoiceEngineChoice(),
): VoiceEngine | undefined {
  return engines.find(({ id }) => id === (choice ?? 'gateway')) ?? engines[0];
}
