import { html, nothing, type TemplateResult } from 'lit';

import type { ConversationArtifactItem } from '@farmslot/protocol/native-session-models/artifacts';

export {
  artifactKindLabel,
  type CardReceiptLookup,
  type ConversationArtifactCard,
  type ConversationArtifactItem,
  extractConversationArtifacts,
  summarizeArtifactCard,
} from '@farmslot/protocol/native-session-models/artifacts';

export function renderConversationArtifactsDrawer(options: {
  open: boolean;
  items: readonly ConversationArtifactItem[];
  onClose: () => void;
  onSelect: (item: ConversationArtifactItem) => void;
}): TemplateResult | typeof nothing {
  const { open, items, onClose, onSelect } = options;
  if (!open || !items.length) return nothing;
  return html`<aside
    class="artifacts-drawer"
    role="region"
    aria-label="Conversation artifacts"
    data-testid="native-artifacts-drawer"
  >
    <div class="artifacts-drawer-header">
      <strong class="artifacts-drawer-title">Artifacts (${items.length})</strong>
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
      ${items.map(
        (item) =>
          html`<button
            type="button"
            class="artifacts-drawer-item"
            data-testid=${`native-artifact-item-${item.entryKey}-${item.cardIndex}`}
            @click=${() => onSelect(item)}
          >
            <span class="artifacts-item-top">
              <span class="artifacts-kind-badge" data-kind=${item.kind}>${item.kindLabel}</span>
              <span class="artifacts-item-title">${item.title}</span>
              ${item.receiptLabel
                ? html`<span class="artifacts-receipt-badge">${item.receiptLabel}</span>`
                : nothing}
            </span>
            ${item.summary
              ? html`<span class="artifacts-item-summary">${item.summary}</span>`
              : nothing}
          </button>`,
      )}
    </div>
  </aside>`;
}
