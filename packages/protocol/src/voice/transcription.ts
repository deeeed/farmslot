// What every speech engine takes and gives, wherever it runs.
import type { VoiceTranscribeResult } from '../rpc/gateway.js';

/** A phrase as an engine hears it, and what to write for it. */
export interface VoiceReplacement {
  heard: string;
  written: string;
}

/** What the speaker is likely to say. No engine needs it; each uses the parts it can. */
export interface VoiceTranscriptionContext {
  /** A language tag such as `en`. */
  language?: string;
  /** Names to expect, as they are written: repos, branches, nodes, slots. */
  keywords?: readonly string[];
  replacements?: readonly VoiceReplacement[];
  /** One short sentence about the conversation, for engines that take a prompt. */
  contextHint?: string;
}

export type VoiceTranscriptionProgress =
  /** `fraction` is null while the size is not known. */
  | { stage: 'uploading'; fraction: number | null }
  /** `text` is all that is recognized so far, from engines that say so while they work. */
  | { stage: 'transcribing'; text?: string };

export interface VoiceTranscription {
  text: string;
  language?: string;
  durationMs?: number;
}

/**
 * The one shape of a speech engine: the gateway's providers, and those on a phone or in a browser.
 * An engine that cannot be biased ignores `context` and runs at its own speed.
 */
export type VoiceTranscriber<TAudio, TResult extends VoiceTranscription = VoiceTranscription> = (
  audio: TAudio,
  context: VoiceTranscriptionContext,
  onProgress?: (progress: VoiceTranscriptionProgress) => void,
  signal?: AbortSignal,
) => Promise<TResult>;

export const VOICE_TRANSCRIBE_PATH = '/api/voice/transcribe';

/** `Accept` value that asks the gateway for one `VoiceTranscribeEvent` per line. */
export const VOICE_EVENTS_MIME_TYPE = 'application/x-ndjson';

/** What `POST /api/voice/transcribe` streams to a caller that asked for it, ending in one of the last two. */
export type VoiceTranscribeEvent =
  /** Sent about every second, so a caller can tell a slow answer from a lost one. */
  | { type: 'progress'; stage: 'transcribing'; elapsedMs: number }
  | { type: 'partial'; text: string }
  | { type: 'result'; result: VoiceTranscribeResult }
  | { type: 'error'; status: number; error: string; message: string };

/** Splits streamed text into events; a line may arrive in pieces. */
export function createVoiceEventReader(
  onEvent: (event: VoiceTranscribeEvent) => void,
): (chunk: string) => void {
  let rest = '';
  return (chunk) => {
    const lines = (rest + chunk).split('\n');
    rest = lines.pop() ?? '';
    for (const line of lines) if (line.trim()) onEvent(JSON.parse(line) as VoiceTranscribeEvent);
  };
}

/** A gateway that restarts refuses connections for a moment: these waits usually outlast it. */
export const VOICE_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_500];

/** Answers of a running gateway that no retry changes, although it sends them as 503. */
const SETTLED_ERROR_CODES = new Set(['VOICE_STT_DISABLED', 'VOICE_STT_MISCONFIGURED']);

export interface VoiceRefusal {
  message: string;
  /** The gateway is restarting, so the same request may work in a moment. */
  retryable: boolean;
}

/** Reads a refusal of the voice endpoint, or the error page of a proxy before it. */
export function voiceRefusal(status: number, body: string): VoiceRefusal {
  let answer: { message?: unknown; error?: unknown } | null;
  try {
    answer = JSON.parse(body) as { message?: unknown; error?: unknown } | null;
  } catch {
    answer = null; // A proxy's page is not JSON; the status then says what is known.
  }
  const message = typeof answer?.message === 'string' ? answer.message.trim() : '';
  const code = typeof answer?.error === 'string' ? answer.error : '';
  return {
    message: message || `Gateway voice transcription failed (HTTP ${status}).`,
    retryable: (status === 502 || status === 503) && !SETTLED_ERROR_CODES.has(code),
  };
}
