import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property } from 'lit/decorators.js';

import { colors, radii } from '../../styles/theme-tokens.js';
import { type NeedsYouItem, waitAgeLabel } from '../decisions/needs-you-model.js';
import { needsYouLinks } from '../decisions/needs-you-renderers.js';

import { frontDoorStyles } from './front-door-styles.js';

const SHOWN = 6;

/** What waits on a person now, longest wait first, each linked to the screen that answers it. */
@customElement('needs-call-list')
export class NeedsCallList extends LitElement {
  @property({ attribute: false }) items: readonly NeedsYouItem[] = [];

  static styles = [
    frontDoorStyles,
    css`
      :host {
        display: block;
      }
      ul {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
        gap: 8px;
        margin: 0;
        padding: 0;
        list-style: none;
      }
      li {
        display: flex;
        flex-direction: column;
        gap: 6px;
        min-width: 0;
        padding: 10px 12px;
        border: 1px solid ${unsafeCSS(colors.bgCardHover)};
        border-left: 3px solid ${unsafeCSS(colors.statusWarn)};
        border-radius: ${unsafeCSS(radii.md)};
        background: ${unsafeCSS(colors.bgCard)};
      }
      .row {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 6px;
      }
      .title {
        overflow-wrap: anywhere;
        font-weight: 600;
      }
      .about {
        display: -webkit-box;
        margin: 0;
        overflow: hidden;
        color: ${unsafeCSS(colors.textSecondary)};
        overflow-wrap: anywhere;
        -webkit-box-orient: vertical;
        -webkit-line-clamp: 3;
      }
      .more {
        display: inline-block;
        margin-top: 8px;
      }
      @media (max-width: 420px) {
        ul {
          grid-template-columns: 1fr;
        }
      }
    `,
  ];

  private renderItem(item: NeedsYouItem, now: number) {
    const age = waitAgeLabel(item.sinceMs, now);
    const about = item.kind === 'decision' ? item.decision.description : '';
    return html`<li data-testid="needs-call-card" data-needs-key=${item.key}>
      <div class="row">
        <span class="tag warn">${item.kindLabel}</span>
        ${age ? html`<span class="muted">waiting ${age}</span>` : nothing}
        <span class="muted">${[item.project, item.node].filter(Boolean).join(' · ')}</span>
      </div>
      <span class="title">${item.title}</span>
      ${about ? html`<p class="about" title=${about}>${about}</p>` : nothing}
      <div class="row">
        ${needsYouLinks(item).map(
          ({ href, label }, index) =>
            html`<a class="btn ${index ? '' : 'primary'}" data-testid="needs-call-open" href=${href}
              >${label} →</a
            >`,
        )}
      </div>
    </li>`;
  }

  override render() {
    const { items } = this;
    if (!items.length)
      return html`<p class="muted" data-testid="needs-call-empty">Nothing waits on you.</p>`;
    const now = Date.now();
    return html`<ul>
        ${items.slice(0, SHOWN).map((item) => this.renderItem(item, now))}
      </ul>
      ${items.length > SHOWN
        ? html`<a class="more" href="#decisions">${items.length - SHOWN} more in Needs You</a>`
        : nothing}`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'needs-call-list': NeedsCallList;
  }
}
