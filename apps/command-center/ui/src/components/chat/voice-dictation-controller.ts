import type { ReactiveController, ReactiveControllerHost } from 'lit';

import {
  readVoiceEngineChoice,
  subscribeVoiceEngineChoice,
  type TranscribeVoice,
  type VoiceEngine,
} from './voice/voice-engine.js';
import {
  type MediaRecorderLike,
  type MediaStreamLike,
  resolveVoiceCapture,
  stopMediaStream,
  type VoiceCaptureDeps,
} from './voice/voice-recorder.js';

/** `needs_model`: the on-device engine is chosen but its model is not downloaded yet. */
export type VoiceDictationPhase =
  | 'idle'
  | 'needs_model'
  | 'requesting_mic'
  | 'recording'
  | 'transcribing'
  | 'error';

export type VoiceDictationTarget = 'draft' | 'new-prompt';

export interface VoiceDictationRuntimeDeps<
  TStream extends MediaStreamLike = MediaStream,
> extends VoiceCaptureDeps<TStream> {
  now?: () => number;
  setTimeoutImpl?: typeof setTimeout;
  clearTimeoutImpl?: typeof clearTimeout;
}

/** Merge a dictated transcript into an existing composer draft with clean spacing. */
export function mergeDictatedText(existingDraft: string, transcript: string): string {
  const trimmed = transcript.trim();
  if (!trimmed) return existingDraft;
  if (!existingDraft.trim()) return trimmed;
  if (/\s$/u.test(existingDraft)) return `${existingDraft}${trimmed}`;
  return `${existingDraft} ${trimmed}`;
}

function formatByteLimit(maxBytes: number): string {
  if (maxBytes >= 1024 * 1024) return `${(maxBytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.round(maxBytes / 1024)} KB`;
}

export class VoiceDictationController<
  TStream extends MediaStreamLike = MediaStream,
> implements ReactiveController {
  phase: VoiceDictationPhase = 'idle';
  startedAtMs = 0;
  maxDurationSec = 120;
  error: string | null = null;
  target: VoiceDictationTarget | null = null;

  private readonly host: ReactiveControllerHost;
  private readonly deps: VoiceDictationRuntimeDeps<TStream>;
  private opId = 0;
  private stream: MediaStreamLike | null = null;
  private recorder: MediaRecorderLike | null = null;
  private chunks: Blob[] = [];
  private activeMimeType = 'audio/webm';
  private activeEngine: VoiceEngine | null = null;
  private transcribe: TranscribeVoice | null = null;
  private stopChoice?: () => void;
  private activeOnTranscript: ((text: string) => void) | null = null;
  private maxDurationTimer: ReturnType<typeof setTimeout> | null = null;
  private abortController: AbortController | null = null;

  constructor(host: ReactiveControllerHost, deps: VoiceDictationRuntimeDeps<TStream> = {}) {
    this.host = host;
    this.deps = deps;
    host.addController(this);
  }

  hostConnected(): void {
    this.stopChoice = subscribeVoiceEngineChoice(() => {
      // The request for a model belongs to the engine that was chosen before.
      if (this.phase === 'needs_model') this.cancel();
      this.stopUnwantedUpload();
      this.updateHost();
    });
  }

  /** On device was chosen, here or in another tab, after this dictation began with the gateway. */
  private stopUnwantedUpload(): boolean {
    if (this.engineId !== 'gateway' || readVoiceEngineChoice() !== 'local') return false;
    const { target } = this;
    this.cancel();
    this.target = target;
    this.fail('Dictation stopped because On device was chosen. Press Mic to start again.');
    return true;
  }

  hostDisconnected(): void {
    this.stopChoice?.();
    this.cancel();
  }

  get active(): boolean {
    return (
      this.phase === 'requesting_mic' || this.phase === 'recording' || this.phase === 'transcribing'
    );
  }

  /** The engine of the running dictation. */
  get engineId(): VoiceEngine['id'] | null {
    return this.active ? (this.activeEngine?.id ?? null) : null;
  }

  /** Draws the engine that is chosen now. */
  showChoice(): void {
    this.updateHost();
  }

  private updateHost(): void {
    this.host.requestUpdate();
  }

  private clearTimers(): void {
    const clearTo = this.deps.clearTimeoutImpl ?? clearTimeout;
    if (this.maxDurationTimer !== null) {
      clearTo(this.maxDurationTimer);
      this.maxDurationTimer = null;
    }
  }

  private releaseRecordingHardware(): void {
    this.clearTimers();
    const rec = this.recorder;
    this.recorder = null;
    if (rec) {
      rec.ondataavailable = null;
      rec.onstop = null;
      rec.onerror = null;
      if (rec.state !== 'inactive') {
        try {
          rec.stop();
        } catch {
          // Recorder already stopped.
        }
      }
    }
    stopMediaStream(this.stream);
    this.stream = null;
  }

  private fail(message: string): void {
    this.transcribe = null; // It holds the on-device model.
    this.phase = 'error';
    this.error = message;
    this.updateHost();
  }

  async start(
    engine: VoiceEngine,
    target: VoiceDictationTarget,
    onTranscript: (text: string) => void,
  ): Promise<void> {
    if (this.active) return;
    this.target = target;
    const capture = resolveVoiceCapture(this.deps);
    const mimeType = capture?.selectMimeType(engine.acceptedMimeTypes);
    if (!capture || !mimeType) {
      this.fail('Voice recording is not supported in this browser.');
      return;
    }

    const currentOp = ++this.opId;
    this.phase = 'requesting_mic';
    this.error = null;
    this.startedAtMs = 0;
    this.maxDurationSec = engine.maxDurationSec;
    this.activeEngine = engine;
    this.activeOnTranscript = onTranscript;
    this.chunks = [];
    this.updateHost();

    let transcribe: TranscribeVoice | null;
    try {
      transcribe = await engine.prepare();
    } catch (err) {
      if (currentOp !== this.opId) return;
      this.fail(`Could not start dictation: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    if (currentOp !== this.opId) return;
    if (!transcribe) {
      this.phase = 'needs_model';
      this.updateHost();
      return;
    }
    this.transcribe = transcribe;

    let opened: Awaited<ReturnType<typeof capture.open>>;
    try {
      opened = await capture.open(mimeType, () => currentOp === this.opId);
    } catch (err) {
      if (currentOp !== this.opId) return;
      const message = err instanceof Error ? err.message : String(err);
      this.fail(
        /denied|notallowed/i.test(message)
          ? 'Microphone permission was denied.'
          : `Could not access microphone: ${message}`,
      );
      return;
    }
    if (!opened) return;
    const { stream, recorder } = opened;
    this.stream = stream;
    this.recorder = recorder;
    this.activeMimeType = recorder.mimeType || mimeType;

    recorder.ondataavailable = (event) => {
      if (currentOp !== this.opId) return;
      if (event.data && event.data.size > 0) {
        this.chunks.push(event.data);
      }
    };

    recorder.onerror = (event) => {
      if (currentOp !== this.opId) return;
      this.releaseRecordingHardware();
      this.fail(`Voice recording error: ${event.error?.message || 'Recording failed.'}`);
    };

    const now = this.deps.now ?? Date.now;
    this.startedAtMs = now();
    const setTo = this.deps.setTimeoutImpl ?? setTimeout;

    const maxDurationMs = Math.max(1000, engine.maxDurationSec * 1000);
    this.maxDurationTimer = setTo(() => {
      if (currentOp !== this.opId || this.phase !== 'recording') return;
      void this.stop();
    }, maxDurationMs);

    try {
      recorder.start(250);
    } catch (err) {
      this.releaseRecordingHardware();
      const message = err instanceof Error ? err.message : String(err);
      this.fail(`Could not start voice recorder: ${message}`);
      return;
    }

    this.phase = 'recording';
    this.updateHost();
  }

  async stop(): Promise<void> {
    const { transcribe, activeEngine: engine } = this;
    if (this.phase !== 'recording' || !this.recorder || !engine || !transcribe) return;

    const currentOp = this.opId;
    const recorder = this.recorder;
    const stream = this.stream;
    const onTranscript = this.activeOnTranscript;

    this.clearTimers();
    this.phase = 'transcribing';
    this.error = null;
    this.updateHost();

    try {
      await new Promise<void>((resolveStop, rejectStop) => {
        recorder.onstop = () => resolveStop();
        recorder.onerror = (event) =>
          rejectStop(new Error(event.error?.message || 'Recorder stop failed.'));
        try {
          if (recorder.state !== 'inactive') {
            recorder.stop();
          } else {
            resolveStop();
          }
        } catch (err) {
          rejectStop(err instanceof Error ? err : new Error(String(err)));
        }
      });
    } catch (err) {
      stopMediaStream(stream);
      this.stream = null;
      this.recorder = null;
      if (currentOp !== this.opId) return;
      this.fail(`Could not finish recording: ${err instanceof Error ? err.message : String(err)}`);
      return;
    } finally {
      recorder.ondataavailable = null;
      recorder.onstop = null;
      recorder.onerror = null;
      stopMediaStream(stream);
      this.stream = null;
      this.recorder = null;
    }

    if (currentOp !== this.opId) return;

    const mimeType = this.activeMimeType || 'audio/webm';
    const blob = new Blob(this.chunks, { type: mimeType });
    this.chunks = [];

    if (blob.size === 0) {
      this.fail('No audio was recorded. Try again.');
      return;
    }

    if (engine.maxBytes !== undefined && blob.size > engine.maxBytes) {
      this.fail(
        `Recording exceeds the ${formatByteLimit(engine.maxBytes)} gateway limit. Try a shorter dictation.`,
      );
      return;
    }

    if (this.stopUnwantedUpload()) return;

    const abortController = new AbortController();
    this.abortController = abortController;
    try {
      const text = (await transcribe(blob, abortController.signal)).trim();
      if (currentOp !== this.opId) return;
      if (!text) {
        this.fail('No speech detected. Try again.');
        return;
      }
      this.transcribe = null;
      this.phase = 'idle';
      this.startedAtMs = 0;
      this.target = null;
      this.updateHost();
      onTranscript?.(text);
    } catch (err) {
      // Cancelling moves on to the next operation, so its own abort never shows as an error.
      if (currentOp !== this.opId) return;
      this.fail(err instanceof Error ? err.message : String(err));
    } finally {
      if (this.abortController === abortController) {
        this.abortController = null;
      }
    }
  }

  cancel(): void {
    this.opId += 1;
    this.abortController?.abort();
    this.abortController = null;
    this.releaseRecordingHardware();
    this.chunks = [];
    this.activeOnTranscript = null;
    this.activeEngine = null;
    this.transcribe = null;
    const changed =
      this.phase !== 'idle' ||
      this.error !== null ||
      this.startedAtMs !== 0 ||
      this.target !== null;
    this.phase = 'idle';
    this.error = null;
    this.startedAtMs = 0;
    this.target = null;
    if (changed) this.updateHost();
  }

  dismissError(): void {
    if (this.phase !== 'error') return;
    this.phase = 'idle';
    this.error = null;
    this.target = null;
    this.updateHost();
  }
}
