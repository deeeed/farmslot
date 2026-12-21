import { html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  type DropCompareResult,
  type DropDiffHunk,
  type DropItem,
  Methods,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { ResourceQueryController } from '../shared/resource-query-controller.js';

import { formatDropBytes } from './clipboard-panel-model.js';
import {
  comparisonRefused,
  dropComparePair,
  dropPairKey,
  hunkCounts,
  numberedLines,
  omissionText,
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
  @state() private index = 0;
  private pairKey = '';
  private readonly comparison = new ResourceQueryController<DropCompareResult>(this);

  protected override willUpdate(): void {
    const pair = dropComparePair(this.drop);
    const key = dropPairKey(pair);
    if (key === this.pairKey) return;
    this.pairKey = key;
    this.index = 0;
    this.comparison.setQuery(
      pair && resourceQuery<DropCompareResult>(Methods.DROP_COMPARE, { ...pair }),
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
    if (result.status === 'metadata-only')
      return html`<div class="bar">${summary}</div>
        <div class="message" data-testid="drop-changes-omitted">
          ${omissionText(result.reason)}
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
    const { data, error } = this.comparison.state;
    if (data && !comparisonRefused(error)) return this.renderResult(data);
    if (!error) return html`<div class="message">Comparing revisions…</div>`;
    return html`<div class="message" data-tone="error" role="alert">${error.message}</div>
      <div class="bar">
        <button type="button" @click=${() => void this.comparison.retry()}>Retry</button>
      </div>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'drop-changes-view': DropChangesView;
  }
}
