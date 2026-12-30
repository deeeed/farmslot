// The Voice button, engine buttons and status bar of the chat composers.
import { html, LitElement, nothing, type TemplateResult } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import './local-voice-model.js';

import { renderChoiceButtons } from '../../shared/planning-choice-buttons.js';
import type {
  VoiceDictationController,
  VoiceDictationTarget,
} from '../voice-dictation-controller.js';

import { openMicrophoneSettings } from './microphone-problem.js';
import {
  saveVoiceEngineChoice,
  selectVoiceEngine,
  VOICE_ENGINE_LABELS,
  type VoiceEngine,
  type VoiceEngineId,
} from './voice-engine.js';

/** Format milliseconds as M:SS for the live recording indicator. */
export function formatVoiceElapsed(elapsedMs: number): string {
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return '0:00';
  const totalSeconds = Math.floor(elapsedMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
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

const ENGINE_HINTS: Readonly<Record<VoiceEngineId, string>> = {
  local: 'Transcribe in this browser, English only',
  gateway: 'Send the recording to the speech-to-text service of the gateway',
};

interface VoiceButtonParams {
  engines: readonly VoiceEngine[];
  controller: VoiceDictationController;
  target: VoiceDictationTarget;
  disabled: boolean;
  testId: string;
  onStart: (engine: VoiceEngine) => void;
}

const ENGINE_IDS: readonly VoiceEngineId[] = ['local', 'gateway'];

function renderEngineButtons(params: VoiceButtonParams, value: VoiceEngineId) {
  return renderChoiceButtons<VoiceEngineId>({
    options: ENGINE_IDS,
    value,
    unavailable: ENGINE_IDS.filter((id) => !params.engines.some((engine) => engine.id === id)),
    labels: VOICE_ENGINE_LABELS,
    titles: ENGINE_HINTS,
    ariaLabel: 'Voice dictation engine',
    testId: `${params.testId}-engine`,
    keys: true,
    disabled: params.disabled,
    onSelect: (id) => void saveVoiceEngineChoice(id),
  });
}

export function renderVoiceDictationButton(
  params: VoiceButtonParams,
): TemplateResult | typeof nothing {
  if (params.engines.length === 0) return nothing;
  const engine = selectVoiceEngine(params.engines);
  // On device was chosen and does not run here now: only a new choice may use the gateway.
  if (!engine) return renderEngineButtons(params, 'local');
  const isTarget = params.controller.target === params.target;
  const isRecording = isTarget && params.controller.phase === 'recording';
  const isBusy =
    params.controller.phase === 'requesting_mic' ||
    params.controller.phase === 'stopping' ||
    (params.controller.phase === 'recording' && !isTarget);

  const button = html`<button
    type="button"
    class="voice-btn ${isRecording ? 'voice-btn--recording' : ''}"
    data-testid=${params.testId}
    aria-label=${isRecording
      ? 'Stop voice dictation'
      : engine.id === 'local'
        ? 'Dictate message on this device, English only'
        : 'Dictate message via gateway'}
    data-tooltip=${isRecording
      ? 'Stop recording and transcribe'
      : engine.id === 'local'
        ? 'Dictate in English, transcribed in this browser'
        : 'Dictate compressed voice clip via gateway'}
    ?disabled=${params.disabled || isBusy}
    @click=${() => {
      if (isRecording) {
        void params.controller.stop();
      } else {
        // The choice may have changed elsewhere since this button was drawn; show it instead.
        if (selectVoiceEngine(params.engines)?.id === engine.id) params.onStart(engine);
        else params.controller.showChoice();
      }
    }}
  >
    ${isRecording ? 'Stop voice' : 'Voice'}
  </button>`;
  if (params.engines.length < 2 || params.controller.active) return button;
  return html`${button}${renderEngineButtons(params, engine.id)}`;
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
      <button
        type="button"
        class="primary"
        data-testid="native-voice-try-again"
        @click=${() => controller.retry()}
      >
        Try again
      </button>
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
