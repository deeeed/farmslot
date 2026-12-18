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
  workGraphCardJsonByteLength,
  type WorkGraphCardListParams,
  type WorkGraphCardListResult,
  type WorkGraphCardPendingCommand,
  type WorkGraphCardReceiptStatus,
  type WorkGraphCardRemoveParams,
  type WorkGraphCardRemoveResult,
  type WorkGraphCardTransitionParams,
  type WorkGraphCardTransitionResult,
  type WorkGraphCardUpsertParams,
  type WorkGraphCardUpsertResult,
} from '@farmslot/protocol';

import { currentSessionOriginator } from '../security/work-originator.js';

import {
  assertMutableWorkGraph,
  invalidWorkGraphParams,
  type WorkGraphRecord,
} from './interactive-edges.js';
import { syncPendingPlanCardReconciler } from './plan-cards-reconcile.js';
import {
  cloneWorkGraphCardList,
  projectWorkGraphCards,
  storedWorkGraphCards,
} from './plan-cards-storage.js';
import { workGraphRuntime } from './runtime-registry.js';

export { projectWorkGraphCards, storedWorkGraphCards };

function requireGraphId(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    invalidWorkGraphParams('graphId is required');
  }
  return value.trim();
}

function requireCardId(value: unknown): string {
  if (!isSafeWorkGraphCardId(value)) {
    invalidWorkGraphParams('cardId is required and must match [a-zA-Z0-9][a-zA-Z0-9._-]{0,119}');
  }
  return value.trim();
}

function parseOptionalSlotOrder(value: unknown): number | undefined {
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

function parseOptionalPinned(value: unknown): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') {
    invalidWorkGraphParams('pinned must be a boolean');
  }
  return value;
}

function parseOptionalAuthorSessionId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (!isSafeWorkGraphAuthorSessionId(value)) {
    invalidWorkGraphParams('authorSessionId must be a valid session identifier');
  }
  return value.trim();
}

function parseOptionalReceiptStatus(value: unknown): WorkGraphCardReceiptStatus | undefined {
  if (value === undefined) return undefined;
  if (!isWorkGraphCardReceiptStatus(value)) {
    invalidWorkGraphParams('receiptStatus must be one of: open, past, dismissed');
  }
  return value;
}

function parseOptionalReceiptSummary(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    invalidWorkGraphParams('receiptSummary must be a string');
  }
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
  if (!summary) {
    invalidWorkGraphParams('pendingCommand.summary is required');
  }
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

function totalCardsBytes(cards: readonly WorkGraphCard[]): number {
  let total = 0;
  for (const entry of cards) {
    total += workGraphCardJsonByteLength(entry.card);
  }
  return total;
}

/** Clears stale custom cards when a work graph is archived so subscribed Plan views stay clean. */
export function clearWorkGraphCardsOnArchive(snapshot: WorkGraphRecord): boolean {
  if (!snapshot.cards?.length) return false;
  delete snapshot.cards;
  syncPendingPlanCardReconciler();
  return true;
}

/**
 * Stage card changes onto a candidate snapshot, persist to disk FIRST, and commit to live memory
 * plus emit change notifications only after persistence succeeds. Never restamps graph dispatch
 * authorship (`snapshot.originator`), so card edits cannot alter dispatch principal ownership.
 */
async function stageAndCommitCards(
  snapshot: WorkGraphRecord,
  nextCards: WorkGraphCard[] | undefined,
  now: string,
) {
  const runtime = workGraphRuntime();
  const sorted = nextCards?.length ? sortWorkGraphCards(nextCards) : undefined;
  const candidate: WorkGraphRecord = {
    ...snapshot,
    graph: { ...snapshot.graph, updatedAt: now },
    ...(sorted ? { cards: sorted } : {}),
  };
  if (!sorted) delete candidate.cards;
  await runtime.persistNow(candidate);
  if (sorted) snapshot.cards = sorted;
  else delete snapshot.cards;
  snapshot.graph.updatedAt = now;
  runtime.emit(snapshot);
  syncPendingPlanCardReconciler();
  return runtime.project(snapshot);
}

/**
 * `workGraph.card.upsert`: inserts a new Co-Pilot Lead custom card or updates an existing one in
 * place by stable `cardId`, enforcing ADR-073 schema/byte bounds, per-graph count/byte caps, and
 * fail-closed visual HTML validation.
 */
export async function upsertWorkGraphCard(
  params: WorkGraphCardUpsertParams,
): Promise<WorkGraphCardUpsertResult> {
  if (!params || typeof params !== 'object') {
    invalidWorkGraphParams('workGraph.card.upsert requires params object');
  }
  const graphId = requireGraphId(params.graphId);
  const cardId = requireCardId(params.cardId);
  const slotOrder = parseOptionalSlotOrder(params.slotOrder);
  const pinned = parseOptionalPinned(params.pinned);
  const authorSessionId = parseOptionalAuthorSessionId(params.authorSessionId);
  const receiptStatus = parseOptionalReceiptStatus(params.receiptStatus);
  const receiptSummary = parseOptionalReceiptSummary(params.receiptSummary);

  const validated = validateWorkGraphCardPayload(params.card, cardId);
  if (!validated.ok) {
    invalidWorkGraphParams(validated.error);
  }

  const runtime = workGraphRuntime();
  return runtime.withMutation(async () => {
    const snapshot = runtime.requireGraph(graphId);
    assertMutableWorkGraph(snapshot, 'workGraph.card.upsert');

    const current = snapshot.cards ?? [];
    const existingIndex = current.findIndex((entry) => entry.id === cardId);
    const existing = existingIndex >= 0 ? current[existingIndex] : undefined;

    if (!existing && current.length >= WORK_GRAPH_MAX_CARDS_PER_GRAPH) {
      invalidWorkGraphParams(
        `Work graph ${graphId} reached the maximum of ${WORK_GRAPH_MAX_CARDS_PER_GRAPH} custom cards; remove or update an existing card by cardId`,
      );
    }

    const now = new Date().toISOString();
    const resolvedStatus: WorkGraphCardReceiptStatus =
      receiptStatus ?? existing?.receiptStatus ?? 'open';
    const resolvedSummary =
      resolvedStatus === 'past' ? (receiptSummary ?? existing?.receiptSummary) : undefined;
    const resolvedAuthor = authorSessionId ?? existing?.authorSessionId;

    const nextCard: WorkGraphCard = {
      id: cardId,
      graphId,
      revision: existing ? existing.revision + 1 : 1,
      card: validated.card,
      slotOrder: slotOrder ?? existing?.slotOrder ?? current.length,
      pinned: pinned ?? existing?.pinned ?? true,
      updatedAt: now,
      ...(resolvedAuthor ? { authorSessionId: resolvedAuthor } : {}),
      receiptStatus: resolvedStatus,
      ...(resolvedSummary ? { receiptSummary: resolvedSummary } : {}),
    };

    const nextCards =
      existingIndex >= 0
        ? current.map((entry, idx) => (idx === existingIndex ? nextCard : entry))
        : [...current, nextCard];

    const combinedBytes = totalCardsBytes(nextCards);
    if (combinedBytes > WORK_GRAPH_MAX_TOTAL_CARD_BYTES) {
      invalidWorkGraphParams(
        `Work graph ${graphId} custom cards exceed total byte cap (${combinedBytes} > ${WORK_GRAPH_MAX_TOTAL_CARD_BYTES} bytes)`,
      );
    }

    const graph = await stageAndCommitCards(snapshot, nextCards, now);
    return { graph, card: structuredClone(nextCard), created: !existing };
  });
}

/** `workGraph.card.remove`: removes a Lead custom card by stable `cardId` and publishes change. */
export async function removeWorkGraphCard(
  params: WorkGraphCardRemoveParams,
): Promise<WorkGraphCardRemoveResult> {
  if (!params || typeof params !== 'object') {
    invalidWorkGraphParams('workGraph.card.remove requires params object');
  }
  const graphId = requireGraphId(params.graphId);
  const cardId = requireCardId(params.cardId);

  const runtime = workGraphRuntime();
  return runtime.withMutation(async () => {
    const snapshot = runtime.requireGraph(graphId);
    assertMutableWorkGraph(snapshot, 'workGraph.card.remove');

    const current = snapshot.cards ?? [];
    const index = current.findIndex((entry) => entry.id === cardId);
    if (index < 0) {
      throw new Error(`Work graph card not found: ${cardId}`);
    }
    const nextCards = current.filter((entry) => entry.id !== cardId);
    const now = new Date().toISOString();
    const graph = await stageAndCommitCards(
      snapshot,
      nextCards.length ? nextCards : undefined,
      now,
    );
    return { graph, removedCardId: cardId };
  });
}

/** `workGraph.card.list`: returns sorted persisted Lead custom cards for a work graph. */
export function listWorkGraphCards(params: WorkGraphCardListParams): WorkGraphCardListResult {
  if (!params || typeof params !== 'object') {
    invalidWorkGraphParams('workGraph.card.list requires params object');
  }
  const graphId = requireGraphId(params.graphId);
  if (params.includeDismissed !== undefined && typeof params.includeDismissed !== 'boolean') {
    invalidWorkGraphParams('includeDismissed must be a boolean');
  }
  if (params.includePast !== undefined && typeof params.includePast !== 'boolean') {
    invalidWorkGraphParams('includePast must be a boolean');
  }

  const includeDismissed = params.includeDismissed !== false;
  const includePast = params.includePast !== false;
  const snapshot = workGraphRuntime().requireGraph(graphId);
  const filtered = (snapshot.cards ?? []).filter((entry) => {
    if (!includeDismissed && entry.receiptStatus === 'dismissed') return false;
    if (!includePast && entry.receiptStatus === 'past') return false;
    return true;
  });
  return { graphId, cards: cloneWorkGraphCardList(filtered) };
}

/**
 * `workGraph.card.transition`: transitions a card's receipt state (`open` | `past` | `dismissed`)
 * or claims/clears a queued reply (`pendingCommand`), enforcing optional `expectedRevision` and
 * `expectedStatus` optimistic concurrency guards before notifying subscribed clients.
 */
export async function transitionWorkGraphCard(
  params: WorkGraphCardTransitionParams,
): Promise<WorkGraphCardTransitionResult> {
  if (!params || typeof params !== 'object') {
    invalidWorkGraphParams('workGraph.card.transition requires params object');
  }
  const graphId = requireGraphId(params.graphId);
  const cardId = requireCardId(params.cardId);
  if (!isWorkGraphCardReceiptStatus(params.receiptStatus)) {
    invalidWorkGraphParams('receiptStatus is required and must be one of: open, past, dismissed');
  }
  const receiptStatus = params.receiptStatus;
  const receiptSummary = parseOptionalReceiptSummary(params.receiptSummary);
  const expectedRevision = parseOptionalRevision(params.expectedRevision, 'expectedRevision');
  const expectedStatus = parseOptionalReceiptStatus(params.expectedStatus);
  const pendingCommand = parsePendingCommand(params.pendingCommand);
  if (pendingCommand && receiptStatus !== 'open') {
    invalidWorkGraphParams('pendingCommand can only be set while receiptStatus is open');
  }

  const runtime = workGraphRuntime();
  return runtime.withMutation(async () => {
    const snapshot = runtime.requireGraph(graphId);
    assertMutableWorkGraph(snapshot, 'workGraph.card.transition');

    const current = snapshot.cards ?? [];
    const index = current.findIndex((entry) => entry.id === cardId);
    if (index < 0) {
      throw new Error(`Work graph card not found: ${cardId}`);
    }
    const existing = current[index]!;
    if (expectedRevision !== undefined && existing.revision !== expectedRevision) {
      invalidWorkGraphParams(
        `Card ${cardId} changed (revision ${existing.revision} != ${expectedRevision}); review the latest card before responding`,
      );
    }
    if (expectedStatus !== undefined && existing.receiptStatus !== expectedStatus) {
      invalidWorkGraphParams(
        `Card ${cardId} is ${existing.receiptStatus} (expected ${expectedStatus})`,
      );
    }
    if (
      pendingCommand &&
      existing.pendingCommand &&
      existing.pendingCommand.commandId !== pendingCommand.commandId
    ) {
      invalidWorkGraphParams(
        `Card ${cardId} already has a pending reply (${existing.pendingCommand.commandId})`,
      );
    }

    const now = new Date().toISOString();
    const resolvedSummary =
      receiptStatus === 'past' ? (receiptSummary ?? existing.receiptSummary) : undefined;
    let resolvedPending: WorkGraphCardPendingCommand | undefined;
    if (receiptStatus === 'open') {
      if (pendingCommand === null) {
        resolvedPending = undefined;
      } else if (pendingCommand) {
        const sameClaim = existing.pendingCommand?.commandId === pendingCommand.commandId;
        const originator = currentSessionOriginator();
        const ownerPrincipalId = sameClaim
          ? existing.pendingCommand?.ownerPrincipalId
          : originator.kind === 'principal'
            ? originator.principalId
            : undefined;
        resolvedPending = {
          ...pendingCommand,
          ...(ownerPrincipalId ? { ownerPrincipalId } : {}),
          queuedAt: sameClaim ? (existing.pendingCommand?.queuedAt ?? now) : now,
        };
      } else {
        resolvedPending = existing.pendingCommand;
      }
    }

    const updated: WorkGraphCard = {
      id: existing.id,
      graphId: existing.graphId,
      revision: existing.revision,
      card: existing.card,
      slotOrder: existing.slotOrder,
      pinned: existing.pinned,
      updatedAt: now,
      ...(existing.authorSessionId ? { authorSessionId: existing.authorSessionId } : {}),
      receiptStatus,
      ...(resolvedSummary ? { receiptSummary: resolvedSummary } : {}),
      ...(resolvedPending ? { pendingCommand: resolvedPending } : {}),
    };

    const nextCards = current.map((entry, idx) => (idx === index ? updated : entry));
    const graph = await stageAndCommitCards(snapshot, nextCards, now);
    return { graph, card: structuredClone(updated) };
  });
}
