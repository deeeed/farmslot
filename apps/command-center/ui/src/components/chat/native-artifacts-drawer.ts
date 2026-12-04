import { html, nothing, type TemplateResult } from 'lit';

import {
  buildStandaloneHtmlSandboxSrcDoc,
  type InteractiveCardEnvelope,
  type InteractiveCardReceipt,
  type NativeInteractiveCard,
  parseInteractiveCards,
  type PersistedChatArtifactSummary,
  STANDALONE_HTML_SANDBOX_CSP,
  type VisualCardTheme,
} from '@farmslot/protocol';
import type { NativeTimelineEntry } from '@farmslot/protocol/client-cache';

export type ConversationArtifactCard = NativeInteractiveCard;

export interface ConversationArtifactItem {
  id: string;
  entryKey: number;
  cardIndex: number;
  cardKey: string;
  kind: string;
  kindLabel: string;
  title: string;
  summary: string;
  timestamp?: string;
  receiptPhase?: InteractiveCardReceipt['phase'];
  receiptLabel?: string;
  card: ConversationArtifactCard;
}

const ARTIFACT_KIND_LABELS: Record<string, string> = {
  choice: 'Choice',
  dispatch: 'Dispatch',
  confirm: 'Confirm',
  'review-gate': 'Review gate',
  navigate: 'Navigate',
  media: 'Media',
  diff: 'Diff',
  visual: 'Visual',
  html: 'HTML',
};

export function artifactKindLabel(kind: string): string {
  return ARTIFACT_KIND_LABELS[kind] ?? kind;
}

function receiptLabelFor(receipt: InteractiveCardReceipt | undefined): string | undefined {
  if (!receipt) return undefined;
  switch (receipt.phase) {
    case 'queued':
      return 'Queued';
    case 'submitted':
      return 'Sent';
    case 'dispatching':
      return 'Dispatching';
    case 'dispatched':
      return 'Dispatched';
    case 'dispatch-uncertain':
      return 'Uncertain';
    case 'dismissed':
      return 'Dismissed';
  }
}

export function summarizeArtifactCard(card: ConversationArtifactCard): string {
  switch (card.kind) {
    case 'choice': {
      const qCount = card.questions.length;
      if (qCount === 1) {
        const prompt = card.questions[0]!.prompt;
        const optCount = card.questions[0]!.options.length;
        return `${prompt} · ${optCount} ${optCount === 1 ? 'option' : 'options'}`;
      }
      return `${qCount} questions`;
    }
    case 'dispatch': {
      const parts = [card.project, card.task, card.flow, card.runner].filter(Boolean);
      return parts.length ? parts.join(' · ') : (card.detail ?? 'Dispatch proposal');
    }
    case 'confirm': {
      const severity = card.severity ? `${card.severity} · ` : '';
      if (card.steps?.length) {
        return `${severity}${card.steps.length} ${card.steps.length === 1 ? 'step' : 'steps'}`;
      }
      return `${severity}${card.detail ?? 'Confirmation required'}`;
    }
    case 'review-gate': {
      const parts = [
        card.ticket,
        card.statusBadge,
        card.claims?.length ? `${card.claims.length} claims` : undefined,
        card.actions.length ? `${card.actions.length} actions` : undefined,
      ].filter(Boolean);
      return parts.length ? parts.join(' · ') : (card.detail ?? `Run ${card.runId}`);
    }
    case 'navigate': {
      const count = card.links.length;
      const first = card.links[0]?.label;
      return count === 1 && first ? first : `${count} ${count === 1 ? 'link' : 'links'}`;
    }
    case 'media': {
      const count = card.items.length;
      const first = card.items[0]?.label;
      return count === 1 && first ? first : `${count} media ${count === 1 ? 'item' : 'items'}`;
    }
    case 'diff': {
      const { filesChanged, additions, deletions } = card.summary;
      return `${filesChanged} ${filesChanged === 1 ? 'file' : 'files'} · +${additions} −${deletions}`;
    }
    case 'visual': {
      return card.summary ?? card.detail ?? 'Visual artifact';
    }
    default: {
      const fallback = card as InteractiveCardEnvelope;
      return fallback.detail ?? '';
    }
  }
}

const parsedEntryArtifactsCache = new WeakMap<
  NativeTimelineEntry,
  {
    text: string;
    cards: Array<{
      index: number;
      card: ConversationArtifactCard;
    }>;
  }
>();

function parseEntryCards(entry: NativeTimelineEntry) {
  const cached = parsedEntryArtifactsCache.get(entry);
  if (cached && cached.text === entry.text) return cached.cards;
  const segments = parseInteractiveCards(entry.text);
  const cards: Array<{ index: number; card: ConversationArtifactCard }> = [];
  for (const segment of segments) {
    if (segment.type !== 'card') continue;
    cards.push({ index: segment.index, card: segment.card });
  }
  parsedEntryArtifactsCache.set(entry, { text: entry.text, cards });
  return cards;
}

/**
 * Pure derived extraction of all interactive cards emitted across the active conversation.
 */
export function extractConversationArtifacts(
  entries: readonly NativeTimelineEntry[],
  options?: {
    sessionScope?: string;
    cardReceipts?: ReadonlyMap<string, InteractiveCardReceipt>;
  },
): ConversationArtifactItem[] {
  const sessionScope = options?.sessionScope ?? '';
  const cardReceipts = options?.cardReceipts;
  const items: ConversationArtifactItem[] = [];

  for (const entry of entries) {
    if (entry.kind !== 'assistant' || !entry.text) continue;
    for (const parsed of parseEntryCards(entry)) {
      const cardKey = sessionScope
        ? `${sessionScope}:${entry.key}:${parsed.index}`
        : `${entry.key}:${parsed.index}`;
      const receipt = cardReceipts?.get(cardKey);
      items.push({
        id: `${entry.key}:${parsed.index}`,
        entryKey: entry.key,
        cardIndex: parsed.index,
        cardKey,
        kind: parsed.card.kind,
        kindLabel: artifactKindLabel(parsed.card.kind),
        title: parsed.card.title,
        summary: summarizeArtifactCard(parsed.card),
        timestamp: entry.event.at,
        receiptPhase: receipt?.phase,
        receiptLabel: receiptLabelFor(receipt),
        card: parsed.card,
      });
    }
  }
  return items;
}

export interface MergedConversationArtifacts {
  sessionItems: ConversationArtifactItem[];
  recentItems: PersistedChatArtifactSummary[];
  totalCount: number;
}

/**
 * Merge active-session cards (`This session`) with gateway-persisted `Recent visuals & HTML`
 * items, newest-first, omitting persisted entries already represented in the active session.
 */
export function mergeConversationArtifacts(
  sessionItems: readonly ConversationArtifactItem[],
  persistedItems: readonly PersistedChatArtifactSummary[],
  activeSessionId?: string,
): MergedConversationArtifacts {
  const sessionList = [...sessionItems];
  const recentList = persistedItems.filter((persisted) => {
    if (!activeSessionId || persisted.sessionId !== activeSessionId) return true;
    return !sessionList.some((sessionItem) => {
      if (sessionItem.kind !== persisted.kind) return false;
      if (
        persisted.entryKey !== undefined &&
        persisted.cardIndex !== undefined &&
        sessionItem.entryKey === persisted.entryKey &&
        sessionItem.cardIndex === persisted.cardIndex
      ) {
        return true;
      }
      if (persisted.cardId && sessionItem.card.id && persisted.cardId === sessionItem.card.id) {
        return true;
      }
      return false;
    });
  });
  return {
    sessionItems: sessionList,
    recentItems: recentList,
    totalCount: sessionList.length + recentList.length,
  };
}

function formatRecentMeta(item: PersistedChatArtifactSummary): string {
  if (item.sourceKind === 'run-report' && item.runId) {
    return item.reportPath ? `Run ${item.runId} · ${item.reportPath}` : `Run ${item.runId}`;
  }
  if (item.sourceKind === 'chat-visual' && item.sessionId) {
    return 'Previous session';
  }
  return item.summary ?? '';
}

export function renderConversationArtifactsDrawer(options: {
  open: boolean;
  items: readonly ConversationArtifactItem[];
  recentItems?: readonly PersistedChatArtifactSummary[];
  loadingRecent?: boolean;
  onClose: () => void;
  onSelect: (item: ConversationArtifactItem) => void;
  onJumpToMessage?: (item: ConversationArtifactItem) => void;
  onSelectRecent?: (item: PersistedChatArtifactSummary) => void;
}): TemplateResult | typeof nothing {
  const {
    open,
    items,
    recentItems = [],
    loadingRecent = false,
    onClose,
    onSelect,
    onJumpToMessage,
    onSelectRecent,
  } = options;
  const totalCount = items.length + recentItems.length;
  if (!open || (totalCount === 0 && !loadingRecent)) return nothing;
  return html`<aside
    class="artifacts-drawer"
    role="region"
    aria-label="Conversation artifacts"
    data-testid="native-artifacts-drawer"
  >
    <div class="artifacts-drawer-header">
      <strong class="artifacts-drawer-title">Artifacts (${totalCount})</strong>
      <button
        type="button"
        class="artifacts-drawer-close"
        data-testid="native-artifacts-close"
        @click=${onClose}
      >
        Close
      </button>
    </div>
    ${items.length > 0
      ? html`<div class="artifacts-drawer-section" data-testid="native-artifacts-section-session">
          <div class="artifacts-section-heading">This session (${items.length})</div>
          <div class="artifacts-drawer-list">
            ${items.map(
              (item) =>
                html`<div class="artifacts-item-card">
                  <button
                    type="button"
                    class="artifacts-drawer-item"
                    data-testid=${`native-artifact-item-${item.entryKey}-${item.cardIndex}`}
                    @click=${() => onSelect(item)}
                  >
                    <span class="artifacts-item-top">
                      <span class="artifacts-kind-badge" data-kind=${item.kind}
                        >${item.kindLabel}</span
                      >
                      <span class="artifacts-item-title">${item.title}</span>
                      ${item.receiptLabel
                        ? html`<span class="artifacts-receipt-badge">${item.receiptLabel}</span>`
                        : nothing}
                    </span>
                    ${item.summary
                      ? html`<span class="artifacts-item-summary">${item.summary}</span>`
                      : nothing}
                  </button>
                  ${item.kind === 'visual' && onJumpToMessage
                    ? html`<button
                        type="button"
                        class="artifacts-item-jump"
                        data-testid=${`native-artifact-jump-${item.entryKey}-${item.cardIndex}`}
                        @click=${() => onJumpToMessage(item)}
                      >
                        Jump to message
                      </button>`
                    : nothing}
                </div>`,
            )}
          </div>
        </div>`
      : nothing}
    ${recentItems.length > 0
      ? html`<div class="artifacts-drawer-section" data-testid="native-artifacts-section-recent">
          <div class="artifacts-section-heading">
            Recent visuals &amp; HTML (${recentItems.length})
          </div>
          <div class="artifacts-drawer-list">
            ${recentItems.map((item) => {
              const subtitle = item.summary || formatRecentMeta(item);
              return html`<button
                type="button"
                class="artifacts-drawer-item"
                data-testid=${`native-recent-artifact-item-${item.id}`}
                data-artifact-kind=${item.kind}
                @click=${() => onSelectRecent?.(item)}
              >
                <span class="artifacts-item-top">
                  <span class="artifacts-kind-badge" data-kind=${item.kind}
                    >${artifactKindLabel(item.kind)}</span
                  >
                  <span class="artifacts-item-title">${item.title}</span>
                  ${item.sourceKind === 'run-report'
                    ? html`<span class="artifacts-receipt-badge">Run report</span>`
                    : nothing}
                </span>
                ${subtitle
                  ? html`<span class="artifacts-item-summary">${subtitle}</span>`
                  : nothing}
              </button>`;
            })}
          </div>
        </div>`
      : loadingRecent
        ? html`<div class="artifacts-section-heading">Loading recent visuals &amp; HTML…</div>`
        : nothing}
  </aside>`;
}

export interface StandaloneHtmlPreviewModalOptions {
  open: boolean;
  title: string;
  summary?: string;
  htmlContent: string;
  loading?: boolean;
  error?: string;
  theme?: VisualCardTheme;
  onClose: () => void;
}

/**
 * Wrap a standalone `.html` sandbox `srcdoc` inside a parent `srcdoc` shell that enforces
 * `frame-src 'none'`. Because CSP3 permits `srcdoc` child frames under `frame-src 'none'` while
 * blocking any network navigation of that child frame (`window.location = 'https://...'`,
 * `location.assign`, `<a href="https://...">`), the browser blocks self-navigation at the network
 * layer without restricting iframes elsewhere in Command Center.
 */
function buildContainedStandaloneHtmlFrameSrcDoc(innerSrcDoc: string): string {
  const escapedInner = innerSrcDoc.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  return [
    '<!DOCTYPE html>',
    `<meta http-equiv="Content-Security-Policy" content="${STANDALONE_HTML_SANDBOX_CSP}">`,
    '<style>html,body,iframe{margin:0;padding:0;width:100%;height:100%;border:0;display:block;overflow:hidden;}</style>',
    `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="${escapedInner}"></iframe>`,
  ].join('\n');
}

/**
 * Fullscreen sandboxed modal for standalone `.html` artifacts (eval comparison `report.html`,
 * visual boards). Uses nested `<iframe sandbox="allow-scripts">` containment (never
 * `allow-same-origin`) with `frame-src 'none'` and offline-only CSP injected by
 * `buildStandaloneHtmlSandboxSrcDoc`.
 */
export function renderStandaloneHtmlPreviewModal(
  options: StandaloneHtmlPreviewModalOptions,
): TemplateResult | typeof nothing {
  if (!options.open) return nothing;
  const innerSrcDoc = options.htmlContent
    ? buildStandaloneHtmlSandboxSrcDoc({
        html: options.htmlContent,
        title: options.title,
        theme: options.theme ?? 'dark',
      })
    : '';
  const srcDoc = innerSrcDoc ? buildContainedStandaloneHtmlFrameSrcDoc(innerSrcDoc) : '';
  return html`<div
    class="html-artifact-modal-backdrop"
    data-testid="html-artifact-modal"
    role="dialog"
    aria-modal="true"
    aria-label=${options.title}
    @click=${(event: Event) => {
      if (event.target === event.currentTarget) options.onClose();
    }}
  >
    <div class="html-artifact-modal-dialog">
      <div class="html-artifact-modal-header">
        <div class="html-artifact-modal-title-group">
          <span class="artifacts-kind-badge" data-kind="html">HTML</span>
          <strong class="html-artifact-modal-title">${options.title}</strong>
          ${options.summary
            ? html`<span class="artifacts-item-summary">${options.summary}</span>`
            : nothing}
        </div>
        <button
          type="button"
          class="artifacts-drawer-close"
          data-testid="html-artifact-modal-close"
          @click=${options.onClose}
        >
          Close
        </button>
      </div>
      ${options.error
        ? html`<div class="html-artifact-modal-error" role="alert">${options.error}</div>`
        : options.loading
          ? html`<div class="html-artifact-modal-loading">Loading artifact…</div>`
          : html`<iframe
              class="html-artifact-modal-iframe"
              data-testid="html-artifact-modal-iframe"
              title=${options.title}
              sandbox="allow-scripts"
              referrerpolicy="no-referrer"
              .srcdoc=${srcDoc}
              @load=${(event: Event) => {
                const frame = event.currentTarget as HTMLIFrameElement | null;
                if (!frame) return;
                // Defense-in-depth navigation containment: the initial srcdoc load marks the
                // frame loaded; if an in-frame script or link somehow triggers a second load
                // event, immediately restore the sandboxed srcdoc to neutralize self-navigation.
                if (frame.dataset.fsLoadedSrc === srcDoc) {
                  frame.dataset.fsLoadedSrc = '';
                  frame.srcdoc = srcDoc;
                } else {
                  frame.dataset.fsLoadedSrc = srcDoc;
                }
              }}
            ></iframe>`}
    </div>
  </div>`;
}
