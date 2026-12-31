// A text field with a microphone button in its corner. The recorder, the engines and the waveform
// are in field-dictation.ts, which loads with the first press.
import { css, html, LitElement, nothing, type PropertyValues, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import { colors, fonts, radii } from '../../styles/theme-tokens.js';
import { type ChunkFailure, keepPage } from '../../utils/stale-chunk-reload.js';
import type { FieldDictation } from '../chat/voice/field-dictation.js';

import { renderMicrophoneGlyph, renderStopGlyph } from './voice-icons.js';

const loadFieldDictation = () => import('../chat/voice/field-dictation.js');

@customElement('voice-field')
export class VoiceField extends LitElement {
  /** What the text is about. Another subject in the same field drops the dictation of the old one. */
  @property() subject = '';
  @property({ type: Boolean }) disabled = false;
  @state() private loading = false;
  @state() private loadError = '';
  private dictation: FieldDictation | null = null;

  static override styles = css`
    :host {
      position: relative;
      display: block;
      min-width: 0;
    }
    ::slotted(*) {
      display: block;
      box-sizing: border-box;
      width: 100%;
      padding-right: 38px !important;
    }
    .mic {
      position: absolute;
      top: 2px;
      right: 3px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 30px;
      height: 26px;
      padding: 0;
      border: 1px solid transparent;
      border-radius: ${unsafeCSS(radii.sm)};
      background: transparent;
      color: ${unsafeCSS(colors.textSecondary)};
      cursor: pointer;
    }
    .mic:hover:not(:disabled) {
      background: ${unsafeCSS(colors.bgCardHover)};
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .mic:focus-visible {
      outline: 2px solid ${unsafeCSS(colors.accent)};
      outline-offset: -1px;
    }
    .mic:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }
    .mic[aria-pressed='true'] {
      border-color: rgba(239, 68, 68, 0.7);
      background: rgba(239, 68, 68, 0.18);
      color: #fca5a5;
    }
    .load-error {
      margin: 4px 0 0;
      color: ${unsafeCSS(colors.statusFail)};
      font: 400 12px ${unsafeCSS(fonts.mono)};
    }
  `;

  /** The input or textarea this wraps. */
  get field(): HTMLInputElement | HTMLTextAreaElement | null {
    return this.querySelector('textarea, input');
  }

  protected override willUpdate(changed: PropertyValues<this>): void {
    if (changed.has('subject')) this.dictation?.drop();
  }

  private readonly press = async (): Promise<void> => {
    if (!this.dictation) {
      const { subject } = this;
      this.loading = true;
      this.loadError = '';
      // A reload for a newer build would lose what is typed here. Its own listener: the browser
      // keeps one of each, and a recording elsewhere may hold the page with `keepPage` too.
      const hold = (failure: ChunkFailure) => keepPage(failure);
      window.addEventListener('vite:preloadError', hold);
      try {
        const { FieldDictation } = await loadFieldDictation();
        this.dictation ??= new FieldDictation(this);
      } catch (cause) {
        console.warn('Voice dictation did not load:', cause);
        this.loadError = 'Voice dictation did not load. Check the connection, or reload the page.';
        return;
      } finally {
        window.removeEventListener('vite:preloadError', hold);
        this.loading = false;
      }
      // The user went elsewhere while it loaded.
      if (!this.isConnected || subject !== this.subject) return;
    }
    this.dictation.press();
  };

  protected override render() {
    const { dictation } = this;
    const recording = dictation?.recording ?? false;
    const label = recording ? 'Stop recording and transcribe' : 'Voice dictation';
    // Many fields sit in a label, which would move the focus to the field on every press below.
    return html`<slot></slot>
      <div @click=${(event: Event) => event.preventDefault()}>
        <button
          type="button"
          class="mic"
          data-testid="voice-field-mic"
          aria-label=${label}
          aria-pressed=${String(recording)}
          title=${label}
          ?disabled=${this.loading || dictation?.busy || (this.disabled && !recording)}
          @click=${this.press}
        >
          ${recording ? renderStopGlyph() : renderMicrophoneGlyph()}
        </button>
        ${this.loadError ? html`<p class="load-error" role="alert">${this.loadError}</p>` : nothing}
        ${dictation?.render() ?? nothing}
      </div>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'voice-field': VoiceField;
  }
}
