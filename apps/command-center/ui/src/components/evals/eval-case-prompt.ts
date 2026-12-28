// The problem a worker reads, formatted for the operator. Copy gives the exact stored text.
import { css, html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import type { EvalDatasetCase } from '@farmslot/protocol';

import { copyTextToClipboard } from '../../utils/clipboard.js';
import {
  markdownDocumentStyles,
  renderMarkdownDocumentBody,
} from '../shared/markdown-document-preview.js';

import { datasetStyles } from './eval-dataset-styles.js';

@customElement('eval-case-prompt')
export class EvalCasePrompt extends LitElement {
  @property({ attribute: false }) entry!: EvalDatasetCase;
  /** The text last copied, or why it was not. */
  @state() private copied = '';
  @state() private error = '';

  protected override willUpdate(changed: Map<string, unknown>) {
    if (changed.has('entry')) this.error = '';
  }
  private async copy(text: string) {
    try {
      await copyTextToClipboard(text);
      this.copied = text;
      this.error = '';
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
    }
  }
  override render() {
    const { problemStatement: text, promptOrigin } = this.entry;
    return html`<section class="eval-panel">
      <div class="eval-panel-head">
        <strong>Worker prompt</strong>
        <div class="bar">
          <small>${promptOrigin ?? 'Origin not recorded'}</small>
          ${text
            ? html`<button
                class="eval-button"
                data-testid="eval-prompt-copy"
                @click=${() => this.copy(text)}
              >
                ${this.copied === text ? 'Copied' : 'Copy'}
              </button>`
            : nothing}
        </div>
      </div>
      ${this.error ? html`<p role="alert">${this.error}</p>` : nothing}
      ${text
        ? renderMarkdownDocumentBody({ markdown: text, testId: 'eval-case-prompt' })
        : html`<p>Prompt not stored.</p>`}
    </section>`;
  }
  static override styles = [
    datasetStyles,
    markdownDocumentStyles,
    css`
      :host {
        display: block;
      }
      .md-doc-body {
        max-height: 420px;
        margin-top: 8px;
        padding: 4px 0;
      }
      .md-doc-body :is(p, code) {
        color: inherit;
      }
      .md-doc-body p {
        font-size: inherit;
      }
    `,
  ];
}
