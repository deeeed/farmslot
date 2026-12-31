// Opens the microphone and hands over what it records. Transcribing is the clip store's work.
import type { ReactiveController, ReactiveControllerHost } from 'lit';

import type { VoiceTranscriber } from '@farmslot/protocol/voice';

import { subscribeShortcutBindings } from '../../utils/keyboard-shortcuts-live.js';

import {
  diagnoseMicrophone,
  ENGINE_UNAVAILABLE,
  type MicrophoneProblem,
  type MicrophoneSurroundings,
  readMicrophoneSurroundings,
} from './voice/microphone-problem.js';
import { CHOSE_ON_DEVICE } from './voice/voice-clip-store.js';
import {
  readVoiceEngineChoice,
  subscribeVoiceEngineChoice,
  type VoiceEngine,
  type VoiceEngineId,
} from './voice/voice-engine.js';
import {
  type MediaRecorderLike,
  type MediaStreamLike,
  resolveVoiceCapture,
  stopMediaStream,
  type VoiceCapture,
  type VoiceCaptureDeps,
} from './voice/voice-recorder.js';

/** `needs_model`: the on-device engine is chosen but its model is not downloaded yet. */
export type VoiceDictationPhase =
  | 'idle'
  | 'needs_model'
  | 'requesting_mic'
  | 'recording'
  | 'stopping'
  | 'error';

export type VoiceDictationTarget = 'draft' | 'new-prompt';

/** A finished recording, for whoever keeps it. */
export interface RecordedVoice {
  audio: Blob;
  durationMs: number;
  /** The name of the device that recorded it. */
  microphone: string;
  engine: VoiceEngineId;
  /** The engine as it was made ready before the microphone opened. */
  transcribe: VoiceTranscriber<Blob>;
  /** Why it ended without the user asking. */
  interruption?: string;
}

export type KeepRecording = (recording: RecordedVoice) => void;

export interface VoiceDictationRuntimeDeps<
  TStream extends MediaStreamLike = MediaStream,
> extends VoiceCaptureDeps<TStream> {
  now?: () => number;
  setTimeoutImpl?: typeof setTimeout;
  clearTimeoutImpl?: typeof clearTimeout;
  surroundings?: () => Promise<MicrophoneSurroundings>;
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

interface ActiveRecording {
  engine: VoiceEngine;
  transcribe: VoiceTranscriber<Blob>;
  keep: KeepRecording;
  stream: MediaStreamLike;
  recorder: MediaRecorderLike;
  microphone: string;
  mimeType: string;
  chunks: Blob[];
  startedAtMs: number;
  timer: ReturnType<typeof setTimeout>;
}

/** The one dictation under way on this page: every chat and text field has its own controller. */
let current: Pick<VoiceDictationController, 'active' | 'stop' | 'leave'> | null = null;

export function activeDictation(): typeof current {
  return current?.active ? current : null;
}

/** Ends and keeps the dictation of another chat or field before this one begins. */
function takeOver(dictation: NonNullable<typeof current>): void {
  activeDictation()?.leave('Recording stopped when another one began. It is safe.');
  current = dictation;
}

const messageOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

const recorderProblem = (message: string): MicrophoneProblem => ({ kind: 'unknown', message });

export class VoiceDictationController<
  TStream extends MediaStreamLike = MediaStream,
> implements ReactiveController {
  phase: VoiceDictationPhase = 'idle';
  startedAtMs = 0;
  maxDurationSec = 120;
  problem: MicrophoneProblem | null = null;
  target: VoiceDictationTarget | null = null;

  private opId = 0;
  private recording: ActiveRecording | null = null;
  private lastStart: Parameters<VoiceDictationController['start']> | null = null;
  private engine: VoiceEngineId | null = null;
  private stopChoice?: () => void;
  private stopBindings?: () => void;

  constructor(
    private readonly host: ReactiveControllerHost,
    private readonly deps: VoiceDictationRuntimeDeps<TStream> = {},
  ) {
    host.addController(this);
  }

  hostConnected(): void {
    this.stopChoice = subscribeVoiceEngineChoice(() => {
      // The request for a model belongs to the engine that was chosen before.
      if (this.phase === 'needs_model' || this.problem?.kind === 'engine-unavailable')
        this.cancel();
      if (this.gatewayUnwanted()) this.leave(CHOSE_ON_DEVICE);
      this.host.requestUpdate();
    });
    // The button's tooltip names the shortcut.
    this.stopBindings = subscribeShortcutBindings(() => this.host.requestUpdate());
  }

  hostDisconnected(): void {
    this.stopChoice?.();
    this.stopBindings?.();
    this.leave('Recording stopped when you left the conversation. Your recording is safe.');
  }

  get active(): boolean {
    return (
      this.phase === 'requesting_mic' || this.phase === 'recording' || this.phase === 'stopping'
    );
  }

  /** What the microphone hears while it records. */
  get stream(): MediaStreamLike | null {
    return this.recording?.stream ?? null;
  }

  /** On device was chosen, here or in another tab, after this dictation began with the gateway. */
  private gatewayUnwanted(): boolean {
    return this.active && this.engine === 'gateway' && readVoiceEngineChoice() === 'local';
  }

  /** Draws the engine that is chosen now. */
  showChoice(): void {
    this.host.requestUpdate();
  }

  /** The chosen engine does not run here, and only the user may choose the other. */
  explainEngine(target: VoiceDictationTarget, problem = ENGINE_UNAVAILABLE): void {
    if (this.active) return;
    this.opId += 1;
    this.target = target;
    this.lastStart = null;
    this.settle('error', problem);
  }

  private settle(
    phase: 'idle' | 'needs_model' | 'error',
    problem: MicrophoneProblem | null = null,
  ): void {
    this.phase = phase;
    this.problem = problem;
    this.startedAtMs = 0;
    if (current === this) current = null;
    if (phase === 'idle') this.target = null;
    this.host.requestUpdate();
  }

  async start(
    engine: VoiceEngine,
    target: VoiceDictationTarget,
    keep: KeepRecording,
  ): Promise<void> {
    if (this.active) return;
    takeOver(this);
    const op = ++this.opId;
    this.lastStart = [engine, target, keep];
    this.target = target;
    this.engine = engine.id;
    this.problem = null;
    this.maxDurationSec = engine.maxDurationSec;
    this.phase = 'requesting_mic';
    this.host.requestUpdate();

    const capture = resolveVoiceCapture(this.deps);
    const mimeType = capture?.selectMimeType(engine.acceptedMimeTypes);
    if (!capture || !mimeType) return this.explain(op, null);
    try {
      const transcribe = await engine.prepare();
      if (op !== this.opId) return;
      if (!transcribe) return this.settle('needs_model');
      await this.record(op, capture, mimeType, { engine, transcribe, keep });
    } catch (cause) {
      if (op === this.opId)
        this.settle('error', recorderProblem(`Could not start dictation: ${messageOf(cause)}`));
    }
  }

  /** Repeats the attempt that failed. */
  retry(): void {
    if (this.phase === 'error' && this.lastStart) void this.start(...this.lastStart);
  }

  private async explain(op: number, cause: unknown): Promise<void> {
    const around = await (this.deps.surroundings ?? readMicrophoneSurroundings)();
    if (op === this.opId) this.settle('error', diagnoseMicrophone(cause, around));
  }

  private async record(
    op: number,
    capture: VoiceCapture,
    mimeType: string,
    wanted: Pick<ActiveRecording, 'engine' | 'transcribe' | 'keep'>,
  ): Promise<void> {
    let opened: Awaited<ReturnType<VoiceCapture['open']>>;
    try {
      opened = await capture.open(mimeType, () => op === this.opId);
    } catch (cause) {
      if (op === this.opId) await this.explain(op, cause);
      return;
    }
    if (!opened) return;
    const { stream, recorder, microphone } = opened;
    const chunks: Blob[] = [];
    recorder.ondataavailable = ({ data }) => {
      if (data.size > 0) chunks.push(data);
    };
    // Its last sound comes after the error and before the stop, so the stop ends the recording.
    let ended = 'Recording stopped because the microphone went away.';
    recorder.onerror = ({ error }) => {
      ended = `Recording stopped: ${error?.message || 'the recorder failed'}.`;
    };
    recorder.onstop = () => void this.finish(ended);
    try {
      recorder.start(250);
    } catch (cause) {
      stopMediaStream(stream);
      throw cause;
    }
    const startedAtMs = (this.deps.now ?? Date.now)();
    const timer = (this.deps.setTimeoutImpl ?? setTimeout)(
      () => void this.stop(),
      Math.max(1_000, wanted.engine.maxDurationSec * 1_000),
    );
    this.recording = {
      ...wanted,
      ...{ stream, recorder, microphone, chunks, startedAtMs, timer },
      mimeType: recorder.mimeType || mimeType,
    };
    this.startedAtMs = startedAtMs;
    this.phase = 'recording';
    this.host.requestUpdate();
  }

  /** Ends the recording and hands it over; the composer is free again at once. */
  stop(): Promise<void> {
    return this.finish(this.gatewayUnwanted() ? CHOSE_ON_DEVICE : undefined);
  }

  /** The view goes elsewhere: what is recorded is kept, and waits for the user's choice. */
  leave(interruption: string): void {
    if (this.recording) void this.finish(interruption);
    else if (this.phase !== 'stopping') this.cancel();
  }

  private async finish(interruption?: string): Promise<void> {
    const { recording } = this;
    if (!recording) return;
    this.recording = null;
    (this.deps.clearTimeoutImpl ?? clearTimeout)(recording.timer);
    const op = ++this.opId;
    this.phase = 'stopping';
    this.host.requestUpdate();
    const { recorder, engine, transcribe, chunks } = recording;
    const durationMs = (this.deps.now ?? Date.now)() - recording.startedAtMs;
    const stopped = stopRecorder(recorder);
    // At once, as another field may open the microphone next. The recorder has all its sound.
    stopMediaStream(recording.stream);
    const failure = await stopped;
    if (op !== this.opId) return; // Cancelled while the recorder wrote its last sound.
    const audio = new Blob(chunks, { type: recording.mimeType });
    if (audio.size > 0) {
      const tooLarge =
        engine.maxBytes !== undefined && audio.size > engine.maxBytes
          ? `Too large for the gateway, which takes ${formatByteLimit(engine.maxBytes)}. Transcribe it locally.`
          : undefined;
      recording.keep({
        ...{ audio, durationMs, transcribe, microphone: recording.microphone },
        engine: engine.id,
        interruption: interruption ?? failure ?? tooLarge,
      });
    }
    if (audio.size > 0) this.settle('idle');
    else this.settle('error', recorderProblem(failure ?? 'No audio was recorded. Try again.'));
  }

  /** The user gives up: nothing is kept. */
  cancel(): void {
    this.opId += 1;
    const { recording } = this;
    this.recording = null;
    if (recording) {
      (this.deps.clearTimeoutImpl ?? clearTimeout)(recording.timer);
      void stopRecorder(recording.recorder);
      stopMediaStream(recording.stream);
    }
    if (this.phase !== 'idle') this.settle('idle');
  }

  dismissError(): void {
    if (this.phase === 'error') this.settle('idle');
  }
}

/** What a view uses of a controller, whichever recorder is behind it. */
export type VoiceDictationControls = Pick<VoiceDictationController, keyof VoiceDictationController>;

/** Resolves once the recorder has given its last data, with what went wrong if anything did. */
async function stopRecorder(recorder: MediaRecorderLike): Promise<string | undefined> {
  let failure: string | undefined;
  if (recorder.state !== 'inactive') {
    await new Promise<void>((resolve) => {
      recorder.onstop = resolve;
      recorder.onerror = ({ error }) => {
        failure = `Could not finish the recording: ${error?.message || 'the recorder failed'}.`;
      };
      try {
        recorder.stop();
      } catch (cause) {
        failure = `Could not finish the recording: ${messageOf(cause)}`;
        resolve();
      }
    });
  }
  recorder.ondataavailable = null;
  recorder.onstop = null;
  recorder.onerror = null;
  return failure;
}
