import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property } from 'lit/decorators.js';

import {
  type NativeSessionObservableWork,
  type NativeSessionObservableWorkView,
  nativeSessionObservableWorkView,
} from '@farmslot/protocol';
import { largeJournalLabel } from '@farmslot/protocol/native-session-models';
import { colors, publicationGateCssVariables } from '@farmslot/theme';

import { renderWorkPrPill, type WorkPrPillTarget } from './work-pr-pill.js';

/** What a chat's row knows beside its unit. */
export interface ObservableWorkRowFacts {
  prs?: readonly WorkPrPillTarget[];
  journalBytes?: number;
}

/** A chat's Observable Work unit, in the look of a run's checklist strip. */
@customElement('observable-work-strip')
export class ObservableWorkStrip extends LitElement {
  @property({ attribute: false }) work?: NativeSessionObservableWork;
  @property({ attribute: false }) facts?: ObservableWorkRowFacts;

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
    .badges {
      display: flex;
      gap: 8px;
      height: 16px;
      overflow: hidden;
      font-size: 10px;
      line-height: 16px;
    }
    .item {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .badge.stale,
    .badge.journal,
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
    .segments {
      display: flex;
      gap: 2px;
      height: 3px;
    }
    .segments span {
      flex: 1;
      border-radius: 2px;
      background: var(--checklist-border);
    }
    .segments [data-status='done'] {
      background: ${unsafeCSS(colors.statusOk)};
    }
    .segments [data-status='in_progress'] {
      background: var(--checklist-accent);
    }
    .segments [data-status='failed'] {
      background: ${unsafeCSS(colors.statusFail)};
    }
    .segments [data-status='skipped'] {
      background: ${unsafeCSS(colors.statusUnknown)};
    }
  `;

  private renderBar({ progress, segments, accessibleLabel }: NativeSessionObservableWorkView) {
    if (!progress) return nothing;
    return html`<div
      class=${segments ? 'segments' : 'track'}
      role="progressbar"
      aria-label=${accessibleLabel}
      aria-valuemin="0"
      aria-valuemax=${progress.total}
      aria-valuenow=${progress.completed}
    >
      ${segments
        ? segments.map((status) => html`<span data-status=${status}></span>`)
        : html`<div class="fill" style=${`width:${progress.percent}%`}></div>`}
    </div>`;
  }

  /** A second line, only when there is something to say on it. */
  private renderBadges({ needsDecision, verified, stale }: NativeSessionObservableWorkView) {
    const { prs, journalBytes } = this.facts ?? {};
    const journal = largeJournalLabel(journalBytes);
    if (!needsDecision && !verified && !stale && !journal && !prs?.length) return nothing;
    return html`<div class="badges">
      ${needsDecision
        ? html`<span class="badge decision" data-testid="work-decision">Needs decision</span>`
        : nothing}
      ${verified
        ? html`<span class="badge verified" data-testid="work-verified">Verified</span>`
        : nothing}
      ${stale
        ? html`<span
            class="badge stale"
            data-testid="work-stale"
            title="Commits after the proof left it behind"
            >Stale</span
          >`
        : nothing}
      ${renderWorkPrPill(prs)}
      ${journal
        ? html`<span
            class="badge journal"
            data-testid="work-journal"
            title="A large session log slows this chat down. Roll it over."
            >${journal}</span
          >`
        : nothing}
    </div>`;
  }

  render() {
    if (!this.work) return nothing;
    const view = nativeSessionObservableWorkView(this.work);
    return html`<div title=${view.accessibleLabel}>
      <div class="label">
        ${view.counts ? html`<span class="counts">${view.counts}</span>` : nothing}
        <span class="item">${view.label}</span>
        <span class="badge" data-testid="work-state" data-state=${this.work.state}
          >${view.stateLabel}</span
        >
      </div>
      ${this.renderBar(view)} ${this.renderBadges(view)}
    </div>`;
  }
}

/** The strip, or nothing at all for a chat without a unit. `bar` insets it like a header row. */
export function renderObservableWork(
  work: NativeSessionObservableWork | undefined,
  { bar = false, facts }: { bar?: boolean; facts?: ObservableWorkRowFacts } = {},
) {
  return work
    ? html`<observable-work-strip
        data-testid="observable-work"
        ?bar=${bar}
        .work=${work}
        .facts=${facts}
      ></observable-work-strip>`
    : nothing;
}
