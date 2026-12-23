import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import type { PendingDecision } from '@farmslot/protocol';
import { isResultDecision } from '@farmslot/review-dispatch';

import { colors, radii } from '../../styles/theme-tokens.js';
import { decisionWorkspaceLink } from '../decisions/decision-card-renderers.js';
import { resolveInboxDecision } from '../decisions/decision-inbox-actions.js';
import { type NeedsYouItem, waitAgeLabel } from '../decisions/needs-you-model.js';
import { needsYouRowHref } from '../decisions/needs-you-renderers.js';

import { frontDoorStyles } from './front-door-styles.js';

const SHOWN = 6;

/** Decisions whose answer needs more than this card shows: they open their own screen. */
function answersHere(decision: PendingDecision): boolean {
  return (
    !isResultDecision(decision) &&
    decision.type !== 'improvement' &&
    decisionWorkspaceLink(decision) === null &&
    decision.actions.length > 0
  );
}

/** What waits on a person now, longest wait first, with the plain decisions answered in place. */
@customElement('needs-call-list')
export class NeedsCallList extends LitElement {
  @property({ attribute: false }) items: readonly NeedsYouItem[] = [];
  /** False while the inbox is not current, so an answer never lands on a stale card. */
  @property({ type: Boolean }) actable = false;
  @state() private resolving: ReadonlySet<string> = new Set();
  @state() private errors: ReadonlyMap<string, string> = new Map();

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

  private async answer(decision: PendingDecision, actionId: string): Promise<void> {
    const { id } = decision;
    if (this.resolving.has(id)) return;
    this.resolving = new Set([...this.resolving, id]);
    this.errors = new Map([...this.errors].filter(([key]) => key !== id));
    try {
      await resolveInboxDecision(id, actionId, decision);
    } catch (error) {
      this.errors = new Map([
        ...this.errors,
        [id, error instanceof Error ? error.message : String(error)],
      ]);
    } finally {
      this.resolving = new Set([...this.resolving].filter((key) => key !== id));
    }
  }

  private renderActions(item: NeedsYouItem) {
    if (item.kind !== 'decision')
      return html`<a class="btn primary" href=${needsYouRowHref(item)}
        >${item.kind === 'session' ? 'Open chat' : 'Open run'}</a
      >`;
    const { decision } = item;
    if (!answersHere(decision)) {
      const link = decisionWorkspaceLink(decision) ?? {
        href: `#decisions?gate=${encodeURIComponent(decision.id)}`,
        label: 'Open decision',
      };
      return html`<a class="btn primary" href=${link.href}>${link.label}</a>`;
    }
    const busy = this.resolving.has(decision.id);
    return decision.actions.map(
      (action) =>
        html`<button
          type="button"
          class="btn ${action.style === 'primary' || action.style === 'danger' ? action.style : ''}"
          data-testid="needs-call-action"
          data-action-id=${action.id}
          title=${action.description ?? ''}
          ?disabled=${busy || !this.actable}
          @click=${() => void this.answer(decision, action.id)}
        >
          ${action.label}
        </button>`,
    );
  }

  private renderItem(item: NeedsYouItem, now: number) {
    const age = waitAgeLabel(item.sinceMs, now);
    const about = item.kind === 'decision' ? item.decision.description : '';
    const error = item.kind === 'decision' ? this.errors.get(item.decision.id) : undefined;
    return html`<li data-testid="needs-call-card" data-needs-key=${item.key}>
      <div class="row">
        <span class="tag warn">${item.kindLabel}</span>
        ${age ? html`<span class="muted">waiting ${age}</span>` : nothing}
        <span class="muted">${[item.project, item.node].filter(Boolean).join(' · ')}</span>
      </div>
      <span class="title">${item.title}</span>
      ${about ? html`<p class="about" title=${about}>${about}</p>` : nothing}
      <div class="row">${this.renderActions(item)}</div>
      ${error ? html`<div class="error" role="alert">${error}</div>` : nothing}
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
