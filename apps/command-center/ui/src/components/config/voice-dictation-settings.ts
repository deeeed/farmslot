import { html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import '../chat/voice/local-voice-model.js';

import { gateway } from '../../gateway-client.js';
import {
  APPLE_PLATFORM,
  formatChord,
  isCommandChord,
  parseChord,
} from '../../utils/keyboard-chord.js';
import { shortcutChord, subscribeShortcutBindings } from '../../utils/keyboard-shortcuts-live.js';
import {
  type MicrophoneList,
  readMicrophoneChoice,
  saveMicrophoneChoice,
  watchMicrophones,
} from '../chat/voice/microphone-input.js';
import {
  diagnoseMicrophone,
  readMicrophoneSurroundings,
} from '../chat/voice/microphone-problem.js';
import {
  availableVoiceEngines,
  isLocalVoiceSupported,
  saveVoiceEngineChoice,
  selectVoiceEngine,
  subscribeVoiceEngineChoice,
  VOICE_ENGINE_LABELS,
  type VoiceEngineId,
} from '../chat/voice/voice-engine.js';
import { stopMediaStream } from '../chat/voice/voice-recorder.js';

const ENGINE_IDS: readonly VoiceEngineId[] = ['local', 'gateway'];
const NOT_SAVED = 'This browser blocks storage, so the choice was not saved.';

/** The chosen microphone when the browser does not list it now. */
function missingChoice({ microphones, named }: MicrophoneList, chosen: string) {
  if (!chosen || microphones.some(({ deviceId }) => deviceId === chosen)) return [];
  const label = named ? 'Chosen microphone (not connected)' : 'Chosen microphone';
  return [{ deviceId: chosen, label }];
}

/** Settings → Chat composer: this browser's dictation engine, microphone and English model. */
@customElement('voice-dictation-settings')
export class VoiceDictationSettings extends LitElement {
  /** Set where the page has loaded `microphone-test` and never hides it while it listens. */
  @property({ type: Boolean }) testable = false;
  @state() private error = '';
  @state() private microphoneError = '';
  @state() private listError = '';
  @state() private asking = false;
  @state() private list: MicrophoneList = { microphones: [], named: true };
  private stopConnection?: () => void;
  private stopChoice?: () => void;
  private stopBindings?: () => void;
  private microphones?: ReturnType<typeof watchMicrophones>;
  /** Open only while the browser is asked for the names. */
  private askingStream: MediaStream | null = null;

  // Light DOM so the config panel styles apply.
  protected override createRenderRoot() {
    return this;
  }

  override connectedCallback(): void {
    super.connectedCallback();
    // The gateway names its speech-to-text when it connects.
    this.stopConnection = gateway.onConnectionChange(() => this.requestUpdate());
    this.stopChoice = subscribeVoiceEngineChoice(() => this.requestUpdate());
    this.stopBindings = subscribeShortcutBindings(() => this.requestUpdate());
    // Browsers hide their microphones from a page without HTTPS.
    if (navigator.mediaDevices)
      this.microphones = watchMicrophones(
        {
          onList: (list) => {
            this.list = list;
            this.listError = '';
          },
          onError: (cause) => {
            this.listError = `Could not list the microphones: ${cause instanceof Error ? cause.message : String(cause)}`;
          },
        },
        navigator.mediaDevices,
      );
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.stopConnection?.();
    this.stopChoice?.();
    this.stopBindings?.();
    this.microphones?.stop();
    this.microphones = undefined;
    this.releaseStream();
  }

  private releaseStream(): void {
    stopMediaStream(this.askingStream);
    this.askingStream = null;
  }

  private choose(id: VoiceEngineId): void {
    this.error = saveVoiceEngineChoice(id) ? '' : NOT_SAVED;
  }

  private chooseMicrophone(deviceId: string): void {
    this.microphoneError = saveMicrophoneChoice(deviceId) ? '' : NOT_SAVED;
    this.requestUpdate();
  }

  /** Browsers name microphones only once this page may use one. */
  private async askForNames(): Promise<void> {
    if (this.asking) return;
    this.asking = true;
    this.microphoneError = '';
    try {
      this.askingStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      // Some browsers keep the names only while a microphone is open. Leaving Settings closes it.
      if (this.isConnected) await this.microphones?.refresh();
    } catch (cause) {
      const around = await readMicrophoneSurroundings();
      this.microphoneError = diagnoseMicrophone(cause, around).message;
    } finally {
      this.releaseStream();
      this.asking = false;
    }
  }

  private renderMicrophones() {
    const chosen = readMicrophoneChoice();
    const { microphones, named } = this.list;
    const problem = this.microphoneError || this.listError;
    const options = [
      { deviceId: '', label: 'System default' },
      ...microphones,
      ...missingChoice(this.list, chosen),
    ];
    return html`<div class="cp-auto-card-head cp-feature-row" data-testid="cc-voice-microphones">
      <div>
        <div class="cp-auto-title">Microphone input</div>
        <div class="cp-auto-subtitle">
          Voice dictation records with this microphone, and with the system default while it is not
          connected. Saved in this browser.
        </div>
        ${named
          ? nothing
          : html`<div class="cp-auto-subtitle">
              The browser names your microphones once you allow access.
              <button
                type="button"
                class="cp-btn-sm"
                data-testid="cc-voice-microphone-names"
                ?disabled=${this.asking}
                @click=${() => void this.askForNames()}
              >
                Allow access
              </button>
            </div>`}
        ${problem
          ? html`<div role="alert" data-testid="cc-voice-microphone-error">${problem}</div>`
          : nothing}
      </div>
      <div class="dp-segment voice-microphones" role="group" aria-label="Microphone input">
        ${options.map(
          ({ deviceId, label }) =>
            html`<button
              type="button"
              class="dp-segment-btn ${deviceId === chosen ? 'active' : ''}"
              aria-pressed=${String(deviceId === chosen)}
              data-testid="cc-voice-microphone"
              @click=${() => this.chooseMicrophone(deviceId)}
            >
              ${label}
            </button>`,
        )}
      </div>
    </div>`;
  }

  private renderShortcut() {
    const chord = shortcutChord('chat.voiceRecord');
    const parsed = chord ? parseChord(chord) : null;
    // Text fields keep Option and Alt chords, which type characters.
    const whileTyping = !parsed || isCommandChord(parsed);
    return html`<div class="cp-auto-card-head cp-feature-row">
      <div>
        <div class="cp-auto-title">Voice record shortcut</div>
        <div class="cp-auto-subtitle">
          Starts and stops voice dictation in the open
          chat${whileTyping
            ? ', also while you type.'
            : ', but not while you type: that needs a shortcut with Cmd or Ctrl.'}
          <a href="#config/shortcuts">Change it in Keyboard Shortcuts</a>.
        </div>
      </div>
      <kbd data-testid="cc-voice-shortcut"
        >${chord ? formatChord(chord, APPLE_PLATFORM) : 'Not set'}</kbd
      >
    </div>`;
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
      ${local ? html`<local-voice-model button-class="cp-btn-sm"></local-voice-model>` : nothing}
      ${this.renderMicrophones()}
      ${this.testable
        ? html`<microphone-test .microphone=${readMicrophoneChoice()}></microphone-test>`
        : nothing}
      ${this.renderShortcut()}`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'voice-dictation-settings': VoiceDictationSettings;
  }
}
