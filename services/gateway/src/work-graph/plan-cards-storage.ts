import {
  isSafeWorkGraphAuthorSessionId,
  isSafeWorkGraphCardId,
  isSafeWorkGraphPendingCommandId,
  isWorkGraphCardReceiptStatus,
  sortWorkGraphCards,
  validateWorkGraphCardPayload,
  WORK_GRAPH_CARD_MAX_SLOT_ORDER,
  WORK_GRAPH_CARD_MIN_SLOT_ORDER,
  WORK_GRAPH_CARD_RECEIPT_SUMMARY_MAX_CHARS,
  WORK_GRAPH_MAX_CARDS_PER_GRAPH,
  WORK_GRAPH_MAX_TOTAL_CARD_BYTES,
  type WorkGraphCard,
  type WorkGraphCardPendingCommand,
  type WorkGraphCardReceiptStatus,
} from '@farmslot/protocol';

import { schedulePostLoadPendingCardReconcile } from './plan-cards-reconcile.js';

export function cloneWorkGraphCardList(cards: readonly WorkGraphCard[]): WorkGraphCard[] {
  return sortWorkGraphCards(cards).map((entry) => structuredClone(entry));
}

/**
 * Projection helper: always reports compact `cardCount` when cards exist; includes full `cards`
 * bodies only on detail projections (`includeBodies !== false`) so `workGraph.list` stays compact.
 */
export function projectWorkGraphCards(
  cards: readonly WorkGraphCard[] | undefined,
  includeBodies = true,
): { cardCount?: number; cards?: WorkGraphCard[] } {
  if (!cards?.length) return {};
  return includeBodies
    ? { cardCount: cards.length, cards: cloneWorkGraphCardList(cards) }
    : { cardCount: cards.length };
}

function normalizeStoredPendingCommand(
  raw: unknown,
  fallbackQueuedAt: string,
): WorkGraphCardPendingCommand | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if (!isSafeWorkGraphPendingCommandId(rec.commandId)) return undefined;
  const rawSummary = typeof rec.summary === 'string' ? rec.summary.trim() : '';
  if (!rawSummary || rawSummary.length > WORK_GRAPH_CARD_RECEIPT_SUMMARY_MAX_CHARS) {
    return undefined;
  }
  const sessionId = isSafeWorkGraphAuthorSessionId(rec.sessionId)
    ? rec.sessionId.trim()
    : undefined;
  const executionNodeId = isSafeWorkGraphAuthorSessionId(rec.executionNodeId)
    ? rec.executionNodeId.trim()
    : undefined;
  const ownerPrincipalId = isSafeWorkGraphAuthorSessionId(rec.ownerPrincipalId)
    ? rec.ownerPrincipalId.trim()
    : undefined;
  const queuedAt =
    typeof rec.queuedAt === 'string' && Number.isFinite(Date.parse(rec.queuedAt))
      ? rec.queuedAt.trim()
      : fallbackQueuedAt;
  const keepOpenOnSubmit = rec.keepOpenOnSubmit === true ? true : undefined;
  return {
    commandId: rec.commandId.trim(),
    summary: rawSummary,
    ...(sessionId ? { sessionId } : {}),
    ...(executionNodeId ? { executionNodeId } : {}),
    ...(ownerPrincipalId ? { ownerPrincipalId } : {}),
    queuedAt,
    ...(keepOpenOnSubmit ? { keepOpenOnSubmit } : {}),
  };
}

function normalizeStoredReceipt(
  record: Record<string, unknown>,
  fallbackQueuedAt: string,
): {
  receiptStatus: WorkGraphCardReceiptStatus;
  receiptSummary?: string;
  pendingCommand?: WorkGraphCardPendingCommand;
} {
  const receiptStatus: WorkGraphCardReceiptStatus = isWorkGraphCardReceiptStatus(
    record.receiptStatus,
  )
    ? record.receiptStatus
    : 'open';
  const rawSummary = typeof record.receiptSummary === 'string' ? record.receiptSummary.trim() : '';
  const receiptSummary =
    receiptStatus === 'past' &&
    rawSummary.length > 0 &&
    rawSummary.length <= WORK_GRAPH_CARD_RECEIPT_SUMMARY_MAX_CHARS
      ? rawSummary
      : undefined;
  const pendingCommand =
    receiptStatus === 'open'
      ? normalizeStoredPendingCommand(record.pendingCommand, fallbackQueuedAt)
      : undefined;
  return {
    receiptStatus,
    ...(receiptSummary ? { receiptSummary } : {}),
    ...(pendingCommand ? { pendingCommand } : {}),
  };
}

function normalizeStoredCardRow(
  item: unknown,
  graphId: string,
  fallbackSlotOrder: number,
): { card: WorkGraphCard; bytes: number } | null {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const record = item as Record<string, unknown>;
  if (!isSafeWorkGraphCardId(record.id)) return null;
  const id = record.id.trim();
  const validated = validateWorkGraphCardPayload(record.card, id);
  if (!validated.ok) return null;

  const revision =
    typeof record.revision === 'number' &&
    Number.isSafeInteger(record.revision) &&
    record.revision >= 1
      ? record.revision
      : 1;
  const slotOrder =
    typeof record.slotOrder === 'number' &&
    Number.isSafeInteger(record.slotOrder) &&
    record.slotOrder >= WORK_GRAPH_CARD_MIN_SLOT_ORDER &&
    record.slotOrder <= WORK_GRAPH_CARD_MAX_SLOT_ORDER
      ? record.slotOrder
      : fallbackSlotOrder;
  const updatedAt =
    typeof record.updatedAt === 'string' && record.updatedAt.trim()
      ? record.updatedAt.trim()
      : new Date().toISOString();
  const receipt = normalizeStoredReceipt(record, updatedAt);
  const authorSessionId = isSafeWorkGraphAuthorSessionId(record.authorSessionId)
    ? record.authorSessionId.trim()
    : undefined;

  return {
    bytes: validated.bytes,
    card: {
      id,
      graphId,
      revision,
      card: validated.card,
      slotOrder,
      pinned: typeof record.pinned === 'boolean' ? record.pinned : true,
      updatedAt,
      ...(authorSessionId ? { authorSessionId } : {}),
      ...receipt,
    },
  };
}

/** Fail-closed loader helper validating persisted cards from disk and enforcing bounds. */
export function storedWorkGraphCards(raw: unknown, graphId: string): { cards?: WorkGraphCard[] } {
  if (!Array.isArray(raw) || raw.length === 0) return {};
  const valid: WorkGraphCard[] = [];
  const seenIds = new Set<string>();
  let usedBytes = 0;

  for (const item of raw) {
    if (valid.length >= WORK_GRAPH_MAX_CARDS_PER_GRAPH) break;
    const normalized = normalizeStoredCardRow(item, graphId, valid.length);
    if (!normalized || seenIds.has(normalized.card.id)) continue;
    if (usedBytes + normalized.bytes > WORK_GRAPH_MAX_TOTAL_CARD_BYTES) continue;
    seenIds.add(normalized.card.id);
    usedBytes += normalized.bytes;
    valid.push(normalized.card);
  }

  if (valid.some((card) => card.receiptStatus === 'open' && Boolean(card.pendingCommand))) {
    schedulePostLoadPendingCardReconcile();
  }
  return valid.length ? { cards: sortWorkGraphCards(valid) } : {};
}
