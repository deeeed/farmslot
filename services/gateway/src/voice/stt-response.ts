import type { IncomingMessage, ServerResponse } from 'node:http';

import type { VoiceTranscribeResult } from '@farmslot/protocol';
import {
  VOICE_EVENTS_MIME_TYPE,
  type VoiceTranscribeEvent,
  type VoiceTranscriptionProgress,
} from '@farmslot/protocol/voice';

import { VoiceSttHttpError } from './stt-error.js';

const HEARTBEAT_MS = 1_000;
const SSE_MIME_TYPE = 'text/event-stream';

export function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  if (res.writableEnded) return;
  if (!res.headersSent) {
    res.writeHead(statusCode, { 'Content-Type': 'application/json' });
  }
  res.end(JSON.stringify(payload));
}

/** How a request is answered: one JSON document, or events while the engine works. */
export interface VoiceSttResponder {
  /** The audio is here and the engine starts. A streamed answer begins now, as 200. */
  begin(): void;
  onProgress?: (progress: VoiceTranscriptionProgress) => void;
  result(result: VoiceTranscribeResult): void;
  fail(error: VoiceSttHttpError): void;
  /** Ends the heartbeat, on every way out. */
  close(): void;
}

const refusalOf = (error: VoiceSttHttpError) => ({
  error: error.code,
  message: error.message,
  ...(error.extra ?? {}),
});

function streamType(accept: string | undefined): string | null {
  const types = (accept ?? '').split(',').flatMap((range) => {
    const [type, ...parameters] = range.split(';').map((part) => part.trim().toLowerCase());
    // A quality of zero means: not this one.
    return parameters.some((parameter) => /^q=0(?:\.0*)?$/.test(parameter)) ? [] : [type];
  });
  return [VOICE_EVENTS_MIME_TYPE, SSE_MIME_TYPE].find((type) => types.includes(type)) ?? null;
}

/** Events only for a caller that names one of the two types in `Accept`. */
export function createVoiceSttResponder(
  req: IncomingMessage,
  res: ServerResponse,
): VoiceSttResponder {
  const type = streamType(req.headers.accept);
  if (!type)
    return {
      begin: () => undefined,
      result: (result) => sendJson(res, 200, result),
      fail: (error) => sendJson(res, error.statusCode, refusalOf(error)),
      close: () => undefined,
    };

  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const send = (event: VoiceTranscribeEvent) => {
    if (res.writableEnded || res.destroyed) return;
    const data = JSON.stringify(event);
    res.write(type === SSE_MIME_TYPE ? `event: ${event.type}\ndata: ${data}\n\n` : `${data}\n`);
  };
  return {
    begin() {
      const startedAt = Date.now();
      // A proxy that collects the answer would hold every event back until the end.
      res.writeHead(200, {
        'Content-Type': type,
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no',
      });
      const beat = () =>
        send({ type: 'progress', stage: 'transcribing', elapsedMs: Date.now() - startedAt });
      beat();
      heartbeat = setInterval(beat, HEARTBEAT_MS);
    },
    onProgress(progress) {
      if (progress.stage === 'transcribing' && progress.text)
        send({ type: 'partial', text: progress.text });
    },
    result(result) {
      send({ type: 'result', result });
      res.end();
    },
    fail(error) {
      // Before the stream began the status can still say it.
      if (!res.headersSent) return sendJson(res, error.statusCode, refusalOf(error));
      send({ type: 'error', status: error.statusCode, ...refusalOf(error) });
      res.end();
    },
    close: () => clearInterval(heartbeat),
  };
}
