import type { NativeTimelineEntry } from '../client-cache/index.js';
import {
  INTERACTIVE_CARD_FENCE_TAG,
  type InteractiveCardEnvelope,
  type InteractiveCardReceipt,
  type NativeInteractiveCard,
  parseInteractiveCards,
} from '../interactive-cards.js';

export type ConversationArtifactCard = NativeInteractiveCard;

export type CardReceiptLookup =
  | ReadonlyMap<string, InteractiveCardReceipt>
  | Readonly<Record<string, InteractiveCardReceipt>>;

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

function cardFallbackDetail(card: InteractiveCardEnvelope): string {
  return card.detail ?? '';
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
    default:
      return cardFallbackDetail(card);
  }
}

const EMPTY_PARSED_CARDS: readonly {
  index: number;
  card: ConversationArtifactCard;
}[] = [];

const parsedEntryArtifactsCache = new WeakMap<
  NativeTimelineEntry,
  {
    text: string;
    cards: readonly {
      index: number;
      card: ConversationArtifactCard;
    }[];
  }
>();

function parseEntryCards(entry: NativeTimelineEntry) {
  if (!entry.text.includes(INTERACTIVE_CARD_FENCE_TAG)) return EMPTY_PARSED_CARDS;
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

/** Lightweight count of interactive card artifacts for header badges without building sheet items. */
export function countConversationArtifacts(entries: readonly NativeTimelineEntry[]): number {
  let count = 0;
  for (const entry of entries) {
    if (entry.kind !== 'assistant' || !entry.text) continue;
    count += parseEntryCards(entry).length;
  }
  return count;
}

function isReceiptMap(
  value: CardReceiptLookup,
): value is ReadonlyMap<string, InteractiveCardReceipt> {
  return value instanceof Map;
}

function lookupCardReceipt(
  cardReceipts: CardReceiptLookup | undefined,
  cardKey: string,
): InteractiveCardReceipt | undefined {
  if (!cardReceipts) return undefined;
  return isReceiptMap(cardReceipts) ? cardReceipts.get(cardKey) : cardReceipts[cardKey];
}

/**
 * Pure derived extraction of all interactive cards emitted across the active conversation.
 */
export function extractConversationArtifacts(
  entries: readonly NativeTimelineEntry[],
  options?: {
    sessionScope?: string;
    cardReceipts?: CardReceiptLookup;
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
      const receipt = lookupCardReceipt(cardReceipts, cardKey);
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
