import { css, html, nothing, type TemplateResult, unsafeCSS } from 'lit';

import {
  type ConversationArtifactItem,
  splitConversationArtifacts,
} from '@farmslot/protocol/native-session-models/artifacts';

import { colors } from '../../styles/theme-tokens.js';

export {
  artifactKindLabel,
  type CardReceiptLookup,
  type ConversationArtifactCard,
  type ConversationArtifactItem,
  countConversationArtifactDecisions,
  extractConversationArtifacts,
  inferredCardReceipts,
  summarizeArtifactCard,
} from '@farmslot/protocol/native-session-models/artifacts';

export interface ConversationArtifactsDrawerOptions {
  open: boolean;
  items: readonly ConversationArtifactItem[];
  onClose: () => void;
  /** Jump to the card in the timeline (closes the drawer). */
  onSelect: (item: ConversationArtifactItem) => void;
  /** Dismiss an open decision card in place, keeping the drawer open. */
  onDismiss?: (item: ConversationArtifactItem) => void;
}

function renderItemTop(item: ConversationArtifactItem): TemplateResult {
  return html`<span class="artifacts-item-top">
    <span class="artifacts-kind-badge" data-kind=${item.kind}>${item.kindLabel}</span>
    <span class="artifacts-item-title">${item.title}</span>
    ${item.receiptLabel
      ? html`<span class="artifacts-receipt-badge" data-state=${item.decisionState}
          >${item.receiptLabel}</span
        >`
      : nothing}
  </span>`;
}

function renderOpenItem(
  item: ConversationArtifactItem,
  options: ConversationArtifactsDrawerOptions,
): TemplateResult {
  const testId = `native-artifact-item-${item.entryKey}-${item.cardIndex}`;
  return html`<div class="artifacts-drawer-item artifacts-open-item" data-testid=${testId}>
    ${renderItemTop(item)}
    ${item.summary ? html`<span class="artifacts-item-summary">${item.summary}</span>` : nothing}
    <span class="artifacts-item-actions">
      <button
        type="button"
        class="primary"
        data-testid=${`${testId}-handle`}
        @click=${() => options.onSelect(item)}
      >
        Handle
      </button>
      ${options.onDismiss
        ? html`<button
            type="button"
            data-testid=${`${testId}-dismiss`}
            @click=${() => options.onDismiss?.(item)}
          >
            Dismiss
          </button>`
        : nothing}
    </span>
  </div>`;
}

function renderPastItem(
  item: ConversationArtifactItem,
  onSelect: (item: ConversationArtifactItem) => void,
): TemplateResult {
  const detail = item.receiptSummary ?? item.summary;
  return html`<button
    type="button"
    class="artifacts-drawer-item"
    data-testid=${`native-artifact-item-${item.entryKey}-${item.cardIndex}`}
    @click=${() => onSelect(item)}
  >
    ${renderItemTop(item)}
    ${detail ? html`<span class="artifacts-item-summary">${detail}</span>` : nothing}
  </button>`;
}

export function renderConversationArtifactsDrawer(
  options: ConversationArtifactsDrawerOptions,
): TemplateResult | typeof nothing {
  const { open, items, onClose, onSelect } = options;
  if (!open || !items.length) return nothing;
  const { open: openItems, past } = splitConversationArtifacts(items);
  return html`<aside
    class="artifacts-drawer"
    role="region"
    aria-label="Conversation cards"
    data-testid="native-artifacts-drawer"
  >
    <div class="artifacts-drawer-header">
      <strong class="artifacts-drawer-title">Cards (${items.length})</strong>
      <button
        type="button"
        class="artifacts-drawer-close"
        data-testid="native-artifacts-close"
        @click=${onClose}
      >
        Close
      </button>
    </div>
    <div class="artifacts-drawer-list">
      <h4 class="artifacts-section-title" data-testid="native-artifacts-open-title">
        Open (${openItems.length})
      </h4>
      ${openItems.length
        ? openItems.map((item) => renderOpenItem(item, options))
        : html`<p class="artifacts-empty">No decisions waiting.</p>`}
      ${past.length
        ? html`<h4 class="artifacts-section-title" data-testid="native-artifacts-past-title">
              Past (${past.length})
            </h4>
            ${past.map((item) => renderPastItem(item, onSelect))}`
        : nothing}
    </div>
  </aside>`;
}

/** Open / Past sections; the base drawer and row styles live in native-session-styles. */
export const nativeArtifactsDrawerStyles = css`
  .artifacts-section-title {
    grid-column: 1 / -1;
    margin: 2px 0 0;
    font-size: 11px;
    font-weight: 600;
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .artifacts-empty {
    grid-column: 1 / -1;
    margin: 0;
    font-size: 11px;
    color: ${unsafeCSS(colors.textMuted)};
  }
  .artifacts-item-actions {
    display: flex;
    gap: 6px;
    margin-top: 2px;
  }
  .artifacts-item-actions button {
    padding: 2px 8px;
    font-size: 11px;
  }
  .artifacts-receipt-badge:is([data-state='dismissed'], [data-state='superseded']) {
    background: rgba(148, 163, 184, 0.16);
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .artifacts-receipt-badge[data-state='pending'] {
    background: rgba(250, 204, 21, 0.14);
    color: ${unsafeCSS(colors.statusWarn)};
  }
`;
