// The two places a dictated clip can be transcribed, and which one this browser uses.
import type { GatewayVoiceSttCapability, VoiceTranscribeResult } from '@farmslot/protocol';

import { isDesktopClient } from '../../../desktop-connection.js';
import { gatewayHttpFetch } from '../../../utils/gateway-origin.js';
import { safeLsGet, safeLsSet } from '../../../utils/storage.js';

import { localVoiceModel } from './tinyasr-model.js';
import { resolveVoiceCapture } from './voice-recorder.js';

export type VoiceEngineId = 'local' | 'gateway';

/** Rejects with a message to show as it is. */
export type TranscribeVoice = (audio: Blob, signal: AbortSignal) => Promise<string>;

export interface VoiceEngine {
  readonly id: VoiceEngineId;
  readonly maxDurationSec: number;
  readonly maxBytes?: number;
  readonly acceptedMimeTypes?: readonly string[];
  /** Runs before the microphone opens. `null` when the engine's model must be downloaded first. */
  prepare(): Promise<TranscribeVoice | null>;
}

export const VOICE_ENGINE_LABELS: Readonly<Record<VoiceEngineId, string>> = {
  local: 'On device',
  gateway: 'Gateway',
};

const VOICE_ENGINE_KEY = 'farmslot.cc.voiceEngine';

export const localVoiceEngine: VoiceEngine = {
  id: 'local',
  maxDurationSec: 300,
  async prepare() {
    // Held in memory from here, so deleting the model elsewhere cannot lose a recording. The engine
    // is a separate script, so a page that never dictates does not load it.
    const [files, { transcribeOnDevice }] = await Promise.all([
      localVoiceModel.read(),
      import('./tinyasr-runtime.js'),
    ]);
    return (
      files && (async (audio, signal) => (await transcribeOnDevice(files, audio, signal)).text)
    );
  },
};

export function gatewayVoiceEngine(
  capability: GatewayVoiceSttCapability,
  fetchImpl: (pathOrUrl: string, init?: RequestInit) => Promise<Response> = gatewayHttpFetch,
): VoiceEngine {
  const transcribe: TranscribeVoice = async (audio, signal) => {
    let response: Response;
    let result: Partial<VoiceTranscribeResult> | undefined;
    try {
      response = await fetchImpl('/api/voice/transcribe', {
        method: 'POST',
        headers: { 'Content-Type': audio.type },
        body: audio,
        signal,
      });
      if (response.ok) result = await response.json();
    } catch (error) {
      throw new Error(
        `Voice transcription request failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    if (response.ok) return typeof result?.text === 'string' ? result.text : '';
    const reason = await response.json().then(
      (refusal: { message?: string } | null) => refusal?.message,
      // A proxy's error page is not JSON; the status then says what is known.
      () => undefined,
    );
    throw new Error(reason || `Voice transcription failed (HTTP ${response.status}).`);
  };
  return {
    id: 'gateway',
    maxDurationSec: capability.maxDurationSec,
    maxBytes: capability.maxBytes,
    acceptedMimeTypes: capability.acceptedMimeTypes,
    prepare: async () => transcribe,
  };
}

/** Desktop refuses the microphone, and Cache storage and SHA-256 need a secure page. */
export function isLocalVoiceSupported(): boolean {
  return (
    typeof WebAssembly === 'object' &&
    typeof Worker === 'function' &&
    typeof DecompressionStream === 'function' &&
    typeof caches === 'object' &&
    typeof navigator.locks === 'object' &&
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

const choiceListeners = new Set<() => void>();

const onStorage = (event: StorageEvent): void => {
  if (event.key === VOICE_ENGINE_KEY || event.key === null)
    for (const listener of choiceListeners) listener();
};

/** Hears choices made anywhere in this browser, so every Mic shows the engine it uses. */
export function subscribeVoiceEngineChoice(listener: () => void): () => void {
  if (choiceListeners.size === 0) globalThis.addEventListener?.('storage', onStorage);
  choiceListeners.add(listener);
  return () => {
    choiceListeners.delete(listener);
    if (choiceListeners.size === 0) globalThis.removeEventListener?.('storage', onStorage);
  };
}

/** False when this browser keeps no storage, so the choice would be lost. */
export function saveVoiceEngineChoice(id: VoiceEngineId): boolean {
  const saved = safeLsSet(VOICE_ENGINE_KEY, id);
  for (const listener of choiceListeners) listener();
  return saved;
}

/**
 * The engine to use. Without a choice the gateway comes first. Someone who chose On device is never
 * moved to the gateway, which would send their voice away; the other way round is harmless.
 */
export function selectVoiceEngine(
  engines: readonly VoiceEngine[],
  choice: VoiceEngineId | null = readVoiceEngineChoice(),
): VoiceEngine | undefined {
  const chosen = engines.find(({ id }) => id === (choice ?? 'gateway'));
  return chosen ?? engines.find(({ id }) => id === 'local');
}
