import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';

import type { GatewayVoiceSttCapability, VoiceTranscribeResult } from '@farmslot/protocol';

import { runVoiceSttCli } from '../host-services/voice-stt-cli.js';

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

const MIME_TO_EXTENSION: Record<string, string> = {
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

const DEFAULT_UPSTREAM_TIMEOUT_MS = 60_000;
const MAX_CLI_STDOUT_BYTES = 2 * 1024 * 1024;
const LANGUAGE_TAG_PATTERN = /^[a-zA-Z]{2,8}(?:-[a-zA-Z0-9]{2,8})?$/u;

let activeVoiceSttJobs = 0;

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

export interface VoiceSttHandlerDeps {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  execFileImpl?: (
    file: string,
    args: readonly string[],
    options: { timeout: number; maxBuffer: number; windowsHide: boolean; signal?: AbortSignal },
  ) => Promise<{ stdout: string; stderr: string }>;
  timeoutMs?: number;
  now?: () => number;
}

class VoiceSttHttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'VoiceSttHttpError';
  }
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

/**
 * Public capability summary exposed on `gateway.status` and `auth.connect`.
 * Advertises `enabled: true` only when opted in AND the selected provider has valid required config.
 * Never includes URLs, API keys, models, or command templates.
 */
export function getGatewayVoiceSttCapability(
  env: NodeJS.ProcessEnv = process.env,
): GatewayVoiceSttCapability {
  const config = resolveGatewayVoiceSttConfig(env);
  const ready = isVoiceSttProviderConfigured(config);
  return {
    enabled: ready,
    maxDurationSec: config.maxDurationSec,
    maxBytes: config.maxBytes,
    acceptedMimeTypes: [...config.acceptedMimeTypes],
    ...(ready ? { provider: config.provider } : {}),
  };
}

/** Strip `;codecs=...` or other MIME parameters and lowercase. */
export function normalizeAudioContentType(headerValue: string | undefined): string | null {
  if (!headerValue) return null;
  const base = headerValue.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return base && ACCEPTED_MIME_SET.has(base) ? base : null;
}

/**
 * Parse a command template into `[executable, ...args]` without invoking a shell.
 * Supports single quotes, double quotes, and backslash escapes outside single quotes.
 */
export function parseVoiceSttCommandTemplate(
  template: string,
  replacements: { filePath: string; model?: string },
): { executable: string; args: string[] } {
  const tokens: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  let escaping = false;
  let hasToken = false;

  for (let i = 0; i < template.length; i += 1) {
    const ch = template[i]!;
    if (escaping) {
      current += ch;
      escaping = false;
      hasToken = true;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') {
        escaping = true;
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === '\\') {
      escaping = true;
      hasToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }

  if (escaping || quote !== null) {
    throw new VoiceSttHttpError(
      500,
      'VOICE_STT_MISCONFIGURED',
      'Voice transcription command template has an unclosed quote or trailing escape.',
    );
  }
  if (hasToken) tokens.push(current);
  if (tokens.length === 0 || !tokens[0]) {
    throw new VoiceSttHttpError(
      500,
      'VOICE_STT_MISCONFIGURED',
      'FARMSLOT_VOICE_STT_COMMAND is empty.',
    );
  }

  const [executable, ...rawArgs] = tokens;
  let sawFilePlaceholder = false;
  const args = rawArgs.map((arg) => {
    let next = arg;
    if (next.includes('{file}') || next.includes('{input}')) {
      sawFilePlaceholder = true;
      next = next
        .replaceAll('{file}', replacements.filePath)
        .replaceAll('{input}', replacements.filePath);
    }
    if (next.includes('{model}')) {
      if (!replacements.model) {
        throw new VoiceSttHttpError(
          500,
          'VOICE_STT_MISCONFIGURED',
          'FARMSLOT_VOICE_STT_COMMAND references {model} but FARMSLOT_VOICE_STT_MODEL is not set.',
        );
      }
      next = next.replaceAll('{model}', replacements.model);
    }
    return next;
  });

  if (!sawFilePlaceholder) {
    args.push(replacements.filePath);
  }

  return { executable, args };
}

function resolveHttpProviderUrl(rawUrl: string | undefined, defaultPath: string): string {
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

function extractRequestedLanguage(req: IncomingMessage): string | undefined {
  const headerLang = req.headers['x-voice-language'];
  const rawHeader = typeof headerLang === 'string' ? headerLang.trim() : '';
  if (rawHeader && LANGUAGE_TAG_PATTERN.test(rawHeader)) return rawHeader;
  if (req.url) {
    const queryIdx = req.url.indexOf('?');
    if (queryIdx >= 0) {
      const params = new URLSearchParams(req.url.slice(queryIdx + 1));
      const queryLang = params.get('language')?.trim() ?? '';
      if (queryLang && LANGUAGE_TAG_PATTERN.test(queryLang)) return queryLang;
    }
  }
  return undefined;
}

function parseProviderPayload(rawBody: string): {
  text: string;
  language?: string;
  durationMs?: number;
} {
  const trimmed = rawBody.trim();
  if (!trimmed) return { text: '' };
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      let text = '';
      if (typeof record.text === 'string') {
        text = record.text;
      } else if (typeof record.transcript === 'string') {
        text = record.transcript;
      } else if (Array.isArray(record.segments)) {
        text = record.segments
          .map((seg) =>
            seg && typeof seg === 'object' && typeof (seg as { text?: unknown }).text === 'string'
              ? ((seg as { text: string }).text ?? '').trim()
              : '',
          )
          .filter(Boolean)
          .join(' ');
      }
      const language =
        typeof record.language === 'string' && record.language.trim()
          ? record.language.trim()
          : undefined;
      let durationMs: number | undefined;
      if (typeof record.durationMs === 'number' && Number.isFinite(record.durationMs)) {
        durationMs = Math.max(0, Math.round(record.durationMs));
      } else if (typeof record.duration_ms === 'number' && Number.isFinite(record.duration_ms)) {
        durationMs = Math.max(0, Math.round(record.duration_ms));
      } else if (typeof record.duration === 'number' && Number.isFinite(record.duration)) {
        durationMs = Math.max(0, Math.round(record.duration * 1000));
      }
      return {
        text: text.trim(),
        ...(language ? { language } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
      };
    }
  } catch {
    // Non-JSON plain-text response (e.g., whisper-cli stdout or text/plain endpoint).
  }
  return { text: trimmed };
}

/**
 * Stream the HTTP request body directly to a temp file while enforcing `maxBytes`.
 * Never buffers the full upload in memory before enforcing the cap.
 */
async function streamRequestBodyToFile(
  req: IncomingMessage,
  filePath: string,
  maxBytes: number,
): Promise<number> {
  if (req.aborted || req.destroyed) {
    throw new VoiceSttHttpError(400, 'UPLOAD_ABORTED', 'Audio upload was aborted by the client.');
  }
  if (req.readableEnded) {
    return 0;
  }

  return new Promise<number>((resolveBytes, reject) => {
    const out = createWriteStream(filePath, { flags: 'wx', mode: 0o600 });
    let totalBytes = 0;
    let settled = false;

    const cleanupListeners = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onReqError);
      req.off('aborted', onAborted);
      req.off('close', onReqClose);
      out.off('finish', onOutFinish);
      out.off('drain', onOutDrain);
    };

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      req.pause();
      // The caller removes the directory next; an open still pending would fail unheard.
      out.once('close', () => reject(error));
      out.destroy();
    };

    const onOutDrain = () => {
      if (!settled) req.resume();
    };

    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        fail(
          new VoiceSttHttpError(
            413,
            'PAYLOAD_TOO_LARGE',
            `Audio payload exceeds maximum allowed size of ${maxBytes} bytes.`,
            { maxBytes },
          ),
        );
        return;
      }
      if (!out.write(buf)) {
        req.pause();
      }
    };

    const onEnd = () => {
      if (settled) return;
      out.end();
    };

    const onOutFinish = () => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      resolveBytes(totalBytes);
    };

    const onReqError = (err: Error) => {
      fail(
        new VoiceSttHttpError(
          400,
          'UPLOAD_READ_ERROR',
          `Failed to read audio stream: ${err.message}`,
        ),
      );
    };

    const onAborted = () => {
      fail(new VoiceSttHttpError(400, 'UPLOAD_ABORTED', 'Audio upload was aborted by the client.'));
    };

    const onReqClose = () => {
      if (!settled && !req.complete) {
        fail(new VoiceSttHttpError(400, 'UPLOAD_ABORTED', 'Audio upload connection closed early.'));
      }
    };

    const onOutError = (err: Error) => {
      fail(
        new VoiceSttHttpError(
          500,
          'TEMP_WRITE_ERROR',
          `Failed to stage audio upload: ${err.message}`,
        ),
      );
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onReqError);
    req.on('aborted', onAborted);
    req.on('close', onReqClose);
    out.on('error', onOutError);
    out.on('finish', onOutFinish);
    out.on('drain', onOutDrain);
  });
}

async function transcribeWithMultipartEndpoint(params: {
  endpointUrl: string;
  filePath: string;
  mimeType: string;
  extension: string;
  model?: string;
  language?: string;
  apiKey?: string;
  fetchImpl: typeof fetch;
  timeoutMs: number;
  signal: AbortSignal;
}): Promise<{ text: string; language?: string; durationMs?: number }> {
  const bytes = await readFile(params.filePath);
  const form = new FormData();
  const blob = new Blob([bytes], { type: params.mimeType });
  form.append('file', blob, `audio.${params.extension}`);
  if (params.model) {
    form.append('model', params.model);
  }
  if (params.language) {
    form.append('language', params.language);
  }

  const headers: Record<string, string> = {};
  if (params.apiKey) {
    headers.Authorization = `Bearer ${params.apiKey}`;
  }

  let response: Response;
  try {
    response = await params.fetchImpl(params.endpointUrl, {
      method: 'POST',
      headers,
      body: form,
      signal: AbortSignal.any([AbortSignal.timeout(params.timeoutMs), params.signal]),
    });
  } catch (err) {
    if (params.signal.aborted) {
      throw new VoiceSttHttpError(
        499,
        'CLIENT_CLOSED_REQUEST',
        'Client disconnected during transcription.',
      );
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new VoiceSttHttpError(
      502,
      'VOICE_STT_UPSTREAM_ERROR',
      `Voice transcription provider request failed: ${message}`,
    );
  }

  const rawText = await response.text();
  if (!response.ok) {
    const snippet = rawText.trim().slice(0, 200);
    throw new VoiceSttHttpError(
      502,
      'VOICE_STT_UPSTREAM_ERROR',
      snippet
        ? `Voice transcription provider returned HTTP ${response.status}: ${snippet}`
        : `Voice transcription provider returned HTTP ${response.status}.`,
    );
  }

  return parseProviderPayload(rawText);
}

async function transcribeWithWhisperCli(params: {
  command: string | undefined;
  filePath: string;
  model?: string;
  timeoutMs: number;
  signal: AbortSignal;
  execFileImpl: NonNullable<VoiceSttHandlerDeps['execFileImpl']>;
}): Promise<{ text: string; language?: string; durationMs?: number }> {
  if (!params.command) {
    throw new VoiceSttHttpError(
      503,
      'VOICE_STT_MISCONFIGURED',
      'Gateway whisper-cli command is not configured (FARMSLOT_VOICE_STT_COMMAND).',
    );
  }
  const { executable, args } = parseVoiceSttCommandTemplate(params.command, {
    filePath: params.filePath,
    model: params.model,
  });

  try {
    const { stdout } = await params.execFileImpl(executable, args, {
      timeout: params.timeoutMs,
      maxBuffer: MAX_CLI_STDOUT_BYTES,
      windowsHide: true,
      signal: params.signal,
    });
    return parseProviderPayload(stdout);
  } catch (err) {
    if (params.signal.aborted) {
      throw new VoiceSttHttpError(
        499,
        'CLIENT_CLOSED_REQUEST',
        'Client disconnected during transcription.',
      );
    }
    const e = err as { stderr?: string; message?: string };
    const detail = (e.stderr?.trim() || e.message || 'process failed').slice(0, 200);
    throw new VoiceSttHttpError(
      502,
      'VOICE_STT_UPSTREAM_ERROR',
      `whisper-cli transcription failed: ${detail}`,
    );
  }
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  if (res.writableEnded) return;
  if (!res.headersSent) {
    res.writeHead(statusCode, { 'Content-Type': 'application/json' });
  }
  res.end(JSON.stringify(payload));
}

/**
 * Authenticated HTTP handler for `POST /api/voice/transcribe`.
 * Callers MUST run `authorizeHttpRequest` before invoking this handler.
 */
export async function handleVoiceTranscribeHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  deps: VoiceSttHandlerDeps = {},
): Promise<void> {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const execFileImpl = deps.execFileImpl ?? runVoiceSttCli;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
  const now = deps.now ?? Date.now;

  if (req.method !== 'POST') {
    sendJson(res, 405, {
      error: 'METHOD_NOT_ALLOWED',
      message: 'Use POST /api/voice/transcribe with an audio payload.',
    });
    return;
  }

  const config = resolveGatewayVoiceSttConfig(env);
  if (!config.enabled) {
    sendJson(res, 503, {
      error: 'VOICE_STT_DISABLED',
      message: 'Gateway voice dictation is disabled. Set FARMSLOT_VOICE_STT_ENABLED=1 to enable.',
    });
    return;
  }

  if (config.invalidProvider) {
    sendJson(res, 503, {
      error: 'VOICE_STT_MISCONFIGURED',
      message: `Unsupported FARMSLOT_VOICE_STT_PROVIDER "${config.invalidProvider}". Expected one of: ${VOICE_STT_PROVIDERS.join(', ')}.`,
    });
    return;
  }

  const rawContentType =
    typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : undefined;
  const normalizedMime = normalizeAudioContentType(rawContentType);
  if (!normalizedMime) {
    sendJson(res, 415, {
      error: 'UNSUPPORTED_MEDIA_TYPE',
      message: `Unsupported Content-Type "${rawContentType ?? ''}". Accepted audio MIME types: ${config.acceptedMimeTypes.join(', ')}.`,
      acceptedMimeTypes: config.acceptedMimeTypes,
    });
    return;
  }

  const rawContentLength = req.headers['content-length'];
  if (typeof rawContentLength === 'string' && rawContentLength.trim()) {
    const declaredBytes = Number.parseInt(rawContentLength.trim(), 10);
    if (Number.isFinite(declaredBytes) && declaredBytes > config.maxBytes) {
      sendJson(res, 413, {
        error: 'PAYLOAD_TOO_LARGE',
        message: `Audio payload exceeds maximum allowed size of ${config.maxBytes} bytes.`,
        maxBytes: config.maxBytes,
      });
      return;
    }
  }

  if (activeVoiceSttJobs >= config.maxConcurrent) {
    sendJson(res, 429, {
      error: 'VOICE_STT_BUSY',
      message: `Gateway voice dictation is at concurrency limit (${config.maxConcurrent}). Retry shortly.`,
    });
    return;
  }

  activeVoiceSttJobs += 1;
  const startedAt = now();
  const extension = MIME_TO_EXTENSION[normalizedMime] ?? 'bin';
  const language = extractRequestedLanguage(req);
  const requestAbort = new AbortController();
  const onResponseClose = () => {
    if (!res.writableEnded) requestAbort.abort();
  };
  res.once('close', onResponseClose);
  let tempDir: string | null = null;
  const cleanupTempDir = async (): Promise<void> => {
    if (!tempDir) return;
    const dirToRemove = tempDir;
    try {
      await rm(dirToRemove, { recursive: true, force: true });
      tempDir = null;
    } catch (cleanupErr) {
      // Log explicitly and retain tempDir so the finally block can retry cleanup.
      console.error(
        `[voice-stt] failed to remove temp directory ${dirToRemove}: ${
          cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)
        }`,
      );
    }
  };

  try {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'farmslot-voice-stt-'));
    const tempFilePath = path.join(tempDir, `audio.${extension}`);
    const receivedBytes = await streamRequestBodyToFile(req, tempFilePath, config.maxBytes);
    if (receivedBytes <= 0) {
      throw new VoiceSttHttpError(400, 'EMPTY_AUDIO', 'Audio payload is empty.');
    }

    let parsed: { text: string; language?: string; durationMs?: number };
    if (config.provider === 'openai-compatible') {
      const endpointUrl = resolveHttpProviderUrl(config.url, '/v1/audio/transcriptions');
      parsed = await transcribeWithMultipartEndpoint({
        endpointUrl,
        filePath: tempFilePath,
        mimeType: normalizedMime,
        extension,
        model: config.model ?? 'whisper-1',
        language,
        apiKey: config.apiKey,
        fetchImpl,
        timeoutMs,
        signal: requestAbort.signal,
      });
    } else if (config.provider === 'echobridge') {
      const endpointUrl = resolveHttpProviderUrl(config.url, '/api/transcribe');
      parsed = await transcribeWithMultipartEndpoint({
        endpointUrl,
        filePath: tempFilePath,
        mimeType: normalizedMime,
        extension,
        model: config.model,
        language,
        apiKey: config.apiKey,
        fetchImpl,
        timeoutMs,
        signal: requestAbort.signal,
      });
    } else {
      parsed = await transcribeWithWhisperCli({
        command: config.command,
        filePath: tempFilePath,
        model: config.model,
        timeoutMs,
        signal: requestAbort.signal,
        execFileImpl,
      });
    }

    await cleanupTempDir();
    const result: VoiceTranscribeResult = {
      text: parsed.text,
      ...(parsed.language ? { language: parsed.language } : {}),
      ...(parsed.durationMs !== undefined ? { durationMs: parsed.durationMs } : {}),
      latencyMs: Math.max(0, Math.round(now() - startedAt)),
      provider: config.provider,
    };
    sendJson(res, 200, result);
  } catch (err) {
    await cleanupTempDir();
    if (err instanceof VoiceSttHttpError) {
      sendJson(res, err.statusCode, {
        error: err.code,
        message: err.message,
        ...(err.extra ?? {}),
      });
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    sendJson(res, 500, {
      error: 'VOICE_STT_INTERNAL_ERROR',
      message: `Voice transcription failed: ${message}`,
    });
  } finally {
    res.off('close', onResponseClose);
    await cleanupTempDir();
    activeVoiceSttJobs = Math.max(0, activeVoiceSttJobs - 1);
  }
}
