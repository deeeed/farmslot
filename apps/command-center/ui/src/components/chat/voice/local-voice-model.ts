import { html, LitElement, nothing, type TemplateResult } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  localVoiceModel,
  LocalVoiceModelController,
  TINYASR_ENGLISH_BYTES,
  TINYASR_ENGLISH_SIZE,
} from './tinyasr-model.js';

const TEST_CLIP_URL = new URL('../../../assets/voice-test.wav', import.meta.url).href;
const TEST_CLIP_TEXT = 'Please report current status.';

const words = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z\s]/g, '')
    .trim();

/** Download, test and delete the English model. The Voice bar shows only the download. */
@customElement('local-voice-model')
export class LocalVoiceModelElement extends LitElement {
  @property({ type: Boolean }) compact = false;
  @property({ attribute: 'button-class' }) buttonClass = '';
  @state() private testing = false;
  @state() private testResult: { ok: boolean; text: string } | null = null;
  private readonly model = new LocalVoiceModelController(this);

  // Light DOM, so the buttons look like those of the view around them.
  protected override createRenderRoot() {
    return this;
  }

  private async runTest(): Promise<void> {
    this.testing = true;
    this.testResult = null;
    try {
      const { transcribeOnDevice } = await import('./tinyasr-runtime.js');
      const files = await localVoiceModel.read();
      if (!files) return; // The model's own state now says what is wrong.
      const heard = await transcribeOnDevice(files, TEST_CLIP_URL);
      const ok = words(heard.text) === words(TEST_CLIP_TEXT);
      const seconds = (ms: number) => `${(ms / 1000).toFixed(2)} s`;
      this.testResult = {
        ok,
        text: `${ok ? 'Works.' : `Expected “${TEST_CLIP_TEXT}”.`} Heard: “${heard.text}” Model loaded in ${seconds(heard.loadMs)}, ${seconds(heard.audioMs)} of speech took ${seconds(heard.processingMs)}.`,
      };
    } catch (error) {
      this.testResult = { ok: false, text: error instanceof Error ? error.message : String(error) };
    } finally {
      this.testing = false;
    }
  }

  private button(
    testId: string,
    label: string | TemplateResult,
    onClick: () => void,
    disabled = false,
  ) {
    return html`<button
      type="button"
      class=${this.buttonClass}
      data-testid=${testId}
      ?disabled=${disabled}
      @click=${onClick}
    >
      ${label}
    </button>`;
  }

  private renderReady() {
    if (this.compact)
      return html`<span role="status" data-testid="local-voice-ready"
        >English model ready. Press Voice to dictate.</span
      >`;
    return html`<span data-testid="local-voice-ready"
        >English model ready, ${TINYASR_ENGLISH_SIZE} in this browser.</span
      >
      ${this.button(
        'local-voice-test',
        this.testing ? 'Testing…' : 'Test',
        () => void this.runTest(),
        this.testing,
      )}
      ${this.button(
        'local-voice-delete',
        'Delete model',
        () => {
          this.testResult = null;
          void localVoiceModel.remove();
        },
        this.testing,
      )}
      ${this.testResult
        ? html`<span
            role=${this.testResult.ok ? 'status' : 'alert'}
            data-testid="local-voice-test-result"
            >${this.testResult.text}</span
          >`
        : nothing}`;
  }

  protected override render() {
    const model = this.model.state;
    if (model.status === 'checking') return html`<span>Checking for the English model…</span>`;
    if (model.status === 'ready') return this.renderReady();
    if (model.status === 'downloading')
      return html`<progress
          aria-label="English model download"
          data-testid="local-voice-progress"
          max=${TINYASR_ENGLISH_BYTES}
          .value=${model.receivedBytes}
        ></progress>
        <span>${Math.floor(model.receivedBytes / 1e6)} of ${TINYASR_ENGLISH_SIZE}</span>
        ${this.button('local-voice-download-cancel', 'Stop download', () =>
          localVoiceModel.cancelDownload(),
        )}`;
    return html`<span>
        English only. One ${TINYASR_ENGLISH_SIZE} download, then speech is transcribed in this
        browser.
      </span>
      ${this.button(
        'local-voice-download',
        `Download ${TINYASR_ENGLISH_SIZE}`,
        () => void localVoiceModel.download(),
      )}
      ${model.error
        ? html`<span role="alert" data-testid="local-voice-error">${model.error}</span>`
        : nothing}`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'local-voice-model': LocalVoiceModelElement;
  }
}
