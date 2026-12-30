import type { GatewayVoiceSttCapability, VoiceTranscribeResult } from '@farmslot/protocol';

import type { GatewayHttpAuthHeaders } from '../../lib/gateway-http-auth';

export type VoiceDictationEngine = 'auto' | 'gateway' | 'device';
export type ResolvedVoiceDictationMode = 'gateway' | 'device';

export const VOICE_DICTATION_ENGINES: readonly VoiceDictationEngine[] = [
  'auto',
  'gateway',
  'device',
] as const;

export const VOICE_DICTATION_ENGINE_STORAGE_KEY = '@farmslot:voiceDictation:engine';
export const DEFAULT_VOICE_DICTATION_ENGINE: VoiceDictationEngine = 'auto';

export const GATEWAY_DICTATION_COMPRESSED_BITRATE = 32_000;

export interface VoiceDictationEngineOption {
  id: VoiceDictationEngine;
  label: string;
  description: string;
}

export const VOICE_DICTATION_ENGINE_OPTIONS: readonly VoiceDictationEngineOption[] = [
  {
    id: 'auto',
    label: 'Auto',
    description: 'Use gateway STT when connected & enabled, otherwise the on-device model',
  },
  {
    id: 'gateway',
    label: 'Gateway',
    description: 'Send compressed short audio to gateway (no local model required)',
  },
  {
    id: 'device',
    label: 'On-device',
    description: 'Always transcribe locally using the downloaded model',
  },
] as const;

export interface ResolvedVoiceDictationEngine {
  mode: ResolvedVoiceDictationMode;
  unavailableReason: string | null;
}

export interface GatewayCompressedRecordingConfig {
  sampleRate: 16000;
  channels: 1;
  encoding: 'pcm_16bit';
  intervalAnalysis: 100;
  segmentDurationMs: 100;
  keepAwake: false;
  showNotification: false;
  enableProcessing: true;
  keepFullAnalysis: false;
  filename: string;
  maxDurationMs?: number;
  autoStopOnMaxDuration?: boolean;
  onRecordingStopped?: (
    recording: GatewayRecordingResultLike,
    reason: 'manual' | 'maxDuration',
  ) => void | Promise<void>;
  android: { audioSource: 'voiceRecognition' };
  output: {
    primary: { enabled: false };
    compressed: {
      enabled: true;
      format: 'aac';
      bitrate: number;
    };
  };
}

export interface GatewayRecordingResultLike {
  fileUri?: string;
  mimeType?: string;
  size?: number;
  compression?: {
    compressedFileUri?: string;
    mimeType?: string;
    size?: number;
    format?: string;
  };
}

export interface BinaryUploadResult {
  status: number;
  body: string;
}

export type GatewayBinaryUploadFn = (
  url: string,
  fileUri: string,
  headers: Record<string, string>,
) => Promise<BinaryUploadResult>;

export interface GatewayVoiceTranscribeParams {
  recording: GatewayRecordingResultLike | null | undefined;
  gatewayWsUrl: string;
  authHeaders?: GatewayHttpAuthHeaders;
  capability?: GatewayVoiceSttCapability | null;
  uploadBinary: GatewayBinaryUploadFn;
  getFileSize?: (fileUri: string) => Promise<number | null>;
}

export interface GatewayVoiceTranscribeOutcome {
  status: 'transcript_ready' | 'error';
  transcript: string;
  message: string;
  /** The gateway was unreachable or restarting: the same request may work in a moment. */
  retryable?: boolean;
  provider?: string;
  latencyMs?: number;
}

/** The request went out and nothing came back. Repeating it at once would only wait again. */
export class GatewayUploadTimeoutError extends Error {}

/** Answers of a running gateway that no retry changes, although it sends them as 503. */
const SETTLED_VOICE_ERROR_CODES = new Set(['VOICE_STT_DISABLED', 'VOICE_STT_MISCONFIGURED']);

type EngineListener = (engine: VoiceDictationEngine) => void;
const engineListeners = new Set<EngineListener>();

export function subscribeVoiceDictationEngine(listener: EngineListener): () => void {
  engineListeners.add(listener);
  return () => {
    engineListeners.delete(listener);
  };
}

export function notifyVoiceDictationEngineChanged(engine: VoiceDictationEngine): void {
  for (const listener of engineListeners) {
    listener(engine);
  }
}

export function normalizeVoiceDictationEngine(
  raw: string | null | undefined,
): VoiceDictationEngine {
  if (raw === 'gateway' || raw === 'device' || raw === 'auto') return raw;
  return DEFAULT_VOICE_DICTATION_ENGINE;
}

export function resolveEffectiveVoiceDictationEngine(input: {
  preference: VoiceDictationEngine;
  connected: boolean;
  gatewayVoiceStt: GatewayVoiceSttCapability | null | undefined;
}): ResolvedVoiceDictationEngine {
  if (input.preference === 'device') {
    return { mode: 'device', unavailableReason: null };
  }

  const gatewayReady = input.connected && input.gatewayVoiceStt?.enabled === true;
  if (gatewayReady) {
    return { mode: 'gateway', unavailableReason: null };
  }

  if (input.preference === 'gateway') {
    return {
      mode: 'gateway',
      unavailableReason: !input.connected
        ? 'Gateway voice dictation requires an active gateway connection. Reconnect or switch to On-device in Settings.'
        : 'Gateway voice dictation is disabled on this server (set FARMSLOT_VOICE_STT_ENABLED=1 on the gateway) or switch to On-device in Settings.',
    };
  }

  // 'auto' seamlessly falls back to the on-device model when offline or gateway STT is disabled.
  return { mode: 'device', unavailableReason: null };
}

/** Build the `@siteed/audio-studio` compressed-only recording config for gateway voice dictation. */
export function buildGatewayDictationRecordingConfig(params: {
  filename: string;
  maxDurationSec?: number | null;
  onRecordingStopped?: (
    recording: GatewayRecordingResultLike,
    reason: 'manual' | 'maxDuration',
  ) => void | Promise<void>;
}): GatewayCompressedRecordingConfig {
  const maxDurationMs =
    typeof params.maxDurationSec === 'number' &&
    Number.isFinite(params.maxDurationSec) &&
    params.maxDurationSec > 0
      ? Math.round(params.maxDurationSec * 1000)
      : undefined;

  return {
    sampleRate: 16000,
    channels: 1,
    encoding: 'pcm_16bit',
    intervalAnalysis: 100,
    segmentDurationMs: 100,
    keepAwake: false,
    showNotification: false,
    enableProcessing: true,
    keepFullAnalysis: false,
    filename: params.filename,
    ...(maxDurationMs
      ? {
          maxDurationMs,
          autoStopOnMaxDuration: true,
          ...(params.onRecordingStopped ? { onRecordingStopped: params.onRecordingStopped } : {}),
        }
      : {}),
    android: { audioSource: 'voiceRecognition' },
    output: {
      primary: { enabled: false },
      compressed: {
        enabled: true,
        format: 'aac',
        bitrate: GATEWAY_DICTATION_COMPRESSED_BITRATE,
      },
    },
  };
}

/** Convert a gateway WebSocket URL (`ws://...` or `wss://...`) into `<httpBase>/api/voice/transcribe`. */
export function gatewayVoiceTranscribeUrl(gatewayWsUrl: string): string | null {
  const trimmed = gatewayWsUrl.trim();
  if (!trimmed) return null;
  let httpBase = trimmed.replace(/^ws:\/\//i, 'http://').replace(/^wss:\/\//i, 'https://');
  httpBase = httpBase.replace(/\/ws\/?$/i, '').replace(/\/+$/u, '');
  if (!/^https?:\/\//i.test(httpBase)) return null;
  return `${httpBase}/api/voice/transcribe`;
}

/** Pick the compressed audio URI and MIME type from an `@siteed/audio-studio` stop result. */
export function extractRecordedAudioAsset(
  recording: GatewayRecordingResultLike | null | undefined,
): { fileUri: string; mimeType: string; sizeBytes?: number } | null {
  if (!recording) return null;
  const compressedUri = recording.compression?.compressedFileUri?.trim();
  const primaryUri = recording.fileUri?.trim();
  const fileUri = compressedUri || primaryUri;
  if (!fileUri) return null;

  const reportedMime = (
    compressedUri ? recording.compression?.mimeType : recording.mimeType
  )?.trim();
  const inferredMime = inferAudioMimeTypeFromUri(fileUri);
  // `@siteed/audio-studio` reports `audio/aac` for `.m4a` MP4 containers; normalize to `audio/mp4`
  // so OpenAI-compatible transcription servers receive an `.m4a` container instead of raw `.aac`.
  const lowerUri = fileUri.toLowerCase();
  const mimeType =
    lowerUri.endsWith('.m4a') || lowerUri.endsWith('.mp4')
      ? 'audio/mp4'
      : reportedMime || inferredMime;
  const sizeBytes = compressedUri ? recording.compression?.size : recording.size;
  return {
    fileUri,
    mimeType,
    ...(typeof sizeBytes === 'number' && Number.isFinite(sizeBytes) ? { sizeBytes } : {}),
  };
}

export function inferAudioMimeTypeFromUri(fileUri: string): string {
  const lower = fileUri.toLowerCase();
  if (lower.endsWith('.m4a') || lower.endsWith('.mp4')) return 'audio/mp4';
  if (lower.endsWith('.aac')) return 'audio/aac';
  if (lower.endsWith('.opus') || lower.endsWith('.ogg')) return 'audio/ogg';
  if (lower.endsWith('.webm')) return 'audio/webm';
  if (lower.endsWith('.mp3')) return 'audio/mpeg';
  if (lower.endsWith('.wav')) return 'audio/wav';
  return 'audio/mp4';
}

function formatSizeLimit(maxBytes: number): string {
  if (maxBytes >= 1024 * 1024) return `${(maxBytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.round(maxBytes / 1024)} KB`;
}

/** Upload a compressed recording file to the paired gateway's `POST /api/voice/transcribe`. */
export async function transcribeAudioViaGateway(
  params: GatewayVoiceTranscribeParams,
): Promise<GatewayVoiceTranscribeOutcome> {
  const endpointUrl = gatewayVoiceTranscribeUrl(params.gatewayWsUrl);
  if (!endpointUrl) {
    return {
      status: 'error',
      transcript: '',
      message: 'Gateway URL is unavailable for voice transcription.',
    };
  }

  const asset = extractRecordedAudioAsset(params.recording);
  if (!asset) {
    return {
      status: 'error',
      transcript: '',
      message: 'Recording stopped without producing a compressed audio file.',
    };
  }

  const maxBytes = params.capability?.maxBytes;
  if (typeof maxBytes === 'number' && maxBytes > 0) {
    let sizeBytes = asset.sizeBytes;
    if (sizeBytes === undefined && params.getFileSize) {
      sizeBytes = (await params.getFileSize(asset.fileUri)) ?? undefined;
    }
    if (typeof sizeBytes === 'number' && sizeBytes > maxBytes) {
      return {
        status: 'error',
        transcript: '',
        message: `Voice clip exceeds the ${formatSizeLimit(maxBytes)} gateway upload limit. Try a shorter dictation.`,
      };
    }
  }

  let response: BinaryUploadResult;
  try {
    response = await params.uploadBinary(endpointUrl, asset.fileUri, {
      ...(params.authHeaders ?? {}),
      'Content-Type': asset.mimeType,
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      status: 'error',
      transcript: '',
      message: `Gateway voice upload failed: ${detail}`,
      retryable: !(err instanceof GatewayUploadTimeoutError),
    };
  }

  if (response.status < 200 || response.status >= 300) {
    let errorMessage = `Gateway voice transcription failed (HTTP ${response.status}).`;
    let retryable = response.status === 502 || response.status === 503;
    try {
      const parsed = JSON.parse(response.body) as { message?: string; error?: string };
      if (typeof parsed?.message === 'string' && parsed.message.trim()) {
        errorMessage = parsed.message.trim();
      }
      if (SETTLED_VOICE_ERROR_CODES.has(parsed?.error ?? '')) retryable = false;
    } catch {
      // Keep status-based fallback copy.
    }
    return {
      status: 'error',
      transcript: '',
      message: errorMessage,
      retryable,
    };
  }

  let payload: VoiceTranscribeResult;
  try {
    payload = JSON.parse(response.body) as VoiceTranscribeResult;
  } catch {
    return {
      status: 'error',
      transcript: '',
      message: 'Gateway returned an unreadable transcription response.',
    };
  }

  const transcript = typeof payload?.text === 'string' ? payload.text.trim() : '';
  if (!transcript) {
    return {
      status: 'error',
      transcript: '',
      message: 'No speech detected. Try again.',
    };
  }

  return {
    status: 'transcript_ready',
    transcript,
    message: 'Transcribed via gateway.',
    provider: payload.provider,
    latencyMs: payload.latencyMs,
  };
}

/** Short status copy for the Settings voice engine card. */
export function formatGatewayVoiceSttStatus(input: {
  connected: boolean;
  gatewayVoiceStt: GatewayVoiceSttCapability | null | undefined;
}): { label: string; detail: string; ready: boolean } {
  if (!input.connected) {
    return {
      label: 'offline',
      detail: 'Gateway disconnected — Auto mode falls back to the on-device model.',
      ready: false,
    };
  }
  if (input.gatewayVoiceStt?.enabled) {
    const maxSec = input.gatewayVoiceStt.maxDurationSec;
    const provider = input.gatewayVoiceStt.provider ? ` (${input.gatewayVoiceStt.provider})` : '';
    return {
      label: 'gateway ready',
      detail: `Gateway STT enabled${provider} · up to ${maxSec}s compressed audio, no local model needed.`,
      ready: true,
    };
  }
  return {
    label: 'gateway off',
    detail:
      'Gateway STT is disabled on this server (set FARMSLOT_VOICE_STT_ENABLED=1). Auto uses the on-device model.',
    ready: false,
  };
}
