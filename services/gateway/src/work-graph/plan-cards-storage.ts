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
  type WorkGraphCardTransitionParams,
} from '@farmslot/protocol';

import { invalidWorkGraphParams } from './interactive-edges.js';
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
  const claimedRevision =
    typeof rec.claimedRevision === 'number' &&
    Number.isSafeInteger(rec.claimedRevision) &&
    rec.claimedRevision >= 1
      ? rec.claimedRevision
      : undefined;
  const keepOpenOnSubmit = rec.keepOpenOnSubmit === true ? true : undefined;
  return {
    commandId: rec.commandId.trim(),
    summary: rawSummary,
    ...(sessionId ? { sessionId } : {}),
    ...(executionNodeId ? { executionNodeId } : {}),
    ...(ownerPrincipalId ? { ownerPrincipalId } : {}),
    queuedAt,
    ...(claimedRevision !== undefined ? { claimedRevision } : {}),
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

  const incarnation =
    typeof record.incarnation === 'string' &&
    /^[a-zA-Z0-9._-]{1,80}$/.test(record.incarnation.trim())
      ? record.incarnation.trim()
      : undefined;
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
      ...(incarnation ? { incarnation } : {}),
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

export function requireCardGraphId(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) invalidWorkGraphParams('graphId is required');
  return value.trim();
}

export function requireWorkGraphCardId(value: unknown): string {
  if (!isSafeWorkGraphCardId(value)) {
    invalidWorkGraphParams('cardId is required and must match [a-zA-Z0-9][a-zA-Z0-9._-]{0,119}');
  }
  return value.trim();
}

export function parseOptionalSlotOrder(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < WORK_GRAPH_CARD_MIN_SLOT_ORDER ||
    value > WORK_GRAPH_CARD_MAX_SLOT_ORDER
  ) {
    invalidWorkGraphParams(
      `slotOrder must be an integer between ${WORK_GRAPH_CARD_MIN_SLOT_ORDER} and ${WORK_GRAPH_CARD_MAX_SLOT_ORDER}`,
    );
  }
  return value;
}

export function parseOptionalPinned(value: unknown): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') invalidWorkGraphParams('pinned must be a boolean');
  return value;
}

export function parseOptionalAuthorSessionId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (!isSafeWorkGraphAuthorSessionId(value)) {
    invalidWorkGraphParams('authorSessionId must be a valid session identifier');
  }
  return value.trim();
}

export function parseOptionalReceiptStatus(value: unknown): WorkGraphCardReceiptStatus | undefined {
  if (value === undefined) return undefined;
  if (!isWorkGraphCardReceiptStatus(value)) {
    invalidWorkGraphParams('receiptStatus must be one of: open, past, dismissed');
  }
  return value;
}

export function parseOptionalReceiptSummary(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') invalidWorkGraphParams('receiptSummary must be a string');
  const trimmed = value.trim();
  if (trimmed.length > WORK_GRAPH_CARD_RECEIPT_SUMMARY_MAX_CHARS) {
    invalidWorkGraphParams(
      `receiptSummary must be at most ${WORK_GRAPH_CARD_RECEIPT_SUMMARY_MAX_CHARS} characters`,
    );
  }
  return trimmed || undefined;
}

function parseOptionalRevision(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    invalidWorkGraphParams(`${field} must be a positive integer`);
  }
  return value;
}

function parsePendingCommand(raw: unknown): WorkGraphCardPendingCommand | null | undefined {
  if (raw === undefined || raw === null) return raw;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    invalidWorkGraphParams('pendingCommand must be an object or null');
  }
  const rec = raw as Record<string, unknown>;
  if (!isSafeWorkGraphPendingCommandId(rec.commandId)) {
    invalidWorkGraphParams('pendingCommand.commandId must be a valid command identifier');
  }
  const summary = parseOptionalReceiptSummary(rec.summary);
  if (!summary) invalidWorkGraphParams('pendingCommand.summary is required');
  const sessionId =
    rec.sessionId !== undefined ? parseOptionalAuthorSessionId(rec.sessionId) : undefined;
  const executionNodeId =
    rec.executionNodeId !== undefined
      ? parseOptionalAuthorSessionId(rec.executionNodeId)
      : undefined;
  if (rec.keepOpenOnSubmit !== undefined && typeof rec.keepOpenOnSubmit !== 'boolean') {
    invalidWorkGraphParams('pendingCommand.keepOpenOnSubmit must be a boolean');
  }
  return {
    commandId: rec.commandId.trim(),
    summary,
    ...(sessionId ? { sessionId } : {}),
    ...(executionNodeId ? { executionNodeId } : {}),
    ...(rec.keepOpenOnSubmit ? { keepOpenOnSubmit: true } : {}),
  };
}

export function parseCardTransitionParams(params: WorkGraphCardTransitionParams) {
  if (!params || typeof params !== 'object') {
    invalidWorkGraphParams('workGraph.card.transition requires params object');
  }
  const graphId = requireCardGraphId(params.graphId);
  const cardId = requireWorkGraphCardId(params.cardId);
  if (!isWorkGraphCardReceiptStatus(params.receiptStatus)) {
    invalidWorkGraphParams('receiptStatus is required and must be one of: open, past, dismissed');
  }
  const receiptStatus = params.receiptStatus;
  const receiptSummary = parseOptionalReceiptSummary(params.receiptSummary);
  const expectedRevision = parseOptionalRevision(params.expectedRevision, 'expectedRevision');
  const expectedIncarnation =
    params.expectedIncarnation !== undefined
      ? typeof params.expectedIncarnation === 'string' && params.expectedIncarnation.trim()
        ? params.expectedIncarnation.trim()
        : invalidWorkGraphParams('expectedIncarnation must be a non-empty string')
      : undefined;
  const expectedStatus = parseOptionalReceiptStatus(params.expectedStatus);
  const expectedPendingCommandId =
    params.expectedPendingCommandId !== undefined
      ? isSafeWorkGraphPendingCommandId(params.expectedPendingCommandId)
        ? params.expectedPendingCommandId.trim()
        : invalidWorkGraphParams('expectedPendingCommandId must be a valid command identifier')
      : undefined;
  const pendingCommand = parsePendingCommand(params.pendingCommand);
  if (pendingCommand && receiptStatus !== 'open') {
    invalidWorkGraphParams('pendingCommand can only be set while receiptStatus is open');
  }
  return {
    graphId,
    cardId,
    receiptStatus,
    receiptSummary,
    expectedRevision,
    expectedIncarnation,
    expectedStatus,
    expectedPendingCommandId,
    pendingCommand,
  };
}
