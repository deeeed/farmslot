// The gateway's speech-to-text, behind the same shape as the engine in the browser.
import type { VoiceTranscribeResult } from '@farmslot/protocol';
import {
  createVoiceEventReader,
  encodeVoiceTranscriptionContext,
  VOICE_EVENTS_MIME_TYPE,
  VOICE_TRANSCRIBE_PATH,
  type VoiceRefusal,
  voiceRefusal,
  type VoiceTranscriber,
} from '@farmslot/protocol/voice';

import { gatewayHttpUpload, GatewayUploadTimeoutError } from '../../../utils/gateway-upload.js';

/** Longer than the gateway gives its own speech provider (60 s), with time for the upload. */
const TIMEOUT_MS = 120_000;

/** `retryable`: the gateway was away for a moment, so the same request may work soon. */
export class VoiceTranscriptionError extends Error {
  readonly retryable: boolean;

  constructor({ message, retryable }: VoiceRefusal, options?: ErrorOptions) {
    super(message, options);
    this.retryable = retryable;
  }
}

export function gatewayTranscriber(upload = gatewayHttpUpload): VoiceTranscriber<Blob> {
  return async (audio, context, onProgress, signal) => {
    const encoded = encodeVoiceTranscriptionContext(context);
    let result: VoiceTranscribeResult | undefined;
    let refusal: VoiceRefusal | undefined;
    const readEvents = createVoiceEventReader((event) => {
      if (event.type === 'partial') onProgress?.({ stage: 'transcribing', text: event.text });
      else if (event.type === 'result') result = event.result;
      else if (event.type === 'error') refusal = voiceRefusal(event.status, JSON.stringify(event));
    });
    let unreadable: unknown;
    let response;
    try {
      response = await upload(`${VOICE_TRANSCRIBE_PATH}${encoded ? `?context=${encoded}` : ''}`, {
        // A gateway from before the events answers with one JSON document.
        headers: {
          'Content-Type': audio.type,
          Accept: `${VOICE_EVENTS_MIME_TYPE}, application/json`,
        },
        body: audio,
        signal: signal ?? new AbortController().signal,
        timeoutMs: TIMEOUT_MS,
        onText: (text, contentType) => {
          if (!contentType.startsWith(VOICE_EVENTS_MIME_TYPE)) return;
          try {
            readEvents(text);
          } catch (cause) {
            unreadable = cause; // Reported once the answer has ended.
          }
        },
        onSent: (fraction) =>
          onProgress?.(
            fraction === 1 ? { stage: 'transcribing' } : { stage: 'uploading', fraction },
          ),
      });
    } catch (cause) {
      if (signal?.aborted) throw cause;
      throw new VoiceTranscriptionError(
        {
          message: `Voice upload failed: ${cause instanceof Error ? cause.message : String(cause)}`,
          retryable: !(cause instanceof GatewayUploadTimeoutError),
        },
        { cause },
      );
    }
    if (response.status !== 200)
      throw new VoiceTranscriptionError(voiceRefusal(response.status, response.body));
    try {
      if (unreadable) throw unreadable;
      if (!response.contentType.startsWith(VOICE_EVENTS_MIME_TYPE))
        result = JSON.parse(response.body) as VoiceTranscribeResult;
    } catch (cause) {
      const message = 'The gateway returned an unreadable transcription.';
      throw new VoiceTranscriptionError({ message, retryable: false }, { cause });
    }
    if (refusal) throw new VoiceTranscriptionError(refusal);
    // The gateway stopped between the first event and the last.
    if (typeof result?.text !== 'string')
      throw new VoiceTranscriptionError({
        message: 'The gateway stopped before it finished the transcription.',
        retryable: true,
      });
    return result;
  };
}
