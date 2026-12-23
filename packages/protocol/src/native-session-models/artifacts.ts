import { nativeEntrySequenceAt, type NativeTimelineEntry } from '../client-cache/native-history.js';
import {
  formatChoiceCardReply,
  formatConfirmCardReply,
  formatDispatchCardReply,
  formatReviewGateCardReply,
  INTERACTIVE_CARD_FENCE_TAG,
  type InteractiveCardEnvelope,
  type InteractiveCardReceipt,
  type InteractiveCardSegment,
  isInteractiveDecisionCardKind,
  type NativeInteractiveCard,
  parseInteractiveCards,
  resolveSupersededInteractiveCards,
} from '../interactive-cards.js';
import { operatorPrefLabel, operatorPrefValueLabel } from '../operator-prefs.js';
import type { NativeCommandReceipt } from '../rpc/native-command-receipt.js';

import { isNativeReceiptActivelyQueued } from './queued-followups.js';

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
  /** The card's receipt: the gateway's or this device's, else one inferred from a reply turn. */
  receipt?: InteractiveCardReceipt;
  /** The receipt was inferred from a reply turn; no device recorded it. */
  receiptInferred?: true;
  receiptPhase?: InteractiveCardReceipt['phase'];
  receiptLabel?: string;
  /** What the operator chose (option labels or action label), from the receipt or a matching reply. */
  receiptSummary?: string;
  decisionState: ConversationDecisionState;
  card: ConversationArtifactCard;
}

/**
 * Where a card stands for the operator: `open` decisions still need an answer, `pending` ones are
 * queued or dispatching, `handled` ones were answered here or on another device, and `info` cards
 * (navigate, media, diff, visual) never ask for a decision.
 */
export type ConversationDecisionState =
  | 'open'
  | 'pending'
  | 'handled'
  | 'dismissed'
  | 'superseded'
  | 'info';

export interface ConversationArtifactCounts {
  total: number;
  openDecisionCount: number;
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
  'client-setting': 'Setting',
};

export function artifactKindLabel(kind: string): string {
  return ARTIFACT_KIND_LABELS[kind] ?? kind;
}

function receiptLabelFor(
  receipt: InteractiveCardReceipt | undefined,
  superseded: boolean,
): string | undefined {
  if (!receipt) return superseded ? 'Superseded' : undefined;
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

function labelOrCount(items: readonly { label: string }[], noun: string): string {
  if (items.length !== 1) return `${items.length} ${noun}s`;
  return items[0]?.label || `1 ${noun}`;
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
      return labelOrCount(card.links, 'link');
    }
    case 'media': {
      return labelOrCount(card.items, 'media item');
    }
    case 'diff': {
      const { filesChanged, additions, deletions } = card.summary;
      return `${filesChanged} ${filesChanged === 1 ? 'file' : 'files'} · +${additions} −${deletions}`;
    }
    case 'visual': {
      return card.summary ?? card.detail ?? 'Visual artifact';
    }
    case 'client-setting': {
      return `${operatorPrefLabel(card.setting)}: ${operatorPrefValueLabel(card.value)}`;
    }
    default:
      return cardFallbackDetail(card);
  }
}

const EMPTY_PARSED_CARDS: readonly {
  index: number;
  key: string;
  card: ConversationArtifactCard;
}[] = [];

const parsedEntryArtifactsCache = new WeakMap<
  NativeTimelineEntry,
  {
    text: string;
    cards: readonly {
      index: number;
      key: string;
      card: ConversationArtifactCard;
    }[];
  }
>();

/**
 * Each card's key by its index: `<sequence of the event its fence opens in>:<its place among the
 * cards opening there>`. Unlike the entry's own key it does not depend on how much of a streamed
 * message is loaded, so every device and history page names a card the same way.
 */
export function interactiveCardKeys(
  entry: NativeTimelineEntry,
  segments: readonly InteractiveCardSegment<InteractiveCardEnvelope>[],
): string[] {
  const opened = new Map<number, number>();
  return segments.flatMap((segment) => {
    if (segment.type !== 'card') return [];
    const sequence = nativeEntrySequenceAt(entry, segment.offset);
    const place = opened.get(sequence) ?? 0;
    opened.set(sequence, place + 1);
    return [`${sequence}:${place}`];
  });
}

function parseEntryCards(entry: NativeTimelineEntry) {
  if (!entry.text.includes(INTERACTIVE_CARD_FENCE_TAG)) return EMPTY_PARSED_CARDS;
  const cached = parsedEntryArtifactsCache.get(entry);
  if (cached && cached.text === entry.text) return cached.cards;
  const segments = parseInteractiveCards(entry.text);
  const keys = interactiveCardKeys(entry, segments);
  const cards: Array<{ index: number; key: string; card: ConversationArtifactCard }> = [];
  for (const segment of segments) {
    if (segment.type !== 'card') continue;
    cards.push({ index: segment.index, key: keys[segment.index]!, card: segment.card });
  }
  parsedEntryArtifactsCache.set(entry, { text: entry.text, cards });
  return cards;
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

function replyLineValue(lines: readonly string[], prefix: string): string | undefined {
  return (
    lines
      .find((line) => line.startsWith(prefix))
      ?.slice(prefix.length)
      .trim() || undefined
  );
}

/** The first line the shared formatters write when this card is answered, if it takes a reply. */
function cardReplyHeader(card: ConversationArtifactCard): string | undefined {
  let reply: string;
  if (card.kind === 'choice') reply = formatChoiceCardReply(card, {});
  else if (card.kind === 'confirm') reply = formatConfirmCardReply(card, { decision: 'confirm' });
  else if (card.kind === 'review-gate') reply = formatReviewGateCardReply(card, { actionId: '' });
  else if (card.kind === 'dispatch') reply = formatDispatchCardReply(card, { note: 'x' });
  else return undefined;
  return reply.split('\n')[0];
}

/**
 * The answer a user message gives a card, when the message is that card's formatted reply (as sent
 * by Command Center, Companion or the CLI on any device). Matches on the reply header the shared
 * formatters write, so a context prefix before the reply does not hide it.
 */
export function matchCardReplySummary(
  card: ConversationArtifactCard,
  text: string,
  header = cardReplyHeader(card),
): string | undefined {
  if (!header || !text.includes(header)) return undefined;
  const lines = text.split('\n');
  if (card.kind === 'dispatch' && lines.includes(`${header}: Confirmed defaults`))
    return 'Confirmed defaults';
  const start = lines.indexOf(header);
  if (start < 0) return undefined;
  const body = lines.slice(start + 1);
  if (card.kind === 'dispatch')
    return body
      .filter((line) => line.startsWith('- '))
      .map((line) => line.slice(2))
      .join(' · ');
  if (card.kind !== 'choice') return replyLineValue(body, '- Decision: ') ?? '';
  const chosen = card.questions.flatMap(
    (question) => replyLineValue(body, `- ${question.prompt}: `) ?? [],
  );
  return chosen.join('; ');
}

function decisionStateFor(
  card: ConversationArtifactCard,
  receipt: InteractiveCardReceipt | undefined,
  superseded: boolean,
): ConversationDecisionState {
  if (!isInteractiveDecisionCardKind(card.kind)) return 'info';
  switch (receipt?.phase) {
    case undefined:
      return superseded ? 'superseded' : 'open';
    case 'dismissed':
      return 'dismissed';
    case 'submitted':
    case 'dispatched':
      return 'handled';
    default:
      return 'pending';
  }
}

/**
 * Pure derived extraction of all interactive cards emitted across the active conversation.
 * Clients pass their own receipts with the gateway's laid over them. A decision card with neither
 * (answered before receipts were synced, or from the CLI) still counts as handled once a later user
 * message carries its formatted reply.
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
  const superseded = resolveSupersededInteractiveCards(entries, (entry) =>
    parseEntryCards(entry).map((parsed) => parsed.card),
  );
  // Cards a later reply may answer, including ones answered here, so a reply is never credited
  // to a different card. A reply two candidates could take is left unassigned.
  const replyCandidates: Array<{ item: ConversationArtifactItem; header: string }> = [];

  for (const entry of entries) {
    if (entry.kind === 'user' && replyCandidates.length && entry.text) {
      const text = entry.text;
      const matches = replyCandidates.flatMap((candidate, index) => {
        const summary = matchCardReplySummary(candidate.item.card, text, candidate.header);
        return summary === undefined ? [] : [{ index, summary }];
      });
      const match = matches[0];
      if (matches.length !== 1 || !match) continue;
      const { summary } = match;
      const { item } = replyCandidates.splice(match.index, 1)[0]!;
      if (item.decisionState === 'open') {
        item.receiptInferred = true;
        item.receipt = { phase: 'submitted', summary };
        item.receiptPhase = 'submitted';
        item.receiptLabel = 'Sent';
        item.receiptSummary = summary || undefined;
        item.decisionState = 'handled';
      }
      continue;
    }
    if (entry.kind !== 'assistant' || !entry.text) continue;
    for (const parsed of parseEntryCards(entry)) {
      const scoped = (key: string) => (sessionScope ? `${sessionScope}:${key}` : key);
      const cardKey = scoped(parsed.key);
      // Devices stored receipts under the entry's key before cards had one of their own.
      const receipt =
        lookupCardReceipt(cardReceipts, cardKey) ??
        lookupCardReceipt(cardReceipts, scoped(`${entry.key}:${parsed.index}`));
      const isSuperseded = superseded.get(entry.key)?.has(parsed.index) ?? false;
      const item: ConversationArtifactItem = {
        id: `${entry.key}:${parsed.index}`,
        entryKey: entry.key,
        cardIndex: parsed.index,
        cardKey,
        kind: parsed.card.kind,
        kindLabel: artifactKindLabel(parsed.card.kind),
        title: parsed.card.title,
        summary: summarizeArtifactCard(parsed.card),
        timestamp: entry.event.at,
        receipt,
        receiptPhase: receipt?.phase,
        receiptLabel: receiptLabelFor(receipt, isSuperseded),
        receiptSummary: receipt && 'summary' in receipt ? receipt.summary || undefined : undefined,
        decisionState: decisionStateFor(parsed.card, receipt, isSuperseded),
        card: parsed.card,
      };
      items.push(item);
      // In event order: a card with the same explicit id replaces earlier ones from here on, so
      // replies sent before it still belong to them and never move to another card.
      const id = parsed.card.id;
      for (let i = replyCandidates.length - 1; id && i >= 0; i -= 1)
        if (replyCandidates[i]!.item.card.id === id) replyCandidates.splice(i, 1);
      const header = cardReplyHeader(parsed.card);
      if (header && receipt?.phase !== 'dismissed') replyCandidates.push({ item, header });
    }
  }
  return items;
}

/** Total cards and decisions still waiting on the operator, for header badges. */
export function countConversationArtifactDecisions(
  items: readonly ConversationArtifactItem[],
): ConversationArtifactCounts {
  let openDecisionCount = 0;
  for (const item of items) if (item.decisionState === 'open') openDecisionCount += 1;
  return { total: items.length, openDecisionCount };
}

/** Open decisions newest first, and every other card (newest first) for the Past list. */
export function splitConversationArtifacts(items: readonly ConversationArtifactItem[]): {
  open: ConversationArtifactItem[];
  past: ConversationArtifactItem[];
} {
  const open: ConversationArtifactItem[] = [];
  const past: ConversationArtifactItem[] = [];
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]!;
    (item.decisionState === 'open' ? open : past).push(item);
  }
  return { open, past };
}

/** Receipts inferred from replies sent on another device, keyed by card key, so transcripts lock them. */
export function inferredCardReceipts(
  items: readonly ConversationArtifactItem[],
): Record<string, InteractiveCardReceipt> {
  const inferred: Record<string, InteractiveCardReceipt> = {};
  for (const item of items)
    if (item.receiptInferred && item.receipt) inferred[item.cardKey] = item.receipt;
  return inferred;
}

type QueuedReplyCommand = Pick<
  NativeCommandReceipt,
  'commandId' | 'queued' | 'submitted' | 'state' | 'text'
>;

/**
 * Queued receipts for cards whose reply still waits in the host queue, so a card answered while
 * the session was busy reads as queued on every client, across other queued arrivals and a reissue
 * of the same card id. A queued receipt recorded on a replaced card moves to its latest same-id
 * reissue while the reply is still queued. Any other queued reply whose text matches exactly one
 * open card marks that card; a reply already bound to a card by its receipt never marks another.
 */
export function queuedCardReplyReceipts(
  items: readonly ConversationArtifactItem[],
  commands: readonly QueuedReplyCommand[],
): Record<string, InteractiveCardReceipt> {
  const result: Record<string, InteractiveCardReceipt> = {};
  const queued = commands.filter(isNativeReceiptActivelyQueued);
  if (!queued.length) return result;
  const queuedIds = new Set(queued.map((command) => command.commandId));
  const bound = new Set<string>();
  const latestById = new Map<string, ConversationArtifactItem>();
  for (const item of items) {
    if (item.card.id) latestById.set(item.card.id, item);
    if (item.receipt?.phase === 'queued') bound.add(item.receipt.commandId);
  }
  for (const item of items) {
    const latest = item.card.id ? latestById.get(item.card.id) : undefined;
    const receipt = item.receipt;
    if (!latest || latest === item || latest.decisionState !== 'open') continue;
    if (receipt?.phase === 'queued' && queuedIds.has(receipt.commandId))
      result[latest.cardKey] = receipt;
  }
  // A reissue that inherited a receipt stays a candidate, so another reply it could take stays ambiguous.
  const open = items.filter((item) => item.decisionState === 'open');
  for (const command of queued) {
    const text = command.text;
    if (!text || bound.has(command.commandId)) continue;
    const matches = open.flatMap((item) => {
      const summary = matchCardReplySummary(item.card, text);
      return summary === undefined ? [] : [{ item, summary }];
    });
    const match = matches.length === 1 ? matches[0] : undefined;
    if (match)
      result[match.item.cardKey] ??= {
        phase: 'queued',
        commandId: command.commandId,
        summary: match.summary,
      };
  }
  return result;
}

/**
 * The cards with replies still waiting in the host queue applied, so every surface (timeline,
 * header counts, Cards drawer) reads one state: those cards are pending with a queued receipt.
 * Returns `items` itself when no queued reply applies.
 */
export function applyQueuedCardReplies(
  items: readonly ConversationArtifactItem[],
  commands: readonly QueuedReplyCommand[],
): readonly ConversationArtifactItem[] {
  const queued = queuedCardReplyReceipts(items, commands);
  if (!Object.keys(queued).length) return items;
  return items.map((item) => {
    const receipt = queued[item.cardKey];
    if (!receipt) return item;
    return {
      ...item,
      receipt,
      receiptPhase: receipt.phase,
      receiptLabel: receiptLabelFor(receipt, false),
      receiptSummary: 'summary' in receipt ? receipt.summary || undefined : undefined,
      decisionState: 'pending',
    };
  });
}
