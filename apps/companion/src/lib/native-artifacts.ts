import {
  type InteractiveCardEnvelope,
  type InteractiveCardReceipt,
  type NativeInteractiveCard,
  parseInteractiveCards,
  type PersistedChatArtifactSummary,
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
    cardReceipts?: Readonly<Record<string, InteractiveCardReceipt>>;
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
      const receipt = cardReceipts?.[cardKey];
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
 * items, newest-first, deduplicating persisted entries already shown in the active session.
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
