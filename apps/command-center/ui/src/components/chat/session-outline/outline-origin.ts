import { html, nothing } from 'lit';

import { formatOpeningPromptPreview, type NativeOriginalPrompt } from '@farmslot/protocol';
import {
  nativeHistoryProgressText,
  type NativeHistoryWindowSummary,
} from '@farmslot/protocol/client-cache';

/** How the session began, and the history this client has not loaded. */
export interface OutlineOriginView {
  prompt?: NativeOriginalPrompt;
  open: boolean;
  copyLabel: string;
  history?: NativeHistoryWindowSummary;
  toggle(): void;
  copy(text: string): void;
  jumpToStart(): void;
  loadAll(): void;
  cancelLoad(): void;
  retry(): void;
}

function renderPrompt(view: OutlineOriginView, prompt: NativeOriginalPrompt) {
  const { open } = view;
  return html`<div class="prompt-head">
      <button
        data-testid="outline-prompt-toggle"
        aria-expanded=${open ? 'true' : 'false'}
        @click=${view.toggle}
      >
        ${open ? '▾' : '▸'} Original prompt
      </button>
      <button
        data-testid="outline-prompt-copy"
        aria-label="Copy original prompt"
        @click=${() => view.copy(prompt.text)}
      >
        ${view.copyLabel}
      </button>
    </div>
    <div
      class="prompt ${open ? 'whole' : ''}"
      data-testid="outline-prompt-text"
      .textContent=${open ? prompt.text : formatOpeningPromptPreview(prompt.text)}
    ></div>
    ${open && prompt.notice ? html`<p>${prompt.notice}</p>` : nothing}`;
}

/** Always in sight above the lists, so the start of a long session is one click away. */
export function renderOutlineOrigin(view: OutlineOriginView) {
  const { prompt, history } = view;
  return html`<div class="origin" data-testid="outline-origin">
    ${prompt ? renderPrompt(view, prompt) : nothing}
    <div class="actions">
      <button data-testid="outline-jump-start" @click=${view.jumpToStart}>Jump to start</button>
      ${history?.loadingEarlierProgress
        ? html`<span role="status" data-testid="outline-progress"
              >${nativeHistoryProgressText(history)}</span
            >
            <button data-testid="outline-cancel-load" @click=${view.cancelLoad}>Cancel</button>`
        : history?.canLoadAll
          ? html`<button data-testid="outline-load-all" @click=${view.loadAll}>
              Load all history
            </button>`
          : nothing}
    </div>
    ${history?.earlierError
      ? html`<p role="alert" data-testid="outline-history-error">
          Earlier messages did not load: ${history.earlierError}
          <button data-testid="outline-history-retry" @click=${view.retry}>Retry</button>
        </p>`
      : nothing}
    ${history?.canLoadAll ? html`<p>Only loaded history is listed.</p>` : nothing}
  </div>`;
}
