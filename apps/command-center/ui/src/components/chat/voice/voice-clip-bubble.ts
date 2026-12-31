import { html, LitElement, nothing, type PropertyValues } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import { repeat } from 'lit/directives/repeat.js';

import { navigateHash } from '../../../utils/url-state.js';

import { LocalVoiceModelController, TINYASR_ENGLISH_SIZE } from './tinyasr-model.js';
import { type VoiceClip, voiceClipStageLabel } from './voice-clip.js';
import { voiceClipPlayer } from './voice-clip-player.js';
import type { VoiceClipStore } from './voice-clip-store.js';
import { voiceClips } from './voice-clips.js';
import { formatVoiceElapsed } from './voice-dictation-view.js';
import { isLocalVoiceSupported, readVoiceEngineChoice } from './voice-engine.js';

/** A recording whose text is not in the message yet: its sound, its stage, and what can be done. */
@customElement('voice-clip-bubble')
export class VoiceClipBubble extends LitElement {
  @property({ attribute: false }) clip!: VoiceClip;
  /** Who owns the clip. */
  @property({ attribute: false }) store: VoiceClipStore = voiceClips;
  private readonly model = new LocalVoiceModelController(this);
  private stopPlayer?: () => void;

  // Light DOM, so the buttons look like those of the view around them.
  protected override createRenderRoot() {
    return this;
  }

  override connectedCallback(): void {
    super.connectedCallback();
    this.setAttribute('role', 'group');
    this.setAttribute('aria-label', 'Voice recording');
    this.stopPlayer = voiceClipPlayer.subscribe(() => this.requestUpdate());
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.stopPlayer?.();
    // Its sound goes with it.
    voiceClipPlayer.stop(this.clip.id);
  }

  protected override willUpdate(changed: PropertyValues<this>): void {
    if (changed.has('clip')) this.dataset.stage = this.clip.stage;
  }

  private button(testId: string, label: string, onClick: () => void, primary = false) {
    return html`<button
      type="button"
      class=${primary ? 'primary' : ''}
      data-testid=${testId}
      @click=${onClick}
    >
      ${label}
    </button>`;
  }

  private renderReplay() {
    const { clip } = this;
    const { clipId, playing, positionMs, error } = voiceClipPlayer.state;
    const loaded = clipId === clip.id;
    const duration = formatVoiceElapsed(clip.durationMs);
    return html`<div class="voice-clip-replay">
      ${this.button('voice-clip-play', loaded && playing ? 'Pause' : 'Play', () =>
        voiceClipPlayer.toggle(clip),
      )}
      <span class="voice-clip-time" data-testid="voice-clip-duration"
        >${loaded && positionMs > 0
          ? `${formatVoiceElapsed(positionMs)} / ${duration}`
          : duration}</span
      >
      ${loaded && error ? html`<span class="voice-clip-error">${error}</span>` : nothing}
    </div>`;
  }

  private renderRecovery() {
    const { id, transcript } = this.clip;
    if (transcript)
      return this.button('voice-clip-add', 'Add to message', () => this.store.addUnsaved(id), true);
    const download = this.model.state.status !== 'ready';
    const gateway = readVoiceEngineChoice() !== 'local';
    return html`${gateway
      ? this.button('voice-clip-retry', 'Retry Gateway', () => this.store.retryGateway(id), true)
      : nothing}
    ${isLocalVoiceSupported()
      ? this.button(
          'voice-clip-local',
          download ? `Download ${TINYASR_ENGLISH_SIZE} & Transcribe Locally` : 'Transcribe Locally',
          () => this.store.transcribeLocally(id, { download }),
          !gateway,
        )
      : nothing}
    ${this.button('voice-clip-microphone-settings', 'Microphone settings', () =>
      navigateHash('#config/settings?section=chat-composer'),
    )}`;
  }

  protected override render() {
    const { clip } = this;
    const words = clip.transcript ?? clip.partial;
    const failed = clip.stage === 'failed';
    const measured = clip.stage === 'uploading' || clip.stage === 'downloading';
    return html`${this.renderReplay()}
      ${words
        ? html`<p class="voice-clip-partial" data-testid="voice-clip-partial">${words}</p>`
        : nothing}
      <span
        class=${failed ? 'voice-clip-error' : ''}
        data-testid="voice-clip-stage"
        role=${failed ? 'alert' : 'status'}
        >${voiceClipStageLabel(clip)}</span
      >
      ${failed && !clip.transcript && clip.microphone
        ? html`<span class="voice-clip-microphone" data-testid="voice-clip-microphone"
            >Recorded with: ${clip.microphone}</span
          >`
        : nothing}
      ${measured && clip.progress !== null
        ? html`<progress max="1" .value=${clip.progress} aria-hidden="true"></progress>`
        : nothing}
      ${clip.unsaved
        ? html`<span class="voice-clip-error"
            >This browser could not save the recording. Keep this page open until its text is in
            your message.</span
          >`
        : nothing}
      <div class="voice-bar-actions">
        ${failed ? this.renderRecovery() : nothing}
        ${this.button('voice-clip-discard', 'Discard', () => this.store.discard(clip.id))}
      </div>`;
  }
}

/** The recordings of one composer, oldest first. */
export function renderVoiceClips(
  clips: readonly VoiceClip[],
  scope: string,
  store: VoiceClipStore = voiceClips,
) {
  const own = clips.filter((clip) => clip.scope === scope);
  if (!own.length) return nothing;
  return html`<div class="voice-clips" data-testid="native-voice-clips">
    ${repeat(
      own,
      (clip) => clip.id,
      (clip) =>
        html`<voice-clip-bubble
          data-testid="voice-clip"
          .clip=${clip}
          .store=${store}
        ></voice-clip-bubble>`,
    )}
  </div>`;
}

declare global {
  interface HTMLElementTagNameMap {
    'voice-clip-bubble': VoiceClipBubble;
  }
}
