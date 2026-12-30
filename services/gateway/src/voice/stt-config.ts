// Opt-in speech-to-text settings from the environment, and what clients may know of them.
import type { GatewayVoiceSttCapability } from '@farmslot/protocol';

import { parseVoiceSttCommandTemplate } from './stt-command.js';
import { VoiceSttHttpError } from './stt-error.js';

export const VOICE_STT_PROVIDERS = ['openai-compatible', 'echobridge', 'whisper-cli'] as const;
export type GatewayVoiceSttProvider = (typeof VOICE_STT_PROVIDERS)[number];

export const VOICE_STT_ACCEPTED_MIME_TYPES = [
  'audio/ogg',
  'audio/webm',
  'audio/mp4',
  'audio/m4a',
  'audio/aac',
  'audio/mpeg',
  'audio/wav',
  'audio/x-wav',
] as const;

const ACCEPTED_MIME_SET = new Set<string>(VOICE_STT_ACCEPTED_MIME_TYPES);

export const MIME_TO_EXTENSION: Record<string, string> = {
  'audio/ogg': 'ogg',
  'audio/webm': 'webm',
  'audio/mp4': 'm4a',
  'audio/m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
};

export const VOICE_STT_DEFAULT_MAX_DURATION_SEC = 120;
export const VOICE_STT_MIN_DURATION_SEC = 5;
export const VOICE_STT_MAX_DURATION_SEC = 300;

export const VOICE_STT_DEFAULT_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB
export const VOICE_STT_MIN_BYTES = 64 * 1024; // 64 KiB
export const VOICE_STT_MAX_BYTES = 10 * 1024 * 1024; // 10 MiB

export const VOICE_STT_DEFAULT_MAX_CONCURRENT = 4;
export const VOICE_STT_MIN_CONCURRENT = 1;
export const VOICE_STT_MAX_CONCURRENT = 16;

export interface GatewayVoiceSttConfig {
  enabled: boolean;
  provider: GatewayVoiceSttProvider;
  invalidProvider?: string;
  url?: string;
  apiKey?: string;
  model?: string;
  command?: string;
  maxDurationSec: number;
  maxBytes: number;
  maxConcurrent: number;
  acceptedMimeTypes: string[];
}

function clampInteger(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (!raw?.trim()) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function isEnabledFlag(raw: string | undefined): boolean {
  if (!raw) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === '1' || normalized === 'true';
}

function isKnownProvider(value: string): value is GatewayVoiceSttProvider {
  return (VOICE_STT_PROVIDERS as readonly string[]).includes(value);
}

/** Resolve opt-in voice STT configuration from environment variables (disabled by default). */
export function resolveGatewayVoiceSttConfig(
  env: NodeJS.ProcessEnv = process.env,
): GatewayVoiceSttConfig {
  const enabled = isEnabledFlag(env.FARMSLOT_VOICE_STT_ENABLED);
  const rawProvider = env.FARMSLOT_VOICE_STT_PROVIDER?.trim().toLowerCase();
  const provider: GatewayVoiceSttProvider =
    !rawProvider || isKnownProvider(rawProvider)
      ? ((rawProvider || 'openai-compatible') as GatewayVoiceSttProvider)
      : 'openai-compatible';
  const invalidProvider = rawProvider && !isKnownProvider(rawProvider) ? rawProvider : undefined;

  return {
    enabled,
    provider,
    ...(invalidProvider ? { invalidProvider } : {}),
    url: env.FARMSLOT_VOICE_STT_URL?.trim() || undefined,
    apiKey: env.FARMSLOT_VOICE_STT_API_KEY?.trim() || undefined,
    model: env.FARMSLOT_VOICE_STT_MODEL?.trim() || undefined,
    command: env.FARMSLOT_VOICE_STT_COMMAND?.trim() || undefined,
    maxDurationSec: clampInteger(
      env.FARMSLOT_VOICE_STT_MAX_DURATION_SEC,
      VOICE_STT_DEFAULT_MAX_DURATION_SEC,
      VOICE_STT_MIN_DURATION_SEC,
      VOICE_STT_MAX_DURATION_SEC,
    ),
    maxBytes: clampInteger(
      env.FARMSLOT_VOICE_STT_MAX_BYTES,
      VOICE_STT_DEFAULT_MAX_BYTES,
      VOICE_STT_MIN_BYTES,
      VOICE_STT_MAX_BYTES,
    ),
    maxConcurrent: clampInteger(
      env.FARMSLOT_VOICE_STT_MAX_CONCURRENT,
      VOICE_STT_DEFAULT_MAX_CONCURRENT,
      VOICE_STT_MIN_CONCURRENT,
      VOICE_STT_MAX_CONCURRENT,
    ),
    acceptedMimeTypes: [...VOICE_STT_ACCEPTED_MIME_TYPES],
  };
}

function isVoiceSttProviderConfigured(config: GatewayVoiceSttConfig): boolean {
  if (!config.enabled || config.invalidProvider) return false;
  if (config.provider === 'whisper-cli') {
    if (!config.command) return false;
    try {
      parseVoiceSttCommandTemplate(config.command, {
        filePath: '/tmp/probe.m4a',
        model: config.model,
      });
      return true;
    } catch {
      return false;
    }
  }
  try {
    resolveHttpProviderUrl(
      config.url,
      config.provider === 'echobridge' ? '/api/transcribe' : '/v1/audio/transcriptions',
    );
    return true;
  } catch {
    return false;
  }
}

/** The model a request names. An OpenAI-compatible service requires one. */
export function voiceSttModel(config: GatewayVoiceSttConfig): string | undefined {
  return config.model ?? (config.provider === 'openai-compatible' ? 'whisper-1' : undefined);
}

/** `name`, or `publisher/name` as on Hugging Face. */
const MODEL_ID = /^[\w-][\w.:+-]{0,79}(?:\/[\w-][\w.:+-]{0,79})?$/u;

/**
 * The model's name for display. A file path gives its file name alone, and anything that could be
 * an address or hold a secret gives none.
 */
export function voiceSttModelLabel(config: GatewayVoiceSttConfig): string | undefined {
  const model = voiceSttModel(config);
  if (!model || model.includes('://') || (config.apiKey && model.includes(config.apiKey)))
    return undefined;
  const isModelFile = /\.(?:bin|gguf|onnx|pt)$/iu.test(model);
  const isPath = isModelFile || /^[/~.]|\\/u.test(model) || model.split('/').length > 2;
  const label = isPath
    ? model
        .split(/[/\\]/u)
        .pop()
        ?.replace(/\.(?:bin|gguf|onnx|pt)$/iu, '')
    : model;
  return label && MODEL_ID.test(label) ? label : undefined;
}

/**
 * Public capability summary exposed on `gateway.status` and `auth.connect`.
 * Advertises `enabled: true` only when opted in AND the selected provider has valid required config.
 * Never includes URLs, API keys, or command templates; the model only by a safe name.
 */
export function getGatewayVoiceSttCapability(
  env: NodeJS.ProcessEnv = process.env,
): GatewayVoiceSttCapability {
  const config = resolveGatewayVoiceSttConfig(env);
  const ready = isVoiceSttProviderConfigured(config);
  const model = voiceSttModelLabel(config);
  return {
    enabled: ready,
    maxDurationSec: config.maxDurationSec,
    maxBytes: config.maxBytes,
    acceptedMimeTypes: [...config.acceptedMimeTypes],
    ...(ready ? { provider: config.provider } : {}),
    ...(ready && model ? { model } : {}),
  };
}

/** Strip `;codecs=...` or other MIME parameters and lowercase. */
export function normalizeAudioContentType(headerValue: string | undefined): string | null {
  if (!headerValue) return null;
  const base = headerValue.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return base && ACCEPTED_MIME_SET.has(base) ? base : null;
}

export function resolveHttpProviderUrl(rawUrl: string | undefined, defaultPath: string): string {
  if (!rawUrl) {
    throw new VoiceSttHttpError(
      503,
      'VOICE_STT_MISCONFIGURED',
      'Gateway voice dictation provider URL is not configured (FARMSLOT_VOICE_STT_URL).',
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new VoiceSttHttpError(
      503,
      'VOICE_STT_MISCONFIGURED',
      'Gateway voice dictation provider URL is invalid.',
    );
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new VoiceSttHttpError(
      503,
      'VOICE_STT_MISCONFIGURED',
      'Gateway voice dictation provider URL must use http:// or https://.',
    );
  }
  if (parsed.pathname === '/' || parsed.pathname === '') {
    parsed.pathname = defaultPath;
  }
  return parsed.toString();
}
