import { html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  type DropCompareResult,
  type DropDiffHunk,
  type DropItem,
  Methods,
} from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';

import { formatDropBytes } from './clipboard-panel-model.js';
import {
  dropComparePair,
  dropPairKey,
  hunkCounts,
  numberedLines,
  overBudgetText,
} from './drop-changes-model.js';
import { dropChangesStyles } from './drop-changes-styles.js';
import { dropToolStyles } from './drop-diagram-styles.js';

const SIGNS = { context: '', remove: '-', add: '+', note: '' } as const;

/**
 * What changed in a drop since its previous revision, one change at a time. Mount it to compare:
 * the request goes out only then. Both revisions are shown as text; neither is ever rendered.
 */
@customElement('drop-changes-view')
export class DropChangesView extends LitElement {
  static override styles = [dropToolStyles, dropChangesStyles];

  @property({ attribute: false }) drop?: DropItem;
  @state() private result?: DropCompareResult;
  @state() private error = '';
  @state() private index = 0;
  private requested = '';

  override connectedCallback(): void {
    super.connectedCallback();
    this.requestUpdate();
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.requested = '';
  }

  protected override willUpdate(): void {
    const key = dropPairKey(dropComparePair(this.drop));
    if (key !== this.requested) this.compare();
  }

  private compare(): void {
    const pair = dropComparePair(this.drop);
    const key = dropPairKey(pair);
    this.requested = key;
    this.result = undefined;
    this.error = '';
    this.index = 0;
    if (!pair) return;
    gateway.request<DropCompareResult>(Methods.DROP_COMPARE, pair).then(
      (result) => {
        if (this.requested === key) this.result = result;
      },
      (error: unknown) => {
        if (this.requested === key)
          this.error = error instanceof Error ? error.message : String(error);
      },
    );
  }

  private step(by: number): void {
    this.index += by;
    void this.updateComplete.then(() => this.renderRoot.querySelector('.lines')?.scrollTo(0, 0));
  }

  private renderHunk(hunk: DropDiffHunk) {
    return html`<div
      class="lines"
      tabindex="0"
      role="region"
      aria-label="Changed lines"
      data-testid="drop-changes-lines"
    >
      ${numberedLines(hunk).map(
        (line) =>
          html`<div class="line" data-kind=${line.kind}>
            <span class="number">${line.base ?? nothing}</span
            ><span class="number">${line.head ?? nothing}</span><span>${SIGNS[line.kind]}</span
            ><span class="text">${line.text}</span>
          </div>`,
      )}
    </div>`;
  }

  private renderResult(result: DropCompareResult) {
    const { base, head } = result;
    const summary = html`<span class="muted grow" data-testid="drop-changes-revisions">
      ${base.sha256.slice(0, 8)} (${formatDropBytes(base.byteLength)},
      ${new Date(base.pushedAt).toLocaleString()}) to ${head.sha256.slice(0, 8)}
      (${formatDropBytes(head.byteLength)}, ${new Date(head.pushedAt).toLocaleString()})
    </span>`;
    if (result.status === 'over-budget')
      return html`<div class="bar">${summary}</div>
        <div class="message" data-testid="drop-changes-over-budget">
          ${overBudgetText(result.limit)}
        </div>`;
    const { hunks } = result;
    const hunk = hunks[this.index];
    if (!hunk)
      return html`<div class="bar">${summary}</div>
        <div class="message">The text of both revisions is the same.</div>`;
    const { added, removed } = hunkCounts(hunks);
    return html`<div class="bar">
        ${summary}
        <span><span class="added">+${added}</span> <span class="removed">-${removed}</span></span>
        <button
          type="button"
          data-testid="drop-changes-previous"
          ?disabled=${this.index === 0}
          @click=${() => this.step(-1)}
        >
          Previous
        </button>
        <span aria-live="polite" data-testid="drop-changes-position">
          Change ${this.index + 1} of ${hunks.length}
        </span>
        <button
          type="button"
          data-testid="drop-changes-next"
          ?disabled=${this.index >= hunks.length - 1}
          @click=${() => this.step(1)}
        >
          Next
        </button>
      </div>
      ${this.renderHunk(hunk)}`;
  }

  protected override render() {
    if (!dropComparePair(this.drop))
      return html`<div class="message">No earlier revision of this drop is kept.</div>`;
    if (this.error)
      return html`<div class="message" data-tone="error" role="alert">${this.error}</div>
        <div class="bar"><button type="button" @click=${() => this.compare()}>Retry</button></div>`;
    if (!this.result) return html`<div class="message">Comparing revisions…</div>`;
    return this.renderResult(this.result);
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'drop-changes-view': DropChangesView;
  }
}
