// The two places a dictated clip can be transcribed, and which one this browser uses.
import type { GatewayVoiceSttCapability } from '@farmslot/protocol';
import type { VoiceTranscriber } from '@farmslot/protocol/voice';

import { isDesktopClient } from '../../../desktop-connection.js';
import { safeLsGet, safeLsSet } from '../../../utils/storage.js';

import { gatewayTranscriber } from './gateway-transcriber.js';
import { localTranscriber } from './local-transcriber.js';
import { localVoiceModel } from './tinyasr-model.js';
import { resolveVoiceCapture } from './voice-recorder.js';

export type VoiceEngineId = 'local' | 'gateway';

export interface VoiceEngine {
  readonly id: VoiceEngineId;
  readonly maxDurationSec: number;
  readonly maxBytes?: number;
  readonly acceptedMimeTypes?: readonly string[];
  /** Runs before the microphone opens. `null` when the engine's model must be downloaded first. */
  prepare(): Promise<VoiceTranscriber<Blob> | null>;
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
    // Held in memory from here, so deleting the model elsewhere does not stop this dictation.
    const files = await localVoiceModel.read();
    return files && localTranscriber(files);
  },
};

export function gatewayVoiceEngine(
  capability: GatewayVoiceSttCapability,
  transcribe = gatewayTranscriber(),
): VoiceEngine {
  return {
    id: 'gateway',
    maxDurationSec: capability.maxDurationSec,
    maxBytes: capability.maxBytes,
    acceptedMimeTypes: capability.acceptedMimeTypes,
    prepare: async () => transcribe,
  };
}

/** Desktop builds from before microphone access refuse it, whatever this page asks. */
const desktopHasMicrophone = () =>
  !isDesktopClient() || typeof window.farmslotDesktop?.microphoneAccess === 'function';

/** Cache storage, SHA-256 and the microphone need a secure page. */
export function isLocalVoiceSupported(): boolean {
  return (
    typeof WebAssembly === 'object' &&
    typeof Worker === 'function' &&
    typeof DecompressionStream === 'function' &&
    typeof caches === 'object' &&
    typeof navigator.locks === 'object' &&
    typeof OfflineAudioContext === 'function' &&
    globalThis.isSecureContext === true &&
    desktopHasMicrophone() &&
    Boolean(resolveVoiceCapture()?.selectMimeType())
  );
}

/** Over plain HTTP the browser hides its microphone; Voice stays, to say so when it is pressed. */
const canCaptureFor = (acceptedMimeTypes: readonly string[]) =>
  globalThis.isSecureContext === false ||
  Boolean(resolveVoiceCapture()?.selectMimeType(acceptedMimeTypes));

/** The engines this browser and gateway can use now. */
export function availableVoiceEngines(
  capability: GatewayVoiceSttCapability | null | undefined,
): VoiceEngine[] {
  return [
    ...(isLocalVoiceSupported() ? [localVoiceEngine] : []),
    ...(capability?.enabled && canCaptureFor(capability.acceptedMimeTypes)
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

/** Hears choices made anywhere in this browser, so every Voice button shows the engine it uses. */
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
