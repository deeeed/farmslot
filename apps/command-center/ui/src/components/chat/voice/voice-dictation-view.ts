// The microphone button and status bar of the chat composers.
import { html, LitElement, nothing, type TemplateResult } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import './local-voice-model.js';

import { shortcutHint } from '../../../utils/keyboard-shortcuts-live.js';
import type { ChunkFailure } from '../../../utils/stale-chunk-reload.js';
import { navigateHash } from '../../../utils/url-state.js';
import { renderMicrophoneGlyph, renderStopGlyph } from '../../shared/voice-icons.js';
import type {
  VoiceDictationController,
  VoiceDictationTarget,
} from '../voice-dictation-controller.js';

import { openMicrophoneSettings } from './microphone-problem.js';
import { selectVoiceEngine, VOICE_ENGINE_LABELS, type VoiceEngine } from './voice-engine.js';

/** Format milliseconds as M:SS for the live recording indicator. */
export function formatVoiceElapsed(elapsedMs: number): string {
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return '0:00';
  const totalSeconds = Math.floor(elapsedMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

/** A missing file of a replaced build reloads the page, which would lose the recording. */
const keepPage = (failure: ChunkFailure): void => {
  failure.held = true;
};

async function loadVoiceWaveform(): Promise<void> {
  try {
    await import('./voice-waveform.js');
  } catch (cause) {
    // Offline, or replaced by a newer build: the recording works the same without it.
    console.warn('This recording shows no waveform:', cause);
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
    // This element is there as long as a recording runs.
    window.addEventListener('vite:preloadError', keepPage);
    void loadVoiceWaveform();
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    window.removeEventListener('vite:preloadError', keepPage);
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

interface VoiceButtonParams {
  engines: readonly VoiceEngine[];
  controller: VoiceDictationController;
  target: VoiceDictationTarget;
  disabled: boolean;
  testId: string;
  onStart: (engine: VoiceEngine) => void;
}

function buttonTooltip(engine: VoiceEngine | undefined, isRecording: boolean): string {
  const hint = shortcutHint('chat.voiceRecord');
  const what = isRecording
    ? 'Stop recording and transcribe'
    : `Voice dictation: ${engine ? VOICE_ENGINE_LABELS[engine.id] : 'On device does not run here'}`;
  return hint ? `${what} (${hint})` : what;
}

/** One microphone button. Which engine it uses is chosen in Settings → Chat composer. */
export function renderVoiceDictationButton(
  params: VoiceButtonParams,
): TemplateResult | typeof nothing {
  const { controller, engines, target } = params;
  if (engines.length === 0) return nothing;
  const engine = selectVoiceEngine(engines);
  const isTarget = controller.target === target;
  const isRecording = isTarget && controller.phase === 'recording';
  const isBusy =
    controller.phase === 'requesting_mic' ||
    controller.phase === 'stopping' ||
    (controller.phase === 'recording' && !isTarget);
  const press = () => {
    if (isRecording) return void controller.stop();
    // On device was chosen and does not run here now: only a new choice may use the gateway.
    if (!engine) return controller.explainEngine(target);
    // The choice may have changed elsewhere since this button was drawn; show it instead.
    if (selectVoiceEngine(engines)?.id === engine.id) params.onStart(engine);
    else controller.showChoice();
  };
  return html`<button
    type="button"
    class="voice-btn ${isRecording ? 'voice-btn--recording' : ''}"
    data-testid=${params.testId}
    data-engine=${engine?.id ?? 'none'}
    aria-label="Voice dictation"
    aria-pressed=${String(isRecording)}
    data-tooltip=${buttonTooltip(engine, isRecording)}
    ?disabled=${isBusy || (params.disabled && !isRecording)}
    @click=${press}
  >
    ${isRecording ? renderStopGlyph() : renderMicrophoneGlyph()}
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
      <voice-waveform .stream=${controller.stream}></voice-waveform>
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

  if (controller.phase === 'needs_model') {
    return html`<div class="voice-bar" data-testid="native-voice-bar">
      <local-voice-model compact></local-voice-model>
      <div class="voice-bar-actions">
        <button
          type="button"
          data-testid="native-voice-model-close"
          @click=${() => controller.cancel()}
        >
          Close
        </button>
      </div>
    </div>`;
  }

  if (controller.phase === 'requesting_mic' || controller.phase === 'stopping') {
    return html`<div
      class="voice-bar"
      data-testid="native-voice-bar"
      role="status"
      aria-live="polite"
    >
      <span class="voice-status">
        ${controller.phase === 'requesting_mic' ? 'Requesting microphone…' : 'Finishing recording…'}
      </span>
      <div class="voice-bar-actions">
        <button type="button" data-testid="native-voice-cancel" @click=${() => controller.cancel()}>
          Cancel
        </button>
      </div>
    </div>`;
  }

  const { problem } = controller;
  return html`<div
    class="voice-bar voice-bar--error"
    data-testid="native-voice-bar"
    data-problem=${problem?.kind ?? 'unknown'}
    role="alert"
  >
    <span class="voice-error" data-testid="native-voice-error">
      ${problem?.message ?? 'Voice dictation failed.'}
    </span>
    <div class="voice-bar-actions">
      ${problem?.opensSettings
        ? html`<button
            type="button"
            data-testid="native-voice-open-settings"
            @click=${openMicrophoneSettings}
          >
            Open System Settings
          </button>`
        : nothing}
      ${problem?.kind === 'engine-unavailable'
        ? html`<button
            type="button"
            class="primary"
            data-testid="native-voice-engine-settings"
            @click=${() => navigateHash('#config/settings?section=chat-composer')}
          >
            Open Settings
          </button>`
        : html`<button
            type="button"
            class="primary"
            data-testid="native-voice-try-again"
            @click=${() => controller.retry()}
          >
            Try again
          </button>`}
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
