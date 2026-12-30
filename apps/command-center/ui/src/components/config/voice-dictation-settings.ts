import { html, LitElement, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import '../chat/voice/local-voice-model.js';

import { gateway } from '../../gateway-client.js';
import {
  availableVoiceEngines,
  isLocalVoiceSupported,
  saveVoiceEngineChoice,
  selectVoiceEngine,
  subscribeVoiceEngineChoice,
  VOICE_ENGINE_LABELS,
  type VoiceEngineId,
} from '../chat/voice/voice-engine.js';

const ENGINE_IDS: readonly VoiceEngineId[] = ['local', 'gateway'];

/** Settings → Chat composer: where this browser transcribes dictation, and its English model. */
@customElement('voice-dictation-settings')
export class VoiceDictationSettings extends LitElement {
  @state() private error = '';
  private stopConnection?: () => void;
  private stopChoice?: () => void;

  // Light DOM so the config panel styles apply.
  protected override createRenderRoot() {
    return this;
  }

  override connectedCallback(): void {
    super.connectedCallback();
    // The gateway names its speech-to-text when it connects.
    this.stopConnection = gateway.onConnectionChange(() => this.requestUpdate());
    this.stopChoice = subscribeVoiceEngineChoice(() => this.requestUpdate());
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.stopConnection?.();
    this.stopChoice?.();
  }

  private choose(id: VoiceEngineId): void {
    this.error = saveVoiceEngineChoice(id)
      ? ''
      : 'This browser blocks storage, so the choice was not saved.';
  }

  protected override render() {
    const speech = gateway.authenticatedConnection?.capabilities?.voiceStt;
    const engines = availableVoiceEngines(speech);
    const active = selectVoiceEngine(engines)?.id;
    const local = isLocalVoiceSupported();
    return html`<div class="cp-auto-card-head cp-feature-row">
        <div>
          <div class="cp-auto-title">Voice dictation</div>
          <div class="cp-auto-subtitle">
            On device understands English only and keeps audio in this browser. Gateway sends the
            recording to the speech-to-text service set up on the gateway. Saved in this browser.
          </div>
          ${speech?.enabled
            ? html`<div class="cp-auto-subtitle" data-testid="cc-voice-gateway-model">
                Gateway model: ${speech.model ?? 'not named by this gateway'}
                ${speech.provider ? html`(${speech.provider})` : nothing}
              </div>`
            : nothing}
          ${local
            ? nothing
            : html`<div class="cp-auto-subtitle" data-testid="cc-voice-local-unsupported">
                On device is not available here. It needs a microphone, WebAssembly and an HTTPS or
                localhost address. Farmslot Desktop needs its latest version.
              </div>`}
          ${this.error ? html`<div role="alert">${this.error}</div>` : nothing}
        </div>
        <div class="dp-segment" role="group" aria-label="Voice dictation">
          ${ENGINE_IDS.map(
            (id) =>
              html`<button
                type="button"
                class="dp-segment-btn ${id === active ? 'active' : ''}"
                aria-pressed=${String(id === active)}
                data-testid=${`cc-voice-engine-${id}`}
                ?disabled=${!engines.some((engine) => engine.id === id)}
                title=${id === 'gateway' && !engines.some((engine) => engine.id === id)
                  ? 'Speech-to-text is not set up on this gateway'
                  : nothing}
                @click=${() => this.choose(id)}
              >
                ${VOICE_ENGINE_LABELS[id]}
              </button>`,
          )}
        </div>
      </div>
      ${local ? html`<local-voice-model button-class="cp-btn-sm"></local-voice-model>` : nothing}`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'voice-dictation-settings': VoiceDictationSettings;
  }
}
