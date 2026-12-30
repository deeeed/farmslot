// The gateway's speech engines, each behind the `VoiceTranscriber` shape.
import { readFile } from 'node:fs/promises';

import {
  voiceContextPrompt,
  type VoiceTranscriber,
  type VoiceTranscription,
  type VoiceTranscriptionContext,
} from '@farmslot/protocol/voice';

import { parseVoiceSttCommandTemplate } from './stt-command.js';
import { type GatewayVoiceSttConfig, resolveHttpProviderUrl, voiceSttModel } from './stt-config.js';
import { VoiceSttHttpError } from './stt-error.js';

const MAX_CLI_STDOUT_BYTES = 2 * 1024 * 1024;

/** An upload staged in a temporary file. */
export interface StagedAudio {
  filePath: string;
  mimeType: string;
  extension: string;
}

export interface VoiceSttProviderDeps {
  fetchImpl: typeof fetch;
  execFileImpl: (
    file: string,
    args: readonly string[],
    options: { timeout: number; maxBuffer: number; windowsHide: boolean; signal?: AbortSignal },
  ) => Promise<{ stdout: string; stderr: string }>;
  timeoutMs: number;
}

/**
 * What a model takes besides audio. Parakeet, Moonshine and models not known here get the audio
 * alone: a strict server refuses a field it does not know, and the glossary corrects names anyway.
 */
export function voiceModelTraits(model = ''): {
  prompt: boolean;
  hotwords: boolean;
  streams: boolean;
} {
  const hosted = /^gpt-.*transcribe(?!.*diarize)/iu.test(model);
  const fasterWhisper = /faster[-_]?whisper|faster-distil-whisper/iu.test(model);
  return {
    prompt: hosted || /whisper/iu.test(model),
    hotwords: fasterWhisper,
    streams: hosted || fasterWhisper,
  };
}

function parseProviderPayload(rawBody: string): VoiceTranscription {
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
  } catch (error) {
    // Plain text, as whisper-cli and text/plain endpoints answer.
    if (!(error instanceof SyntaxError)) throw error;
  }
  return { text: trimmed };
}

const clientLeft = () =>
  new VoiceSttHttpError(499, 'CLIENT_CLOSED_REQUEST', 'Client disconnected during transcription.');

const upstreamFailed = (message: string, detail?: string) =>
  new VoiceSttHttpError(502, 'VOICE_STT_UPSTREAM_ERROR', message, undefined, detail?.slice(0, 400));

interface HeardSoFar {
  text: string;
  /** Words came as they were heard, so more must follow until the provider says it is done. */
  open: boolean;
}

/** Adds one streamed event of a provider to the text so far. */
function addProviderEvent({ text, open }: HeardSoFar, data: string): HeardSoFar {
  if (!data) return { text, open };
  if (data === '[DONE]') return { text, open: false };
  const event = JSON.parse(data) as {
    type?: string;
    delta?: string;
    text?: string;
    error?: { message?: string };
  };
  if (event.error || event.type === 'error')
    throw upstreamFailed('The voice transcription provider reported an error.', data);
  if (event.type === 'transcript.text.delta')
    return { text: text + (event.delta ?? ''), open: true };
  if (event.type === 'transcript.text.done') return { text: event.text ?? text, open: false };
  // Servers built on faster-whisper send one plain object per segment.
  if (!event.type && event.text) return { text: `${text} ${event.text.trim()}`.trim(), open };
  return { text, open };
}

async function readProviderEvents(
  body: ReadableStream<Uint8Array>,
  onText: (text: string) => void,
): Promise<string> {
  const decoder = new TextDecoder();
  let rest = '';
  let heard: HeardSoFar = { text: '', open: false };
  const read = (lines: string[]) => {
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const next = addProviderEvent(heard, line.slice('data:'.length).trim());
      if (next.text !== heard.text) onText(next.text);
      heard = next;
    }
  };
  for await (const chunk of body) {
    const lines = (rest + decoder.decode(chunk, { stream: true })).split(/\r?\n/u);
    rest = lines.pop() ?? '';
    read(lines);
  }
  read([rest]);
  // Half an instruction can mean something else.
  if (heard.open) throw upstreamFailed('The voice transcription provider stopped half way.');
  return heard.text.trim();
}

function failureDetail(cause: unknown): string {
  if (!(cause instanceof Error)) return String(cause);
  return cause.cause ? `${cause.message}: ${failureDetail(cause.cause)}` : cause.message;
}

function multipartForm(
  bytes: Buffer,
  audio: StagedAudio,
  context: VoiceTranscriptionContext,
  request: { model?: string; stream: boolean },
): FormData {
  const form = new FormData();
  form.append('file', new Blob([bytes], { type: audio.mimeType }), `audio.${audio.extension}`);
  if (request.model) form.append('model', request.model);
  if (context.language) form.append('language', context.language);
  const traits = voiceModelTraits(request.model);
  const prompt = traits.prompt ? voiceContextPrompt(context) : '';
  if (prompt) form.append('prompt', prompt);
  if (traits.hotwords && context.keywords?.length)
    form.append('hotwords', context.keywords.join(', '));
  if (request.stream) form.append('stream', 'true');
  return form;
}

function multipartTranscriber(
  endpointUrl: string,
  { model, apiKey }: { model?: string; apiKey?: string },
  { fetchImpl, timeoutMs }: VoiceSttProviderDeps,
): VoiceTranscriber<StagedAudio> {
  return async (audio, context, onProgress, signal) => {
    const form = multipartForm(await readFile(audio.filePath), audio, context, {
      model,
      stream: Boolean(onProgress) && voiceModelTraits(model).streams,
    });
    try {
      const response = await fetchImpl(endpointUrl, {
        method: 'POST',
        headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
        body: form,
        signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
      });
      if (!response.ok) {
        throw upstreamFailed(
          `Voice transcription provider returned HTTP ${response.status}.`,
          (await response.text()).trim(),
        );
      }
      if (response.body && response.headers.get('content-type')?.includes('text/event-stream'))
        return {
          text: await readProviderEvents(response.body, (text) =>
            onProgress?.({ stage: 'transcribing', text }),
          ),
        };
      return parseProviderPayload(await response.text());
    } catch (err) {
      if (signal?.aborted) throw clientLeft();
      if (err instanceof VoiceSttHttpError) throw err;
      const late = err instanceof Error && err.name === 'TimeoutError';
      throw upstreamFailed(
        `The voice transcription provider ${late ? 'did not answer in time' : 'could not be reached'}.`,
        failureDetail(err),
      );
    }
  };
}

function whisperCliTranscriber(
  { command, model }: { command?: string; model?: string },
  { execFileImpl, timeoutMs }: VoiceSttProviderDeps,
): VoiceTranscriber<StagedAudio> {
  if (!command)
    throw new VoiceSttHttpError(
      503,
      'VOICE_STT_MISCONFIGURED',
      'Gateway whisper-cli command is not configured (FARMSLOT_VOICE_STT_COMMAND).',
    );
  return async (audio, context, _onProgress, signal) => {
    const { executable, args } = parseVoiceSttCommandTemplate(command, {
      filePath: audio.filePath,
      model,
      prompt: voiceContextPrompt(context),
      language: context.language,
    });
    try {
      const { stdout } = await execFileImpl(executable, args, {
        timeout: timeoutMs,
        maxBuffer: MAX_CLI_STDOUT_BYTES,
        windowsHide: true,
        signal,
      });
      return parseProviderPayload(stdout);
    } catch (err) {
      if (signal?.aborted) throw clientLeft();
      // The message of a failed command repeats it with its arguments; its code does not.
      const { stderr, code } = err as { stderr?: string; code?: string | number };
      throw upstreamFailed(
        'whisper-cli could not transcribe the recording.',
        stderr?.trim() || `It ended with ${code ?? 'no code'}.`,
      );
    }
  };
}

/** The configured engine. Throws `VOICE_STT_MISCONFIGURED` when its settings are not usable. */
export function gatewayVoiceTranscriber(
  config: GatewayVoiceSttConfig,
  deps: VoiceSttProviderDeps,
): VoiceTranscriber<StagedAudio> {
  if (config.provider === 'whisper-cli') return whisperCliTranscriber(config, deps);
  const path = config.provider === 'echobridge' ? '/api/transcribe' : '/v1/audio/transcriptions';
  return multipartTranscriber(
    resolveHttpProviderUrl(config.url, path),
    { model: voiceSttModel(config), apiKey: config.apiKey },
    deps,
  );
}
