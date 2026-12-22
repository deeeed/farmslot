import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property } from 'lit/decorators.js';

import {
  type NativeSessionObservableWork,
  nativeSessionObservableWorkView,
} from '@farmslot/protocol';
import { colors, publicationGateCssVariables } from '@farmslot/theme';

/** A chat's Observable Work unit, in the look of a run's checklist strip. */
@customElement('observable-work-strip')
export class ObservableWorkStrip extends LitElement {
  @property({ attribute: false }) work?: NativeSessionObservableWork;

  static styles = css`
    :host {
      ${unsafeCSS(publicationGateCssVariables('dark', 'checklist'))}
      display: block;
      /* A caller in a row sizes it; growing here would stretch it down a column. */
      flex: none;
      min-width: 0;
      box-sizing: border-box;
      font-size: 11px;
      line-height: 18px;
      color: var(--checklist-secondary);
    }
    :host([bar]) {
      padding: 0 10px 3px;
    }
    :host-context([data-theme='light']) {
      ${unsafeCSS(publicationGateCssVariables('light', 'checklist'))}
    }
    .label {
      display: flex;
      gap: 6px;
    }
    .counts,
    .badge {
      flex: none;
      font-variant-numeric: tabular-nums;
    }
    .item {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .badge.decision {
      color: ${unsafeCSS(colors.statusWarn)};
    }
    .badge.verified {
      color: ${unsafeCSS(colors.statusOk)};
    }
    .track {
      height: 2px;
      border-radius: 2px;
      overflow: hidden;
      background: var(--checklist-border);
    }
    .fill {
      height: 100%;
      background: var(--checklist-accent);
    }
  `;

  render() {
    if (!this.work) return nothing;
    const view = nativeSessionObservableWorkView(this.work);
    const { progress } = view;
    return html`<div title=${view.accessibleLabel}>
      <div class="label">
        ${view.counts ? html`<span class="counts">${view.counts}</span>` : nothing}
        <span class="item">${view.label}</span>
        ${view.needsDecision
          ? html`<span class="badge decision" data-testid="work-decision">Needs decision</span>`
          : nothing}
        ${view.verified
          ? html`<span class="badge verified" data-testid="work-verified">Verified</span>`
          : nothing}
        <span class="badge" data-testid="work-state" data-state=${this.work.state}
          >${view.stateLabel}</span
        >
      </div>
      ${progress
        ? html`<div
            class="track"
            role="progressbar"
            aria-label=${view.accessibleLabel}
            aria-valuemin="0"
            aria-valuemax=${progress.total}
            aria-valuenow=${progress.completed}
          >
            <div class="fill" style=${`width:${progress.percent}%`}></div>
          </div>`
        : nothing}
    </div>`;
  }
}

/** The strip, or nothing at all for a chat without a unit. `bar` insets it like a header row. */
export function renderObservableWork(work: NativeSessionObservableWork | undefined, bar = false) {
  return work
    ? html`<observable-work-strip
        data-testid="observable-work"
        ?bar=${bar}
        .work=${work}
      ></observable-work-strip>`
    : nothing;
}
