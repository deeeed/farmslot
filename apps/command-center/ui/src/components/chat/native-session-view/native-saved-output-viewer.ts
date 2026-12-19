import { css, html, LitElement, nothing, type PropertyValues } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  applySavedOutputPage,
  filterSavedOutput,
  isSavedOutputError,
  nativeCommandText,
  type NativeConversationState,
  type NativeTimelineEntry,
  SAVED_OUTPUT_FILTERS,
  type SavedOutputFilter,
  savedOutputNextAfter,
  savedOutputPreviousAfter,
  savedOutputRawTool,
  savedOutputTimeline,
  savedOutputToolState,
  type SavedOutputWindow,
} from '@farmslot/protocol/client-cache';

type SavedHistory = NonNullable<NativeConversationState['history']>;

const TOOL_STATE_LABEL = { completed: 'Done', failed: 'Failed', unfinished: 'No result' } as const;

/**
 * Read-only saved journal pages with tool cards, filters and search. Loaded on demand so the
 * live chat start chunk does not carry it; adjacent pages stay merged so split tool calls join.
 */
@customElement('native-saved-output-viewer')
export class NativeSavedOutputViewer extends LitElement {
  static override styles = css`
    :host {
      position: fixed;
      inset: 24px;
      z-index: 1000;
      display: flex;
      flex-direction: column;
      max-height: calc(100vh - 48px);
      background: var(--fs-bg-surface, #181818);
      color: var(--fs-text-primary, #e0e0e8);
      border: 1px solid var(--fs-border, #2a2a44);
      border-radius: 8px;
      font-family: var(--font-mono, monospace);
      font-size: 12px;
    }
    @media (max-width: 600px) {
      :host {
        inset: 0;
        max-height: 100vh;
        border-radius: 0;
      }
    }
    header {
      display: flex;
      flex-direction: column;
      gap: 6px;
      padding: 10px 12px;
      border-bottom: 1px solid var(--fs-border, #2a2a44);
    }
    .row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
    }
    .title {
      font-weight: 600;
      margin-right: auto;
    }
    .meta {
      color: var(--fs-text-muted, #8a8aa0);
    }
    button,
    input[type='search'] {
      font: inherit;
      color: inherit;
      background: transparent;
      border: 1px solid var(--fs-border, #2a2a44);
      border-radius: 6px;
      padding: 3px 8px;
    }
    button {
      cursor: pointer;
    }
    button[aria-pressed='true'] {
      background: var(--fs-accent, #4f6bed);
      border-color: var(--fs-accent, #4f6bed);
      color: #fff;
    }
    button:disabled {
      opacity: 0.45;
      cursor: default;
    }
    input[type='search'] {
      flex: 1 1 160px;
      min-width: 0;
    }
    main {
      flex: 1;
      overflow: auto;
      padding: 8px 12px;
    }
    article {
      border-bottom: 1px solid var(--fs-border, #2a2a44);
      padding: 6px 0;
    }
    pre {
      margin: 4px 0 0;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }
    .thinking pre {
      color: var(--fs-text-secondary, #a0a0b8);
      font-style: italic;
    }
    .badge {
      display: inline-block;
      border-radius: 4px;
      padding: 0 5px;
      margin-left: 6px;
      border: 1px solid currentColor;
      font-size: 11px;
    }
    .badge.failed,
    .error > small {
      color: var(--color-status-fail, #f87171);
    }
    .badge.completed {
      color: var(--color-status-pass, #4ade80);
    }
    .badge.unfinished {
      color: var(--fs-text-muted, #8a8aa0);
    }
    details > summary {
      cursor: pointer;
      color: var(--fs-text-secondary, #a0a0b8);
    }
    footer {
      display: flex;
      justify-content: space-between;
      gap: 8px;
      padding: 8px 12px;
      border-top: 1px solid var(--fs-border, #2a2a44);
    }
  `;

  @property({ attribute: false }) history?: SavedHistory;
  @property({ attribute: false }) onRead?: (after: number) => void;
  @property({ attribute: false }) onClose?: () => void;

  @state() private loaded?: SavedOutputWindow;
  @state() private filter: SavedOutputFilter = 'all';
  @state() private thinking = false;
  @state() private query = '';

  private appliedPage?: SavedHistory['page'];

  override connectedCallback(): void {
    super.connectedCallback();
    this.setAttribute('role', 'dialog');
    this.setAttribute('aria-label', 'Saved output');
    this.addEventListener('keydown', this.closeOnEscape);
  }

  override disconnectedCallback(): void {
    this.removeEventListener('keydown', this.closeOnEscape);
    super.disconnectedCallback();
  }

  private readonly closeOnEscape = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    event.stopPropagation();
    this.onClose?.();
  };

  protected override willUpdate(changed: PropertyValues<this>): void {
    const history = this.history;
    if (changed.has('history') && history?.page && history.page !== this.appliedPage) {
      this.appliedPage = history.page;
      this.loaded = applySavedOutputPage(this.loaded, history.after, history.page);
    }
  }

  private renderTool(entry: NativeTimelineEntry) {
    const tool = entry.event.tool;
    const state = savedOutputToolState(entry);
    const command = nativeCommandText(tool);
    const raw = savedOutputRawTool(tool);
    return html`<article class=${state === 'failed' ? 'tool error' : 'tool'} data-kind="tool">
      <small>tool</small>
      <strong>${entry.text}</strong>
      <span class="badge ${state}" data-tool-state=${state}>${TOOL_STATE_LABEL[state]}</span>
      ${tool?.status && !['completed', 'failed', 'in_progress'].includes(tool.status)
        ? html`<span class="meta"> · ${tool.status}</span>`
        : nothing}
      ${command ? html`<pre data-testid="saved-tool-command">${command}</pre>` : nothing}
      ${raw.input !== undefined
        ? html`<details data-testid="saved-tool-input">
            <summary>Raw input</summary>
            <pre>${raw.input}</pre>
          </details>`
        : nothing}
      ${raw.output !== undefined
        ? html`<details data-testid="saved-tool-output">
            <summary>Raw output</summary>
            <pre>${raw.output}</pre>
          </details>`
        : nothing}
    </article>`;
  }

  private renderEntry(entry: NativeTimelineEntry) {
    if (entry.kind === 'tool') return this.renderTool(entry);
    const error = isSavedOutputError(entry);
    return html`<article class="${entry.kind}${error ? ' error' : ''}" data-kind=${entry.kind}>
      <small>${entry.kind}</small>
      <pre>${entry.text}</pre>
    </article>`;
  }

  private read(after: number | undefined) {
    if (after !== undefined) this.onRead?.(after);
  }

  override render() {
    const history = this.history;
    const loading = history?.loading ?? false;
    const entries = savedOutputTimeline(this.loaded, { includeThinking: this.thinking });
    const shown = filterSavedOutput(entries, this.filter, this.query);
    const previous = savedOutputPreviousAfter(this.loaded);
    const next = savedOutputNextAfter(this.loaded);
    const range = this.loaded
      ? `Events ${this.loaded.startAfter + 1}–${this.loaded.cursor}`
      : 'No page read yet';
    return html`<header>
        <div class="row">
          <span class="title">Saved output</span>
          <span class="meta" data-testid="saved-output-status"
            >${loading ? 'Reading saved page…' : history?.error || `${range}, read-only`}</span
          >
          <button type="button" data-testid="saved-output-close" @click=${() => this.onClose?.()}>
            Close
          </button>
        </div>
        <div class="row" role="group" aria-label="Filter saved output">
          ${SAVED_OUTPUT_FILTERS.map(
            ({ id, label }) =>
              html`<button
                type="button"
                data-filter=${id}
                aria-pressed=${this.filter === id ? 'true' : 'false'}
                @click=${() => (this.filter = id)}
              >
                ${label}
              </button>`,
          )}
          <button
            type="button"
            data-testid="saved-output-thinking"
            aria-pressed=${this.thinking ? 'true' : 'false'}
            @click=${() => (this.thinking = !this.thinking)}
          >
            Thinking
          </button>
          <input
            type="search"
            placeholder="Search saved output"
            aria-label="Search saved output"
            .value=${this.query}
            @input=${(event: Event) => (this.query = (event.target as HTMLInputElement).value)}
          />
        </div>
      </header>
      <main data-testid="saved-output-list">
        ${shown.length
          ? shown.map((entry) => this.renderEntry(entry))
          : html`<p class="meta">
              ${entries.length ? 'Nothing matches this filter.' : loading ? '' : 'No events.'}
            </p>`}
      </main>
      <footer>
        <button
          type="button"
          data-testid="saved-output-previous"
          ?disabled=${loading || previous === undefined}
          @click=${() => this.read(previous)}
        >
          Earlier page
        </button>
        <span class="meta">${shown.length} of ${entries.length} shown</span>
        <button
          type="button"
          data-testid="saved-output-next"
          ?disabled=${loading || next === undefined}
          @click=${() => this.read(next)}
        >
          Later page
        </button>
      </footer>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'native-saved-output-viewer': NativeSavedOutputViewer;
  }
}
