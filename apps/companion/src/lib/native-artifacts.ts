import {
  type InteractiveCardEnvelope,
  type InteractiveCardKindSpec,
  type InteractiveCardReceipt,
  type NativeInteractiveCard,
  parseInteractiveCards,
} from '@farmslot/protocol';
import type { NativeTimelineEntry } from '@farmslot/protocol/client-cache';

/**
 * Forward-compatible spec for future `visual` interactive cards so the Companion artifacts
 * sheet automatically indexes them alongside all built-in card kinds.
 */
export interface InteractiveVisualArtifactCard extends InteractiveCardEnvelope {
  kind: 'visual';
  subtitle?: string;
  summary?: string;
  format?: string;
}

export type ConversationArtifactCard = NativeInteractiveCard | InteractiveVisualArtifactCard;

export const VISUAL_ARTIFACT_KIND_SPEC: InteractiveCardKindSpec<InteractiveVisualArtifactCard> = {
  kind: 'visual',
  parse(raw, envelope) {
    const subtitle = typeof raw.subtitle === 'string' ? raw.subtitle.trim() : undefined;
    const summary = typeof raw.summary === 'string' ? raw.summary.trim() : undefined;
    const format = typeof raw.format === 'string' ? raw.format.trim() : undefined;
    return {
      ...envelope,
      kind: 'visual',
      ...(subtitle ? { subtitle } : {}),
      ...(summary ? { summary } : {}),
      ...(format ? { format } : {}),
    };
  },
};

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
      return card.summary ?? card.subtitle ?? card.detail ?? 'Visual artifact';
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
      receiptIndex: number;
      isVisual: boolean;
      card: ConversationArtifactCard;
    }>;
  }
>();

function parseEntryCards(entry: NativeTimelineEntry) {
  const cached = parsedEntryArtifactsCache.get(entry);
  if (cached && cached.text === entry.text) return cached.cards;
  const segments = parseInteractiveCards(entry.text, [VISUAL_ARTIFACT_KIND_SPEC]);
  let builtinCardIndex = 0;
  const cards: Array<{
    index: number;
    receiptIndex: number;
    isVisual: boolean;
    card: ConversationArtifactCard;
  }> = [];
  for (const segment of segments) {
    if (segment.type !== 'card') continue;
    const isVisual = segment.card.kind === 'visual';
    const receiptIndex = isVisual ? segment.index : builtinCardIndex++;
    cards.push({ index: segment.index, receiptIndex, isVisual, card: segment.card });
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
    // Built-in card renderers parse without VISUAL_ARTIFACT_KIND_SPEC, so index receipts by
    // built-in card order to stay aligned when a visual fence appears before a built-in card.
    for (const parsed of parseEntryCards(entry)) {
      const cardKey = parsed.isVisual
        ? sessionScope
          ? `${sessionScope}:${entry.key}:visual:${parsed.index}`
          : `${entry.key}:visual:${parsed.index}`
        : sessionScope
          ? `${sessionScope}:${entry.key}:${parsed.receiptIndex}`
          : `${entry.key}:${parsed.receiptIndex}`;
      const receipt = parsed.isVisual ? undefined : cardReceipts?.[cardKey];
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
