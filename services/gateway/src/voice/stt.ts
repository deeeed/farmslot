import { mkdtemp, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {
  applyVoiceGlossary,
  decodeVoiceTranscriptionContext,
  normalizeVoiceTranscriptionContext,
  type VoiceTranscriptionContext,
} from '@farmslot/protocol/voice';

import { runVoiceSttCli } from '../host-services/voice-stt-cli.js';

import {
  type GatewayVoiceSttConfig,
  MIME_TO_EXTENSION,
  normalizeAudioContentType,
  resolveGatewayVoiceSttConfig,
  VOICE_STT_PROVIDERS,
  voiceSttModelLabel,
} from './stt-config.js';
import { VoiceSttHttpError } from './stt-error.js';
import {
  gatewayVoiceTranscriber,
  type StagedAudio,
  type VoiceSttProviderDeps,
} from './stt-providers.js';
import { createVoiceSttResponder, type VoiceSttResponder } from './stt-response.js';
import { streamRequestBodyToFile } from './stt-upload.js';

export { getGatewayVoiceSttCapability } from './stt-config.js';

const DEFAULT_UPSTREAM_TIMEOUT_MS = 60_000;

let activeVoiceSttJobs = 0;

export interface VoiceSttHandlerDeps extends Partial<VoiceSttProviderDeps> {
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

/** The `context` of the query, with a language given on its own taking the place of its language. */
function requestContext(req: IncomingMessage): VoiceTranscriptionContext {
  const query = new URLSearchParams(req.url?.split('?', 2)[1] ?? '');
  const context = decodeVoiceTranscriptionContext(query.get('context'));
  for (const language of [req.headers['x-voice-language'], query.get('language')]) {
    const named = normalizeVoiceTranscriptionContext({ language });
    if (named.language) return { ...context, ...named };
  }
  return context;
}

/** Checks what is known before the audio arrives, and gives its type. */
function assertAcceptable(req: IncomingMessage, config: GatewayVoiceSttConfig): string {
  if (!config.enabled)
    throw new VoiceSttHttpError(
      503,
      'VOICE_STT_DISABLED',
      'Gateway voice dictation is disabled. Set FARMSLOT_VOICE_STT_ENABLED=1 to enable.',
    );
  if (config.invalidProvider)
    throw new VoiceSttHttpError(
      503,
      'VOICE_STT_MISCONFIGURED',
      `Unsupported FARMSLOT_VOICE_STT_PROVIDER "${config.invalidProvider}". Expected one of: ${VOICE_STT_PROVIDERS.join(', ')}.`,
    );
  const contentType = req.headers['content-type'];
  const mimeType = normalizeAudioContentType(contentType);
  if (!mimeType)
    throw new VoiceSttHttpError(
      415,
      'UNSUPPORTED_MEDIA_TYPE',
      `Unsupported Content-Type "${contentType ?? ''}". Accepted audio MIME types: ${config.acceptedMimeTypes.join(', ')}.`,
      { acceptedMimeTypes: config.acceptedMimeTypes },
    );
  const declaredBytes = Number.parseInt(req.headers['content-length'] ?? '', 10);
  if (declaredBytes > config.maxBytes)
    throw new VoiceSttHttpError(
      413,
      'PAYLOAD_TOO_LARGE',
      `Audio payload exceeds maximum allowed size of ${config.maxBytes} bytes.`,
      { maxBytes: config.maxBytes },
    );
  if (activeVoiceSttJobs >= config.maxConcurrent)
    throw new VoiceSttHttpError(
      429,
      'VOICE_STT_BUSY',
      `Gateway voice dictation is at concurrency limit (${config.maxConcurrent}). Retry shortly.`,
    );
  return mimeType;
}

/** Runs `use` with a private directory for the audio, which is gone before anything is answered. */
async function withTempDir<T>(use: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'farmslot-voice-stt-'));
  try {
    return await use(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 2 }).catch((cause: unknown) =>
      // The text is worth more than a clean temp directory; the system empties that itself.
      console.error(
        `[voice-stt] failed to remove temp directory ${dir}: ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
      ),
    );
  }
}

async function transcribeRequest(
  req: IncomingMessage,
  config: GatewayVoiceSttConfig,
  mimeType: string,
  deps: VoiceSttProviderDeps,
  responder: VoiceSttResponder,
  signal: AbortSignal,
) {
  const context = requestContext(req);
  const extension = MIME_TO_EXTENSION[mimeType] ?? 'bin';
  const heard = await withTempDir(async (dir) => {
    const audio: StagedAudio = {
      filePath: path.join(dir, `audio.${extension}`),
      mimeType,
      extension,
    };
    const receivedBytes = await streamRequestBodyToFile(req, audio.filePath, config.maxBytes);
    if (receivedBytes <= 0)
      throw new VoiceSttHttpError(400, 'EMPTY_AUDIO', 'Audio payload is empty.');
    const transcribe = gatewayVoiceTranscriber(config, deps);
    responder.begin();
    return transcribe(audio, context, responder.onProgress, signal);
  });
  return { ...heard, text: applyVoiceGlossary(heard.text, context) };
}

function asHttpError(err: unknown): VoiceSttHttpError {
  if (err instanceof VoiceSttHttpError) return err;
  return new VoiceSttHttpError(
    500,
    'VOICE_STT_INTERNAL_ERROR',
    'Voice transcription failed on the gateway.',
    undefined,
    err instanceof Error ? err.message : String(err),
  );
}

const withoutKey = ({ detail = '' }: VoiceSttHttpError, { apiKey }: GatewayVoiceSttConfig) =>
  apiKey ? detail.replaceAll(apiKey, '[api key]') : detail;

/**
 * Authenticated HTTP handler for `POST /api/voice/transcribe`.
 * Callers MUST run `authorizeHttpRequest` before invoking this handler.
 */
export async function handleVoiceTranscribeHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  deps: VoiceSttHandlerDeps = {},
): Promise<void> {
  const responder = createVoiceSttResponder(req, res);
  if (req.method !== 'POST') {
    responder.fail(
      new VoiceSttHttpError(
        405,
        'METHOD_NOT_ALLOWED',
        'Use POST /api/voice/transcribe with an audio payload.',
      ),
    );
    return;
  }
  const config = resolveGatewayVoiceSttConfig(deps.env);
  let mimeType: string;
  try {
    mimeType = assertAcceptable(req, config);
  } catch (err) {
    responder.fail(asHttpError(err));
    return;
  }

  activeVoiceSttJobs += 1;
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const requestAbort = new AbortController();
  const onResponseClose = () => {
    if (!res.writableEnded) requestAbort.abort();
  };
  res.once('close', onResponseClose);
  try {
    const heard = await transcribeRequest(
      req,
      config,
      mimeType,
      {
        fetchImpl: deps.fetchImpl ?? fetch,
        execFileImpl: deps.execFileImpl ?? runVoiceSttCli,
        timeoutMs: deps.timeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS,
      },
      responder,
      requestAbort.signal,
    );
    const model = voiceSttModelLabel(config);
    responder.result({
      ...heard,
      latencyMs: Math.max(0, Math.round(now() - startedAt)),
      provider: config.provider,
      ...(model ? { model } : {}),
    });
  } catch (err) {
    const error = asHttpError(err);
    if (error.detail) console.error(`[voice-stt] ${error.message} ${withoutKey(error, config)}`);
    responder.fail(error);
  } finally {
    responder.close();
    res.off('close', onResponseClose);
    activeVoiceSttJobs = Math.max(0, activeVoiceSttJobs - 1);
  }
}
