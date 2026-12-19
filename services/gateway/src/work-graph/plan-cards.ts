import { randomUUID } from 'node:crypto';

import {
  sortWorkGraphCards,
  validateWorkGraphCardPayload,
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

import { GatewayMethodError } from '../core/method-error.js';
import { nativeRouteOwner } from '../security/native-standalone.js';
import { currentSessionOriginator, currentSessionPrincipal } from '../security/work-originator.js';

import {
  assertMutableWorkGraph,
  invalidWorkGraphParams,
  type WorkGraphRecord,
} from './interactive-edges.js';
import {
  clearPlanCardClaimAdmitting,
  markPlanCardClaimAdmitting,
  removePendingPlanCardIndexForGraph,
  updatePendingPlanCardIndexForGraph,
} from './plan-cards-reconcile.js';
import {
  cloneWorkGraphCardList,
  parseCardTransitionParams,
  parseOptionalAuthorSessionId,
  parseOptionalPinned,
  parseOptionalReceiptStatus,
  parseOptionalReceiptSummary,
  parseOptionalSlotOrder,
  projectWorkGraphCards,
  requireCardGraphId,
  requireWorkGraphCardId,
  storedWorkGraphCards,
} from './plan-cards-storage.js';
import { loadedWorkGraphRuntime, workGraphRuntime } from './runtime-registry.js';

export { projectWorkGraphCards, storedWorkGraphCards };

function totalCardsBytes(cards: readonly WorkGraphCard[]): number {
  let total = 0;
  for (const entry of cards) {
    total += workGraphCardJsonByteLength(entry.card);
  }
  return total;
}

/** Clears stale custom cards when a work graph is archived so subscribed Plan views stay clean. */
export function clearWorkGraphCardsOnArchive(snapshot: WorkGraphRecord): boolean {
  const hadCards = Boolean(snapshot.cards?.length);
  delete snapshot.cards;
  removePendingPlanCardIndexForGraph(snapshot.graph.id);
  return hadCards;
}

function parsePlanCardClaimInput(raw: unknown): {
  graphId: string;
  cardId: string;
  expectedRevision: number;
  expectedIncarnation?: string;
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new GatewayMethodError('INVALID_PARAMS', 'planCardClaim must be an object');
  }
  const rec = raw as Record<string, unknown>;
  const graphId = typeof rec.graphId === 'string' ? rec.graphId.trim() : '';
  const cardId = typeof rec.cardId === 'string' ? rec.cardId.trim() : '';
  const expectedRevision = rec.expectedRevision;
  const expectedIncarnation =
    typeof rec.expectedIncarnation === 'string' ? rec.expectedIncarnation.trim() : undefined;
  if (
    !graphId ||
    !cardId ||
    typeof expectedRevision !== 'number' ||
    !Number.isSafeInteger(expectedRevision) ||
    expectedRevision < 1
  ) {
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      'planCardClaim requires graphId, cardId, and expectedRevision',
    );
  }
  return { graphId, cardId, expectedRevision, expectedIncarnation };
}

/**
 * Synchronous gateway admission fence called by `native.session.send` when a client submits a
 * Plan Lead card reply. Rejects with `CONFLICT` (confirmed non-admission) before touching the
 * native session if the claim expired, was superseded, or targets a different session/card.
 */
export function assertActivePlanCardClaim(params: {
  claim: unknown;
  commandId: string;
  sessionId: string;
  executionNodeId: string;
}): void {
  const { graphId, cardId, expectedRevision, expectedIncarnation } = parsePlanCardClaimInput(
    params.claim,
  );
  const snapshot = loadedWorkGraphRuntime()?.findGraph(graphId);
  if (!snapshot || snapshot.graph.status === 'archived') {
    throw new GatewayMethodError(
      'CONFLICT',
      `Plan ${graphId} is no longer active for card replies`,
    );
  }
  const card = snapshot.cards?.find((entry) => entry.id === cardId);
  const pending = card?.pendingCommand;
  const incarnationMatches =
    !expectedIncarnation || !card?.incarnation || card.incarnation === expectedIncarnation;
  const targetMatches =
    (!pending?.sessionId || pending.sessionId === params.sessionId) &&
    (!pending?.executionNodeId || pending.executionNodeId === params.executionNodeId);
  if (
    !card ||
    card.receiptStatus !== 'open' ||
    card.revision !== expectedRevision ||
    !incarnationMatches ||
    !pending ||
    pending.commandId !== params.commandId ||
    !targetMatches
  ) {
    throw new GatewayMethodError(
      'CONFLICT',
      `Plan card reply claim for ${cardId} expired or was superseded; review the latest card before responding`,
    );
  }
}

/**
 * Serialized gateway admission fence for `native.session.send` with a Plan Lead card reply claim.
 * Checks the claim and reserves admission under `workGraphRuntime().withMutation` so concurrent
 * grace expiry cannot reopen the card while this reply is being admitted to the native host.
 */
export async function withAdmittedPlanCardClaim<T>(
  params: {
    claim: unknown;
    commandId: string;
    sessionId: string;
    executionNodeId: string;
  },
  send: () => Promise<T>,
): Promise<T> {
  const { graphId, cardId } = parsePlanCardClaimInput(params.claim);
  await workGraphRuntime().withMutation(async () => {
    assertActivePlanCardClaim(params);
    markPlanCardClaimAdmitting(graphId, cardId, params.commandId);
  });
  try {
    return await send();
  } finally {
    clearPlanCardClaimAdmitting(graphId, cardId, params.commandId);
  }
}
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
  updatePendingPlanCardIndexForGraph(snapshot);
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
  const graphId = requireCardGraphId(params.graphId);
  const cardId = requireWorkGraphCardId(params.cardId);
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
    const preservedPending = resolvedStatus === 'open' ? existing?.pendingCommand : undefined;

    const nextCard: WorkGraphCard = {
      id: cardId,
      graphId,
      incarnation: existing?.incarnation ?? randomUUID(),
      revision: existing ? existing.revision + 1 : 1,
      card: validated.card,
      slotOrder: slotOrder ?? existing?.slotOrder ?? current.length,
      pinned: pinned ?? existing?.pinned ?? true,
      updatedAt: now,
      ...(resolvedAuthor ? { authorSessionId: resolvedAuthor } : {}),
      receiptStatus: resolvedStatus,
      ...(resolvedSummary ? { receiptSummary: resolvedSummary } : {}),
      ...(preservedPending ? { pendingCommand: preservedPending } : {}),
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
  const graphId = requireCardGraphId(params.graphId);
  const cardId = requireWorkGraphCardId(params.cardId);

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
  const graphId = requireCardGraphId(params.graphId);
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

function assertCardTransitionGuards(
  existing: WorkGraphCard,
  guards: {
    cardId: string;
    expectedIncarnation?: string;
    expectedRevision?: number;
    expectedStatus?: WorkGraphCardReceiptStatus;
    expectedPendingCommandId?: string;
    pendingCommand?: WorkGraphCardPendingCommand | null;
  },
): 'noop' | 'proceed' {
  if (
    guards.expectedIncarnation !== undefined &&
    existing.incarnation &&
    existing.incarnation !== guards.expectedIncarnation
  ) {
    invalidWorkGraphParams(
      `Card ${guards.cardId} was replaced; review the latest card before responding`,
    );
  }
  if (guards.expectedRevision !== undefined && existing.revision !== guards.expectedRevision) {
    invalidWorkGraphParams(
      `Card ${guards.cardId} changed (revision ${existing.revision} != ${guards.expectedRevision}); review the latest card before responding`,
    );
  }
  if (guards.expectedStatus !== undefined && existing.receiptStatus !== guards.expectedStatus) {
    invalidWorkGraphParams(
      `Card ${guards.cardId} is ${existing.receiptStatus} (expected ${guards.expectedStatus})`,
    );
  }
  if (guards.expectedPendingCommandId !== undefined) {
    if (!existing.pendingCommand) return 'noop';
    if (existing.pendingCommand.commandId !== guards.expectedPendingCommandId) {
      invalidWorkGraphParams(
        `Card ${guards.cardId} pending reply changed (${existing.pendingCommand.commandId} != ${guards.expectedPendingCommandId})`,
      );
    }
  }
  if (
    guards.pendingCommand &&
    existing.pendingCommand &&
    existing.pendingCommand.commandId !== guards.pendingCommand.commandId
  ) {
    invalidWorkGraphParams(
      `Card ${guards.cardId} already has a pending reply (${existing.pendingCommand.commandId})`,
    );
  }
  return 'proceed';
}

function resolveNextPendingCommand(
  existing: WorkGraphCard,
  receiptStatus: WorkGraphCardReceiptStatus,
  pendingCommand: WorkGraphCardPendingCommand | null | undefined,
  now: string,
): WorkGraphCardPendingCommand | undefined {
  if (receiptStatus !== 'open' || pendingCommand === null) return undefined;
  if (!pendingCommand) return existing.pendingCommand;
  const sameClaim = existing.pendingCommand?.commandId === pendingCommand.commandId;
  const principal = currentSessionPrincipal();
  const originator = currentSessionOriginator();
  const resolvedOwner = principal
    ? nativeRouteOwner(principal, pendingCommand.executionNodeId ?? 'local')
    : originator.kind === 'principal'
      ? originator.principalId
      : undefined;
  const ownerPrincipalId = sameClaim ? existing.pendingCommand?.ownerPrincipalId : resolvedOwner;
  return {
    ...pendingCommand,
    ...(ownerPrincipalId ? { ownerPrincipalId } : {}),
    queuedAt: sameClaim ? (existing.pendingCommand?.queuedAt ?? now) : now,
    claimedRevision: sameClaim
      ? (existing.pendingCommand?.claimedRevision ?? existing.revision)
      : existing.revision,
  };
}

/**
 * `workGraph.card.transition`: transitions a card's receipt state (`open` | `past` | `dismissed`)
 * or claims/clears a queued reply (`pendingCommand`), enforcing optional `expectedRevision`,
 * `expectedIncarnation`, `expectedPendingCommandId`, and `expectedStatus` guards before notifying.
 */
export async function transitionWorkGraphCard(
  params: WorkGraphCardTransitionParams,
): Promise<WorkGraphCardTransitionResult> {
  const {
    graphId,
    cardId,
    receiptStatus,
    receiptSummary,
    expectedRevision,
    expectedIncarnation,
    expectedStatus,
    expectedPendingCommandId,
    pendingCommand,
  } = parseCardTransitionParams(params);

  const runtime = workGraphRuntime();
  return runtime.withMutation(async () => {
    const snapshot = runtime.requireGraph(graphId);
    assertMutableWorkGraph(snapshot, 'workGraph.card.transition');

    const current = snapshot.cards ?? [];
    const index = current.findIndex((entry) => entry.id === cardId);
    if (index < 0) throw new Error(`Work graph card not found: ${cardId}`);
    const existing = current[index]!;
    if (
      assertCardTransitionGuards(existing, {
        cardId,
        expectedIncarnation,
        expectedRevision,
        expectedStatus,
        expectedPendingCommandId,
        pendingCommand,
      }) === 'noop'
    ) {
      return { graph: runtime.project(snapshot), card: structuredClone(existing) };
    }

    const now = new Date().toISOString();
    const resolvedSummary =
      receiptStatus === 'past' ? (receiptSummary ?? existing.receiptSummary) : undefined;
    const resolvedPending = resolveNextPendingCommand(existing, receiptStatus, pendingCommand, now);
    const updated: WorkGraphCard = {
      id: existing.id,
      graphId: existing.graphId,
      ...(existing.incarnation ? { incarnation: existing.incarnation } : {}),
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
