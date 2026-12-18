import { css, html, LitElement, nothing, type PropertyValues } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { repeat } from 'lit/directives/repeat.js';

import {
  collectPinnedPlanCards,
  type CopilotStatusResult,
  executePlanCardReply,
  Methods,
  type NativeSessionSendResult,
  type PinnedPlanCardEntry,
  resolvePlanCardLeadTarget,
  type WorkGraphCardReceiptStatus,
  workGraphCardReceiptToInteractiveReceipt,
  type WorkGraphGetResult,
  type WorkGraphProjection,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import '../chat/native-interactive-card.js';

import { gateway } from '../../gateway-client.js';
import { navigateHash } from '../../utils/url-state.js';
import type {
  NativeInteractiveCardSubmitDetail,
  NativeInteractiveCardSubmitOutcome,
} from '../chat/native-interactive-card.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';

const copilotStatusQuery = resourceQuery<CopilotStatusResult>(Methods.COPILOT_STATUS, {});

function createReplyCommandId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `plan-card-${globalThis.crypto.randomUUID()}`;
  }
  return `plan-card-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

@customElement('plan-lead-cards')
export class PlanLeadCardsElement extends LitElement {
  @property({ attribute: false }) graphs: readonly WorkGraphProjection[] = [];
  @property({ type: String }) focusedGraphId = '';

  @state() private _showResolved = false;
  @state() private _busyCardKey = '';
  @state() private _notice = '';
  @state() private _error = '';
  @state() private _dismissResetCounts: Readonly<Record<string, number>> = {};

  private readonly _copilotQuery = new ResourceQueryController<CopilotStatusResult>(this);
  private readonly _cardQueries = new Map<string, ResourceQueryController<WorkGraphGetResult>>();

  static styles = css`
    :host {
      display: block;
    }

    .lead-cards-section {
      display: flex;
      flex-direction: column;
      gap: 10px;
      padding: 12px 14px;
      background: var(--bg-surface, #12121a);
      border: 1px solid var(--border, #2a2a44);
      border-radius: 12px;
    }

    .lead-cards-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
    }

    .lead-cards-title-row {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }

    .lead-cards-title {
      font-size: 0.86rem;
      font-weight: 700;
      color: var(--text-primary, #e0e0e8);
      letter-spacing: 0.01em;
    }

    .lead-pill {
      display: inline-flex;
      align-items: center;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 0.72rem;
      font-weight: 600;
      background: rgba(99, 102, 241, 0.16);
      color: var(--accent, #818cf8);
      border: 1px solid rgba(99, 102, 241, 0.3);
    }

    .lead-pill--muted {
      background: rgba(148, 163, 184, 0.12);
      color: var(--text-muted, #94a3b8);
      border-color: rgba(148, 163, 184, 0.25);
    }

    .lead-toggle-btn {
      padding: 4px 10px;
      border-radius: 7px;
      border: 1px solid var(--border, #2a2a44);
      background: var(--bg-elevated, #1a1a2e);
      color: var(--text-secondary, #cbd5e1);
      font-size: 0.75rem;
      font-weight: 600;
      cursor: pointer;
    }

    .lead-toggle-btn:hover {
      border-color: var(--accent, #6366f1);
      color: var(--text-primary, #f8fafc);
    }

    .lead-notice {
      font-size: 0.78rem;
      padding: 6px 10px;
      border-radius: 8px;
      background: rgba(16, 185, 129, 0.12);
      color: var(--status-ok, #34d399);
      border: 1px solid rgba(16, 185, 129, 0.3);
    }

    .lead-error {
      font-size: 0.78rem;
      padding: 6px 10px;
      border-radius: 8px;
      background: rgba(239, 68, 68, 0.12);
      color: var(--status-error, #f87171);
      border: 1px solid rgba(239, 68, 68, 0.32);
    }

    .lead-cards-grid {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }

    .lead-card-item {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }

    .lead-card-meta {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: 0.73rem;
      color: var(--text-muted, #94a3b8);
    }

    .lead-card-meta-left {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      flex-wrap: wrap;
    }

    .lead-card-graph {
      font-weight: 600;
      color: var(--text-secondary, #cbd5e1);
    }

    .lead-card-id {
      font-family: var(--font-mono, ui-monospace, monospace);
      font-size: 0.7rem;
      opacity: 0.85;
    }
  `;

  override connectedCallback(): void {
    super.connectedCallback();
    this._syncCardQueries();
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this._copilotQuery.setQuery(undefined);
    for (const ctrl of this._cardQueries.values()) {
      ctrl.setQuery(undefined);
      ctrl.hostDisconnected();
      this.removeController(ctrl);
    }
    this._cardQueries.clear();
  }

  protected override willUpdate(changed: PropertyValues<this>): void {
    if (changed.has('graphs')) {
      this._syncCardQueries();
    }
  }

  private _syncCardQueries(): void {
    const needed = new Set<string>();
    let anyCards = false;
    for (const item of this.graphs) {
      if (item.graph.status === 'archived') continue;
      if ((item.cardCount ?? 0) > 0 || (item.cards?.length ?? 0) > 0) {
        anyCards = true;
      }
      if ((item.cardCount ?? 0) > 0 && !item.cards?.length) {
        needed.add(item.graph.id);
      }
    }
    this._copilotQuery.setQuery(anyCards ? copilotStatusQuery : undefined);
    for (const [graphId, ctrl] of this._cardQueries) {
      if (!needed.has(graphId)) {
        ctrl.setQuery(undefined);
        ctrl.hostDisconnected();
        this.removeController(ctrl);
        this._cardQueries.delete(graphId);
      }
    }
    for (const graphId of needed) {
      if (!this._cardQueries.has(graphId)) {
        const ctrl = new ResourceQueryController<WorkGraphGetResult>(this);
        ctrl.setQuery(resourceQuery<WorkGraphGetResult>(Methods.WORK_GRAPH_GET, { graphId }));
        this._cardQueries.set(graphId, ctrl);
      }
    }
  }

  private _hydratedGraphs(): WorkGraphProjection[] {
    return this.graphs.map((item) => {
      if (item.cards?.length) return item;
      const loaded = this._cardQueries.get(item.graph.id)?.state.data?.graph.cards;
      return loaded?.length ? { ...item, cards: loaded } : item;
    });
  }

  private _bumpDismissReset(cardKey: string): void {
    this._dismissResetCounts = {
      ...this._dismissResetCounts,
      [cardKey]: (this._dismissResetCounts[cardKey] ?? 0) + 1,
    };
  }

  private _cardActable(graphId: string): boolean {
    if (gateway.connectionState !== 'connected' || gateway.workspaceAccess !== 'farm') return false;
    const ctrl = this._cardQueries.get(graphId);
    return ctrl ? ctrl.actable : true;
  }

  private async _requireCurrentEntry(entry: PinnedPlanCardEntry): Promise<{
    graph: WorkGraphProjection | undefined;
    copilotSession: CopilotStatusResult['session'] | undefined;
  }> {
    if (gateway.connectionState !== 'connected' || gateway.workspaceAccess !== 'farm') {
      throw new Error('Wait for a current gateway connection before acting on a Plan card.');
    }
    const cardCtrl = this._cardQueries.get(entry.graphId);
    let graph = this.graphs.find((item) => item.graph.id === entry.graphId);
    if (cardCtrl) {
      const fresh = await cardCtrl.requireCurrent();
      graph = fresh.graph;
      const latestCard = fresh.graph.cards?.find((c) => c.id === entry.card.id);
      if (
        !latestCard ||
        latestCard.revision !== entry.card.revision ||
        (entry.card.incarnation && latestCard.incarnation !== entry.card.incarnation)
      ) {
        throw new Error(
          'This Plan card updated while you were editing; review the latest version.',
        );
      }
    }
    if (!this._copilotQuery.actable) {
      throw new Error('Wait for current Co-Pilot Lead status before sending a response.');
    }
    const latestCopilot = await this._copilotQuery.requireCurrent();
    return { graph, copilotSession: latestCopilot.session };
  }

  private async _handleSubmitReply(
    entry: PinnedPlanCardEntry,
    detail: NativeInteractiveCardSubmitDetail,
  ): Promise<NativeInteractiveCardSubmitOutcome> {
    this._error = '';
    this._notice = '';
    const cardKey = `${entry.graphId}:${entry.card.id}`;
    this._busyCardKey = cardKey;
    try {
      const { graph, copilotSession } = await this._requireCurrentEntry(entry);
      const target = resolvePlanCardLeadTarget({
        copilot: copilotSession,
        authorSessionId: entry.card.authorSessionId,
        graphNodes: graph?.nodes,
      });
      if (!target) {
        this._error = 'Start Co-Pilot Lead before sending a response from Plan.';
        return { status: 'failed' };
      }
      const outcome = await executePlanCardReply({
        entry,
        target,
        commandId: createReplyCommandId(),
        replyText: detail.replyText,
        summary: detail.summary,
        transition: (input) => gateway.request(Methods.WORK_GRAPH_CARD_TRANSITION, input),
        send: (input) =>
          gateway.request<NativeSessionSendResult>(Methods.NATIVE_SESSION_SEND, input),
      });
      if ('error' in outcome && outcome.error) this._error = outcome.error;
      if ('notice' in outcome && outcome.notice) this._notice = outcome.notice;
      return outcome.status === 'queued'
        ? { status: 'queued', commandId: outcome.commandId }
        : { status: outcome.status };
    } catch (err) {
      this._error = err instanceof Error ? err.message : String(err);
      return { status: 'failed' };
    } finally {
      if (this._busyCardKey === cardKey) this._busyCardKey = '';
    }
  }

  private async _transitionCard(
    entry: PinnedPlanCardEntry,
    receiptStatus: WorkGraphCardReceiptStatus,
  ): Promise<void> {
    const cardKey = `${entry.graphId}:${entry.card.id}`;
    this._busyCardKey = cardKey;
    this._error = '';
    this._notice = '';
    try {
      const cardCtrl = this._cardQueries.get(entry.graphId);
      if (cardCtrl) await cardCtrl.requireCurrent();
      await gateway.request(Methods.WORK_GRAPH_CARD_TRANSITION, {
        graphId: entry.graphId,
        cardId: entry.card.id,
        expectedRevision: entry.card.revision,
        ...(entry.card.incarnation ? { expectedIncarnation: entry.card.incarnation } : {}),
        receiptStatus,
        ...(receiptStatus === 'open' ? { pendingCommand: null } : {}),
      });
    } catch (err) {
      if (receiptStatus === 'dismissed') {
        this._bumpDismissReset(cardKey);
      }
      this._error = err instanceof Error ? err.message : String(err);
    } finally {
      if (this._busyCardKey === cardKey) this._busyCardKey = '';
    }
  }

  private _renderCardEntry(entry: PinnedPlanCardEntry) {
    const cardKey = `${entry.graphId}:${entry.card.id}`;
    const resetNonce = this._dismissResetCounts[cardKey] ?? 0;
    // Keep identity stable across pendingCommand claims so drafts survive rejected sends.
    const cardInstanceKey = `${cardKey}:${entry.card.incarnation ?? ''}:${entry.card.revision}:${entry.card.receiptStatus}:${resetNonce}`;
    const busy = this._busyCardKey === cardKey;
    const actable = this._cardActable(entry.graphId);
    const isResolved = entry.card.receiptStatus !== 'open';
    return html`
      <article
        class="lead-card-item"
        data-testid=${`plan-lead-card-${entry.card.id}`}
        data-graph-id=${entry.graphId}
        data-receipt-status=${entry.card.receiptStatus}
      >
        <div class="lead-card-meta">
          <div class="lead-card-meta-left">
            <span class="lead-card-graph">${entry.graphTitle}</span>
            <span>·</span>
            <span>${entry.graphProject}</span>
            <span>·</span>
            <span class="lead-card-id">${entry.card.id}</span>
          </div>
          ${isResolved
            ? html`<button
                type="button"
                class="lead-toggle-btn"
                data-testid=${`plan-lead-card-reopen-${entry.card.id}`}
                ?disabled=${busy || !actable}
                @click=${() => void this._transitionCard(entry, 'open')}
              >
                Reopen
              </button>`
            : nothing}
        </div>
        <native-interactive-card
          .card=${entry.card.card}
          .cardKey=${cardInstanceKey}
          .receipt=${workGraphCardReceiptToInteractiveReceipt(entry.card)}
          ?disabled=${busy || !actable}
          .discoverModels=${false}
          .onSubmitReply=${(detail: NativeInteractiveCardSubmitDetail) =>
            this._handleSubmitReply(entry, detail)}
          .onNavigate=${(_target: unknown, hash: string) => navigateHash(hash)}
          @card-dismiss=${() => void this._transitionCard(entry, 'dismissed')}
        ></native-interactive-card>
      </article>
    `;
  }

  override render() {
    const entries = collectPinnedPlanCards(this._hydratedGraphs(), this.focusedGraphId);
    if (entries.length === 0) return nothing;

    const openEntries = entries.filter((entry) => entry.card.receiptStatus === 'open');
    const resolvedEntries = entries.filter((entry) => entry.card.receiptStatus !== 'open');

    return html`
      <section class="lead-cards-section" data-testid="plan-lead-cards">
        <div class="lead-cards-head">
          <div class="lead-cards-title-row">
            <span class="lead-cards-title">Co-Pilot Lead Cards</span>
            <span class="lead-pill" data-testid="plan-lead-cards-open-count">
              ${openEntries.length} open
            </span>
            ${resolvedEntries.length > 0
              ? html`<span
                  class="lead-pill lead-pill--muted"
                  data-testid="plan-lead-cards-resolved-count"
                >
                  ${resolvedEntries.length} past/dismissed
                </span>`
              : nothing}
          </div>
          ${resolvedEntries.length > 0
            ? html`<button
                type="button"
                class="lead-toggle-btn"
                data-testid="plan-lead-cards-toggle-resolved"
                @click=${() => {
                  this._showResolved = !this._showResolved;
                }}
              >
                ${this._showResolved
                  ? 'Hide past & dismissed'
                  : `Show past & dismissed (${resolvedEntries.length})`}
              </button>`
            : nothing}
        </div>

        ${this._notice
          ? html`<div class="lead-notice" data-testid="plan-lead-cards-notice">
              ${this._notice}
            </div>`
          : nothing}
        ${this._error
          ? html`<div class="lead-error" data-testid="plan-lead-cards-error">${this._error}</div>`
          : nothing}
        ${openEntries.length > 0
          ? html`<div class="lead-cards-grid" data-testid="plan-lead-cards-open-list">
              ${repeat(
                openEntries,
                (entry) => `${entry.graphId}:${entry.card.id}`,
                (entry) => this._renderCardEntry(entry),
              )}
            </div>`
          : nothing}
        ${this._showResolved && resolvedEntries.length > 0
          ? html`<div class="lead-cards-grid" data-testid="plan-lead-cards-resolved-list">
              ${repeat(
                resolvedEntries,
                (entry) => `${entry.graphId}:${entry.card.id}`,
                (entry) => this._renderCardEntry(entry),
              )}
            </div>`
          : nothing}
      </section>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'plan-lead-cards': PlanLeadCardsElement;
  }
}
