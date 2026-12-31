// transcriber.ts — sends a recording to the gateway's `POST /api/voice/transcribe`.
import type { VoiceTranscribeResult } from '@farmslot/protocol';
import {
  createVoiceEventReader,
  encodeVoiceTranscriptionContext,
  VOICE_EVENTS_MIME_TYPE,
  VOICE_TRANSCRIBE_PATH,
  voiceRefusal,
  type VoiceTranscriptionContext,
} from '@farmslot/protocol/voice';

import type { GatewayConnection } from '../../gateway-client.js';
import { resolveGatewayHttpBase } from '../chat-interactive-cards.js';

/** Longer than the gateway gives its own speech provider (60 s), with time for the upload. */
const TIMEOUT_MS = 120_000;

/** Every progress event has one of the two: the time spent, or all that is recognized so far. */
export interface VoiceUploadProgress {
  elapsedMs?: number;
  text?: string;
}

export type VoiceUpload = (
  wav: Buffer,
  context: VoiceTranscriptionContext,
  onProgress: (progress: VoiceUploadProgress) => void,
  signal: AbortSignal,
) => Promise<string>;

/** Reads the event stream of an accepted upload, up to its result or its error. */
export async function readVoiceEvents(
  body: AsyncIterable<Uint8Array>,
  onProgress: (progress: VoiceUploadProgress) => void,
): Promise<VoiceTranscribeResult> {
  let result: VoiceTranscribeResult | undefined;
  let refusal: string | undefined;
  const read = createVoiceEventReader((event) => {
    if (event.type === 'progress') onProgress({ elapsedMs: event.elapsedMs });
    else if (event.type === 'partial') onProgress({ text: event.text });
    else if (event.type === 'result') result = event.result;
    else refusal = voiceRefusal(event.status, JSON.stringify(event)).message;
  });
  const decoder = new TextDecoder();
  for await (const chunk of body) read(decoder.decode(chunk, { stream: true }));
  read(`${decoder.decode()}\n`);
  if (refusal) throw new Error(refusal);
  if (typeof result?.text !== 'string')
    throw new Error('The gateway stopped before it finished the transcription.');
  return result;
}

async function refusalMessage(response: Response): Promise<string> {
  const { message } = voiceRefusal(response.status, await response.text());
  return response.status === 401
    ? `${message} Voice needs a token or person sign-in: run \`farmslot login\`.`
    : message;
}

export function gatewayVoiceUpload(
  gatewayUrl: string,
  credentials: GatewayConnection['currentCredentials'],
): VoiceUpload {
  return async (wav, context, onProgress, signal) => {
    const encoded = encodeVoiceTranscriptionContext(context);
    const url = `${resolveGatewayHttpBase(gatewayUrl)}${VOICE_TRANSCRIBE_PATH}${encoded ? `?context=${encoded}` : ''}`;
    const token = (await credentials?.())?.token;
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'audio/wav',
          Accept: `${VOICE_EVENTS_MIME_TYPE}, application/json`,
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: wav,
        signal: AbortSignal.any([signal, timeout]),
      });
      if (!response.ok) throw new Error(await refusalMessage(response));
      // A gateway from before the events answers with one JSON document.
      const streamed = response.headers.get('Content-Type')?.startsWith(VOICE_EVENTS_MIME_TYPE);
      const { text } =
        streamed && response.body
          ? await readVoiceEvents(response.body, onProgress)
          : ((await response.json()) as VoiceTranscribeResult);
      if (!text?.trim()) throw new Error('No speech was recognized.');
      return text.trim();
    } catch (cause) {
      if (timeout.aborted) throw new Error('The gateway did not answer in time.', { cause });
      // fetch says only "fetch failed"; its cause names the refusal, DNS or certificate problem.
      if (cause instanceof TypeError && cause.cause instanceof Error)
        throw new Error(`Voice upload failed: ${cause.cause.message}`, { cause });
      throw cause;
    }
  };
}
