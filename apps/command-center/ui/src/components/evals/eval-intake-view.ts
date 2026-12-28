import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import type { EvalDatasetCase } from '@farmslot/protocol';

import { colors } from '../../styles/theme-tokens.js';

import { intakeReceipt } from './eval-dataset-model.js';
import { datasetStyles } from './eval-dataset-styles.js';

@customElement('eval-intake-view')
export class EvalIntakeView extends LitElement {
  @property({ attribute: false }) entry!: EvalDatasetCase;
  @state() private receipt: ReturnType<typeof intakeReceipt> = null;
  @state() private error = '';
  private readVersion = 0;

  protected override willUpdate(changed: Map<string, unknown>) {
    if (changed.has('entry')) {
      this.readVersion++;
      this.receipt = null;
      this.error = '';
    }
  }
  private async open(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    input.value = '';
    const version = ++this.readVersion;
    this.receipt = null;
    this.error = '';
    try {
      const raw: unknown = JSON.parse(await file.text());
      if (version !== this.readVersion) return;
      this.receipt = intakeReceipt(raw, this.entry);
      if (!this.receipt) this.error = 'Not an intake receipt for this objective.';
    } catch (error) {
      if (version === this.readVersion)
        this.error =
          error instanceof SyntaxError ? 'Invalid intake JSON.' : 'Could not read the intake file.';
    }
  }
  override render() {
    const { metadata, problemStatement, promptOrigin } = this.entry;
    const before = this.receipt?.before ?? metadata?.originalText;
    // The stored prompt has its own section; only a receipt can show one the case lacks.
    const after = problemStatement == null ? this.receipt?.after : undefined;
    const diff = this.receipt?.diff ?? metadata?.beforeAfterDiff;
    const stored = [metadata?.originalText, metadata?.beforeAfterDiff].some(
      (text) => typeof text === 'string',
    );
    return html`<details class="eval-panel" data-testid="eval-intake" ?open=${stored}>
      <summary>
        <strong>Intake · original ticket and diff</strong>
        <small>${stored ? (promptOrigin ?? 'Origin not recorded') : 'Not stored'}</small>
      </summary>
      <div class="cards">
        <div>
          <h3>Before · ticket</h3>
          <pre>${typeof before === 'string' ? before : 'Original text not stored.'}</pre>
        </div>
        ${after === undefined
          ? nothing
          : html`<div>
              <h3>After · worker prompt</h3>
              <pre>${after}</pre>
            </div>`}
      </div>
      <h3>Intake diff</h3>
      ${typeof diff !== 'string'
        ? html`<p>No intake diff stored. Open the JSON from farmslot eval intake.</p>`
        : diff === ''
          ? html`<p>No text changes.</p>`
          : html`<pre class="diff">
${diff
                .split('\n')
                .map(
                  (line) =>
                    html`<span
                      class=${line.startsWith('+')
                        ? 'added'
                        : line.startsWith('-')
                          ? 'removed'
                          : ''}
                      >${line}</span
                    >`,
                )}</pre
            >`}
      <label class="eval-button"
        >Open intake JSON locally<input
          type="file"
          accept="application/json,.json"
          @change=${this.open}
      /></label>
      ${this.receipt
        ? html`<button class="eval-button" @click=${() => (this.receipt = null)}>
            Close local receipt
          </button>`
        : nothing}
      ${this.error ? html`<p role="alert">${this.error}</p>` : nothing}
    </details>`;
  }
  static override styles = [
    datasetStyles,
    css`
      summary {
        cursor: pointer;
        border-radius: 4px;
      }
      summary:hover {
        background: ${unsafeCSS(colors.bgCardHover)};
      }
      summary:focus-visible {
        outline: 2px solid ${unsafeCSS(colors.accent)};
        outline-offset: 2px;
      }
      summary small {
        display: inline;
        margin-left: 8px;
      }
    `,
  ];
}
