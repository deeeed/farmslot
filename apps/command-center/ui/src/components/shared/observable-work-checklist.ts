import { css, html, LitElement, nothing, type PropertyValues, unsafeCSS } from 'lit';
import { customElement, property } from 'lit/decorators.js';

import {
  type NativeSessionObservableWork,
  nativeSessionObservableWorkView,
} from '@farmslot/protocol';
import { colors, publicationGateCssVariables } from '@farmslot/theme';

import { renderObservableWork } from './observable-work-strip.js';

/** An open chat's unit: its strip, which opens the named steps in a popover under it. */
@customElement('observable-work-checklist')
export class ObservableWorkChecklist extends LitElement {
  @property({ attribute: false }) work?: NativeSessionObservableWork;

  static styles = css`
    :host {
      ${unsafeCSS(publicationGateCssVariables('dark', 'checklist'))}
      display: block;
      flex: none;
      min-width: 0;
    }
    :host-context([data-theme='light']) {
      ${unsafeCSS(publicationGateCssVariables('light', 'checklist'))}
    }
    .toggle {
      display: flex;
      align-items: flex-start;
      width: 100%;
      padding: 0 0 0 10px;
      border: 0;
      background: none;
      color: var(--checklist-secondary);
      font: inherit;
      text-align: start;
      cursor: pointer;
      anchor-name: --work-steps;
    }
    .toggle observable-work-strip {
      flex: 1 1 auto;
      min-width: 0;
    }
    .toggle:hover {
      background: var(--checklist-surface);
    }
    .toggle:focus-visible {
      outline: 2px solid var(--checklist-accent);
      outline-offset: -2px;
    }
    .chevron {
      flex: none;
      font-size: 11px;
      line-height: 18px;
    }
    .toggle[aria-expanded='true'] .chevron {
      transform: rotate(90deg);
    }
    /* Anchored, so it stays under the strip while the page around it still moves. A browser
       without anchors centers it, as it does any popover. */
    .steps {
      box-sizing: border-box;
      width: min(480px, 100vw - 16px);
      max-height: 50vh;
      margin: 0;
      padding: 8px 12px;
      overflow: auto;
      border: 1px solid var(--checklist-border);
      border-radius: 8px;
      background: var(--checklist-background);
      box-shadow: 0 8px 24px rgb(0 0 0 / 30%);
      color: var(--checklist-text);
      font-size: 12px;
      line-height: 20px;
    }
    @supports (anchor-name: --a) {
      .steps {
        position-anchor: --work-steps;
        inset: anchor(bottom) auto auto calc(anchor(left) + 8px);
        margin-top: 2px;
        width: min(480px, anchor-size(width) - 16px);
      }
    }
    ol {
      margin: 0;
      padding: 0;
      list-style: none;
    }
    li {
      display: flex;
      gap: 8px;
    }
    .mark {
      flex: none;
      width: 1em;
      text-align: center;
    }
    .title {
      flex: 1;
      min-width: 0;
      overflow-wrap: anywhere;
    }
    .status {
      flex: none;
      color: var(--checklist-secondary);
    }
    li[data-status='in_progress'] .title {
      font-weight: 600;
    }
    li[data-status='in_progress'] .mark {
      color: var(--checklist-accent);
    }
    li[data-status='done'] .mark {
      color: ${unsafeCSS(colors.statusOk)};
    }
    li[data-status='failed'] .mark {
      color: ${unsafeCSS(colors.statusFail)};
    }
    li[data-status='done'] .title,
    li[data-status='skipped'] .title {
      color: var(--checklist-secondary);
    }
  `;

  private expanded = false;

  /** Another unit, or this one without its steps, closes the list. */
  protected override willUpdate(changed: PropertyValues<this>) {
    const last = changed.get('work');
    if (last && (last.id !== this.work?.id || !this.work.steps))
      this.renderRoot.querySelector<HTMLElement>('#steps')?.hidePopover();
  }

  private toggled(event: ToggleEvent) {
    this.expanded = event.newState === 'open';
    this.requestUpdate();
  }

  render() {
    if (!this.work) return nothing;
    const { steps, accessibleLabel } = nativeSessionObservableWorkView(this.work);
    if (!steps) return renderObservableWork(this.work, true);
    return html`<button
        type="button"
        class="toggle"
        data-testid="work-steps-toggle"
        popovertarget="steps"
        aria-expanded=${this.expanded ? 'true' : 'false'}
        aria-label=${`Steps of ${accessibleLabel}`}
      >
        <span class="chevron" aria-hidden="true">▸</span>${renderObservableWork(this.work, true)}
      </button>
      <div
        id="steps"
        class="steps"
        popover
        role="group"
        aria-label="Steps"
        data-testid="work-steps"
        @beforetoggle=${(event: ToggleEvent) => this.toggled(event)}
      >
        <ol>
          ${steps.map(
            ({ title, status, mark, statusLabel }) =>
              html`<li data-status=${status}>
                <span class="mark" aria-hidden="true">${mark}</span>
                <span class="title">${title}</span>
                <span class="status">${statusLabel}</span>
              </li>`,
          )}
        </ol>
      </div>`;
  }
}

/** The open chat's checklist, or nothing at all for a chat without a unit. */
export function renderObservableWorkChecklist(work: NativeSessionObservableWork | undefined) {
  return work
    ? html`<observable-work-checklist
        data-testid="observable-work-checklist"
        .work=${work}
      ></observable-work-checklist>`
    : nothing;
}
