import { html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import type { EvalDatasetCase } from '@farmslot/protocol';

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
    const after = this.receipt?.after ?? problemStatement;
    const diff = this.receipt?.diff ?? metadata?.beforeAfterDiff;
    return html`<section class="eval-panel">
      <div class="eval-panel-head">
        <strong>Intake · before / after</strong
        ><small>${promptOrigin ?? 'Origin not recorded'}</small>
      </div>
      <div class="cards">
        <div>
          <h3>Before · ticket</h3>
          <pre>${typeof before === 'string' ? before : 'Original text not stored.'}</pre>
        </div>
        <div>
          <h3>After · worker prompt</h3>
          <pre>${after ?? 'Prompt not stored.'}</pre>
        </div>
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
    </section>`;
  }
  static override styles = datasetStyles;
}
