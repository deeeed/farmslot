import {
  html,
  LitElement,
  nothing,
  type ReactiveController,
  type ReactiveControllerHost,
  type TemplateResult,
} from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import type { GatewayVoiceSttCapability, VoiceTranscribeResult } from '@farmslot/protocol';

import { gatewayHttpFetch } from '../../utils/gateway-origin.js';

export const VOICE_RECORDING_MIME_CANDIDATES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4',
] as const;

export type VoiceDictationPhase =
  | 'idle'
  | 'requesting_mic'
  | 'recording'
  | 'transcribing'
  | 'error';

export type VoiceDictationTarget = 'draft' | 'new-prompt';

export interface MediaTrackLike {
  stop(): void;
}

export interface MediaStreamLike {
  getTracks(): MediaTrackLike[];
}

export interface MediaRecorderLike {
  readonly state: string;
  readonly mimeType?: string;
  ondataavailable: ((event: { data: Blob }) => void) | null;
  onstop: (() => void) | null;
  onerror: ((event: { error?: { message?: string } }) => void) | null;
  start(timeslice?: number): void;
  stop(): void;
}

export interface VoiceRecorderFactory<TStream extends MediaStreamLike = MediaStream> {
  isTypeSupported?: (mimeType: string) => boolean;
  create: (
    stream: TStream,
    options: { mimeType: string; audioBitsPerSecond?: number },
  ) => MediaRecorderLike;
}

export interface VoiceDictationRuntimeDeps<TStream extends MediaStreamLike = MediaStream> {
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<TStream>;
  recorderFactory?: VoiceRecorderFactory<TStream> | null;
  fetchImpl?: (pathOrUrl: string, init?: RequestInit) => Promise<Response>;
  now?: () => number;
  setTimeoutImpl?: typeof setTimeout;
  clearTimeoutImpl?: typeof clearTimeout;
}

function baseMimeType(mime: string): string {
  return mime.split(';', 1)[0]?.trim().toLowerCase() ?? '';
}

function adaptNativeMediaRecorder(native: MediaRecorder): MediaRecorderLike {
  const adapter: MediaRecorderLike = {
    get state() {
      return native.state;
    },
    get mimeType() {
      return native.mimeType;
    },
    ondataavailable: null,
    onstop: null,
    onerror: null,
    start(timeslice?: number) {
      native.start(timeslice);
    },
    stop() {
      native.stop();
    },
  };

  native.ondataavailable = (event: BlobEvent) => {
    adapter.ondataavailable?.({ data: event.data });
  };
  native.onstop = () => {
    adapter.onstop?.();
  };
  native.onerror = (event: Event) => {
    const maybeError = 'error' in event ? event.error : undefined;
    const message =
      maybeError instanceof Error
        ? maybeError.message
        : typeof maybeError === 'object' &&
            maybeError !== null &&
            'message' in maybeError &&
            typeof maybeError.message === 'string'
          ? maybeError.message
          : undefined;
    adapter.onerror?.({ error: message ? { message } : undefined });
  };

  return adapter;
}

function defaultVoiceRecorderFactory(): VoiceRecorderFactory<MediaStream> | null {
  if (typeof MediaRecorder !== 'function') return null;
  return {
    isTypeSupported: (mimeType) =>
      typeof MediaRecorder.isTypeSupported === 'function'
        ? MediaRecorder.isTypeSupported(mimeType)
        : true,
    create: (stream, options) => adaptNativeMediaRecorder(new MediaRecorder(stream, options)),
  };
}

function resolveRecorderFactory<TStream extends MediaStreamLike>(
  deps?: Pick<VoiceDictationRuntimeDeps<TStream>, 'recorderFactory'>,
): VoiceRecorderFactory<TStream> | VoiceRecorderFactory<MediaStream> | null {
  if (deps && 'recorderFactory' in deps) return deps.recorderFactory ?? null;
  return defaultVoiceRecorderFactory();
}

function resolveGetUserMedia<TStream extends MediaStreamLike>(
  deps?: Pick<VoiceDictationRuntimeDeps<TStream>, 'getUserMedia'>,
):
  | ((constraints: MediaStreamConstraints) => Promise<TStream>)
  | ((constraints: MediaStreamConstraints) => Promise<MediaStream>)
  | null {
  if (deps && 'getUserMedia' in deps) return deps.getUserMedia ?? null;
  if (
    typeof navigator !== 'undefined' &&
    typeof navigator.mediaDevices?.getUserMedia === 'function'
  ) {
    return (constraints) => navigator.mediaDevices.getUserMedia(constraints);
  }
  return null;
}

/** Pick the highest-priority compressed audio MIME type supported by both browser and gateway. */
export function selectSupportedVoiceMimeType(
  acceptedMimeTypes?: readonly string[] | null,
  recorderFactory: Pick<
    VoiceRecorderFactory<MediaStreamLike>,
    'isTypeSupported'
  > | null = defaultVoiceRecorderFactory(),
): string | null {
  if (!recorderFactory) return null;
  const accepted =
    acceptedMimeTypes && acceptedMimeTypes.length > 0
      ? new Set(acceptedMimeTypes.map((m) => baseMimeType(m)))
      : null;

  for (const candidate of VOICE_RECORDING_MIME_CANDIDATES) {
    if (accepted && !accepted.has(baseMimeType(candidate))) continue;
    if (typeof recorderFactory.isTypeSupported === 'function') {
      if (recorderFactory.isTypeSupported(candidate)) return candidate;
    } else {
      return candidate;
    }
  }
  return null;
}

/** True only when gateway voice STT is explicitly enabled AND the browser can record compressed audio. */
export function isBrowserVoiceDictationSupported<TStream extends MediaStreamLike = MediaStream>(
  capability: GatewayVoiceSttCapability | null | undefined,
  deps?: Pick<VoiceDictationRuntimeDeps<TStream>, 'getUserMedia' | 'recorderFactory'>,
): boolean {
  if (!capability || capability.enabled !== true) return false;
  const getUserMedia = resolveGetUserMedia(deps);
  if (!getUserMedia) return false;
  const recorderFactory = resolveRecorderFactory(deps);
  return selectSupportedVoiceMimeType(capability.acceptedMimeTypes, recorderFactory) !== null;
}

/** Merge a dictated transcript into an existing composer draft with clean spacing. */
export function mergeDictatedText(existingDraft: string, transcript: string): string {
  const trimmed = transcript.trim();
  if (!trimmed) return existingDraft;
  if (!existingDraft.trim()) return trimmed;
  if (/\s$/u.test(existingDraft)) return `${existingDraft}${trimmed}`;
  return `${existingDraft} ${trimmed}`;
}

/** Format milliseconds as M:SS for the live recording indicator. */
export function formatVoiceElapsed(elapsedMs: number): string {
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return '0:00';
  const totalSeconds = Math.floor(elapsedMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

function formatByteLimit(maxBytes: number): string {
  if (maxBytes >= 1024 * 1024) return `${(maxBytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.round(maxBytes / 1024)} KB`;
}

function stopMediaStream(stream: MediaStreamLike | null): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Ignore already-stopped track errors during cleanup.
    }
  }
}

/**
 * Isolated light-DOM recording timer so the 250 ms clock ticks without re-rendering
 * the parent native chat view and its transcript timeline.
 */
@customElement('voice-dictation-timer')
export class VoiceDictationTimerElement extends LitElement {
  @property({ type: Number }) startedAtMs = 0;
  @property({ type: Number }) maxDurationSec = 120;
  @state() private elapsedMs = 0;
  private timer: ReturnType<typeof setInterval> | null = null;

  protected override createRenderRoot() {
    return this;
  }

  override connectedCallback(): void {
    super.connectedCallback();
    this.syncElapsed();
    this.timer = setInterval(() => this.syncElapsed(), 250);
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private syncElapsed(): void {
    this.elapsedMs = this.startedAtMs > 0 ? Math.max(0, Date.now() - this.startedAtMs) : 0;
  }

  override render() {
    return html`<span class="voice-timer" data-testid="native-voice-timer">
      Recording ${formatVoiceElapsed(this.elapsedMs)} /
      ${formatVoiceElapsed(this.maxDurationSec * 1000)}
    </span>`;
  }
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
  private activeCapability: GatewayVoiceSttCapability | null = null;
  private activeOnTranscript: ((text: string) => void) | null = null;
  private maxDurationTimer: ReturnType<typeof setTimeout> | null = null;
  private abortController: AbortController | null = null;

  constructor(host: ReactiveControllerHost, deps: VoiceDictationRuntimeDeps<TStream> = {}) {
    this.host = host;
    this.deps = deps;
    host.addController(this);
  }

  hostConnected(): void {}

  hostDisconnected(): void {
    this.cancel();
  }

  get active(): boolean {
    return (
      this.phase === 'requesting_mic' || this.phase === 'recording' || this.phase === 'transcribing'
    );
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

  async start(
    capability: GatewayVoiceSttCapability | null | undefined,
    target: VoiceDictationTarget,
    onTranscript: (text: string) => void,
  ): Promise<void> {
    if (this.active) return;
    if (!capability?.enabled) {
      this.phase = 'error';
      this.target = target;
      this.error = 'Gateway voice dictation is not enabled.';
      this.updateHost();
      return;
    }

    const customGetUserMedia = this.deps.getUserMedia;
    const customFactory = this.deps.recorderFactory;
    const usingCustom = customGetUserMedia !== undefined || customFactory !== undefined;

    const nativeGetUserMedia =
      !usingCustom &&
      typeof navigator !== 'undefined' &&
      typeof navigator.mediaDevices?.getUserMedia === 'function'
        ? (constraints: MediaStreamConstraints) => navigator.mediaDevices.getUserMedia(constraints)
        : null;
    const nativeFactory = !usingCustom ? defaultVoiceRecorderFactory() : null;

    const mimeType = selectSupportedVoiceMimeType(
      capability.acceptedMimeTypes,
      usingCustom ? (customFactory ?? null) : nativeFactory,
    );
    if (
      !mimeType ||
      (usingCustom && (!customGetUserMedia || !customFactory)) ||
      (!usingCustom && (!nativeGetUserMedia || !nativeFactory))
    ) {
      this.phase = 'error';
      this.target = target;
      this.error = 'Voice recording is not supported in this browser.';
      this.updateHost();
      return;
    }

    const currentOp = ++this.opId;
    this.phase = 'requesting_mic';
    this.target = target;
    this.error = null;
    this.startedAtMs = 0;
    this.maxDurationSec = capability.maxDurationSec;
    this.activeCapability = capability;
    this.activeOnTranscript = onTranscript;
    this.activeMimeType = mimeType;
    this.chunks = [];
    this.updateHost();

    const constraints: MediaStreamConstraints = {
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
      },
    };

    let recorder: MediaRecorderLike;
    let streamForCleanup: MediaStreamLike | null = null;
    try {
      if (usingCustom && customGetUserMedia && customFactory) {
        const stream = await customGetUserMedia(constraints);
        if (currentOp !== this.opId) {
          stopMediaStream(stream);
          return;
        }
        streamForCleanup = stream;
        try {
          recorder = customFactory.create(stream, { mimeType, audioBitsPerSecond: 32_000 });
        } catch {
          recorder = customFactory.create(stream, { mimeType });
        }
      } else if (nativeGetUserMedia && nativeFactory) {
        const stream = await nativeGetUserMedia(constraints);
        if (currentOp !== this.opId) {
          stopMediaStream(stream);
          return;
        }
        streamForCleanup = stream;
        try {
          recorder = nativeFactory.create(stream, { mimeType, audioBitsPerSecond: 32_000 });
        } catch {
          recorder = nativeFactory.create(stream, { mimeType });
        }
      } else {
        return;
      }
    } catch (err) {
      stopMediaStream(streamForCleanup);
      if (currentOp !== this.opId) return;
      const message = err instanceof Error ? err.message : String(err);
      this.phase = 'error';
      this.error = /denied|notallowed/i.test(message)
        ? 'Microphone permission was denied.'
        : `Could not access microphone: ${message}`;
      this.updateHost();
      return;
    }

    this.stream = streamForCleanup;
    this.recorder = recorder;
    this.chunks = [];
    this.activeMimeType = recorder.mimeType || mimeType;

    recorder.ondataavailable = (event) => {
      if (currentOp !== this.opId) return;
      if (event.data && event.data.size > 0) {
        this.chunks.push(event.data);
      }
    };

    recorder.onerror = (event) => {
      if (currentOp !== this.opId) return;
      const detail = event.error?.message || 'Recording failed.';
      this.releaseRecordingHardware();
      this.phase = 'error';
      this.error = `Voice recording error: ${detail}`;
      this.updateHost();
    };

    const now = this.deps.now ?? Date.now;
    this.startedAtMs = now();
    const setTo = this.deps.setTimeoutImpl ?? setTimeout;

    const maxDurationMs = Math.max(1000, capability.maxDurationSec * 1000);
    this.maxDurationTimer = setTo(() => {
      if (currentOp !== this.opId || this.phase !== 'recording') return;
      void this.stop();
    }, maxDurationMs);

    try {
      recorder.start(250);
    } catch (err) {
      this.releaseRecordingHardware();
      const message = err instanceof Error ? err.message : String(err);
      this.phase = 'error';
      this.error = `Could not start voice recorder: ${message}`;
      this.updateHost();
      return;
    }

    this.phase = 'recording';
    this.updateHost();
  }

  async stop(): Promise<void> {
    if (this.phase !== 'recording' || !this.recorder) return;

    const currentOp = this.opId;
    const recorder = this.recorder;
    const stream = this.stream;
    const capability = this.activeCapability;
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
      this.phase = 'error';
      this.error = `Could not finish recording: ${err instanceof Error ? err.message : String(err)}`;
      this.updateHost();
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
      this.phase = 'error';
      this.error = 'No audio was recorded. Try again.';
      this.updateHost();
      return;
    }

    if (capability && blob.size > capability.maxBytes) {
      this.phase = 'error';
      this.error = `Recording exceeds the ${formatByteLimit(capability.maxBytes)} gateway limit. Try a shorter dictation.`;
      this.updateHost();
      return;
    }

    const abortController = new AbortController();
    this.abortController = abortController;
    const fetchImpl = this.deps.fetchImpl ?? gatewayHttpFetch;

    try {
      const response = await fetchImpl('/api/voice/transcribe', {
        method: 'POST',
        headers: { 'Content-Type': mimeType },
        body: blob,
        signal: abortController.signal,
      });

      if (currentOp !== this.opId) return;

      if (!response.ok) {
        let message = `Voice transcription failed (HTTP ${response.status}).`;
        try {
          const errPayload = (await response.json()) as { message?: string; error?: string };
          if (errPayload?.message) message = errPayload.message;
        } catch {
          // Keep HTTP status fallback.
        }
        this.phase = 'error';
        this.error = message;
        this.updateHost();
        return;
      }

      const payload = (await response.json()) as VoiceTranscribeResult;
      if (currentOp !== this.opId) return;

      const text = typeof payload?.text === 'string' ? payload.text.trim() : '';
      if (!text) {
        this.phase = 'error';
        this.error = 'No speech detected. Try again.';
        this.updateHost();
        return;
      }

      this.phase = 'idle';
      this.error = null;
      this.startedAtMs = 0;
      this.target = null;
      this.updateHost();
      onTranscript?.(text);
    } catch (err) {
      if (currentOp !== this.opId) return;
      if (err instanceof Error && err.name === 'AbortError') return;
      this.phase = 'error';
      this.error = `Voice transcription request failed: ${err instanceof Error ? err.message : String(err)}`;
      this.updateHost();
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
    this.activeCapability = null;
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

export function renderVoiceDictationButton(params: {
  supported: boolean;
  controller: VoiceDictationController;
  target: VoiceDictationTarget;
  disabled: boolean;
  testId: string;
  onStart: () => void;
}): TemplateResult | typeof nothing {
  if (!params.supported) return nothing;
  const isTarget = params.controller.target === params.target;
  const isRecording = isTarget && params.controller.phase === 'recording';
  const isBusy =
    params.controller.phase === 'requesting_mic' ||
    params.controller.phase === 'transcribing' ||
    (params.controller.phase === 'recording' && !isTarget);

  return html`<button
    type="button"
    class="voice-btn ${isRecording ? 'voice-btn--recording' : ''}"
    data-testid=${params.testId}
    aria-label=${isRecording ? 'Stop voice dictation' : 'Dictate message via gateway'}
    data-tooltip=${isRecording
      ? 'Stop recording and transcribe'
      : 'Dictate compressed voice clip via gateway'}
    ?disabled=${params.disabled || isBusy}
    @click=${() => {
      if (isRecording) {
        void params.controller.stop();
      } else {
        params.onStart();
      }
    }}
  >
    ${isRecording
      ? 'Stop Mic'
      : params.controller.phase === 'transcribing' && isTarget
        ? 'Transcribing…'
        : 'Mic'}
  </button>`;
}

export function renderVoiceDictationBar(params: {
  controller: VoiceDictationController;
  target: VoiceDictationTarget;
}): TemplateResult | typeof nothing {
  const { controller, target } = params;
  if (controller.target !== target || controller.phase === 'idle') return nothing;

  if (controller.phase === 'recording') {
    return html`<div
      class="voice-bar voice-bar--recording"
      data-testid="native-voice-bar"
      role="status"
      aria-live="polite"
    >
      <span class="voice-dot" aria-hidden="true"></span>
      <voice-dictation-timer
        .startedAtMs=${controller.startedAtMs}
        .maxDurationSec=${controller.maxDurationSec}
      ></voice-dictation-timer>
      <div class="voice-bar-actions">
        <button
          type="button"
          class="primary"
          data-testid="native-voice-stop"
          @click=${() => void controller.stop()}
        >
          Stop &amp; Transcribe
        </button>
        <button type="button" data-testid="native-voice-cancel" @click=${() => controller.cancel()}>
          Cancel
        </button>
      </div>
    </div>`;
  }

  if (controller.phase === 'requesting_mic' || controller.phase === 'transcribing') {
    return html`<div
      class="voice-bar"
      data-testid="native-voice-bar"
      role="status"
      aria-live="polite"
    >
      <span class="voice-status">
        ${controller.phase === 'requesting_mic'
          ? 'Requesting microphone…'
          : 'Transcribing voice clip…'}
      </span>
      <div class="voice-bar-actions">
        <button type="button" data-testid="native-voice-cancel" @click=${() => controller.cancel()}>
          Cancel
        </button>
      </div>
    </div>`;
  }

  return html`<div class="voice-bar voice-bar--error" data-testid="native-voice-bar" role="alert">
    <span class="voice-error" data-testid="native-voice-error">
      ${controller.error ?? 'Voice dictation failed.'}
    </span>
    <div class="voice-bar-actions">
      <button
        type="button"
        data-testid="native-voice-dismiss"
        @click=${() => controller.dismissError()}
      >
        Dismiss
      </button>
    </div>
  </div>`;
}
