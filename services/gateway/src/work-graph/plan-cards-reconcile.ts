import {
  type QueuedCardCommandLike,
  type QueuedCardEventLike,
  reconcileQueuedCardReceipt,
  sortWorkGraphCards,
  WORK_GRAPH_CARD_PENDING_GRACE_MS,
  type WorkGraphCard,
  type WorkGraphCardPendingCommand,
} from '@farmslot/protocol';

import { onAnyNativeSessionChange } from '../resources/native-session-changes.js';

import type { WorkGraphRecord } from './interactive-edges.js';
import {
  PendingPlanCardIndex,
  pendingQueuedMs,
  readSessionWithCoverage,
  type SessionReceiptProbe,
} from './plan-cards-reconcile-index.js';
import { loadedWorkGraphRuntime, workGraphRuntime } from './runtime-registry.js';

export type { SessionReceiptProbe };

export interface PlanCardReconcilePorts {
  subscribeAny(listener: (nodeId: string, ownerId: string) => void): () => void;
  readSession(
    ownerId: string,
    nodeId: string,
    sessionId: string,
    oldestQueuedAtMs?: number,
  ): Promise<SessionReceiptProbe>;
  graceMs: number;
}

const DEFAULT_RECONCILE_PORTS: PlanCardReconcilePorts = {
  subscribeAny: onAnyNativeSessionChange,
  readSession: readSessionWithCoverage,
  graceMs: WORK_GRAPH_CARD_PENDING_GRACE_MS,
};

let reconcilePorts: PlanCardReconcilePorts = DEFAULT_RECONCILE_PORTS;
let unsubscribeNativeChanges: (() => void) | undefined;
let graceTimer: ReturnType<typeof setTimeout> | undefined;
let postLoadScheduled = false;

const index = new PendingPlanCardIndex();
const confirmedQueuedCommands = new Set<string>();
const admittingClaims = new Set<string>();
const inFlightReconciles = new Set<string>();
const dirtyReconciles = new Map<string, string>();

const sessionKey = (nodeId: string, sessionId: string) => `${nodeId}\u0000${sessionId}`;
const claimAdmissionKey = (graphId: string, cardId: string, commandId: string) =>
  `${graphId}\u0000${cardId}\u0000${commandId}`;

/** Marks a claim as actively admitting into `native.session.send` (caller holds graph mutation lock). */
export function markPlanCardClaimAdmitting(
  graphId: string,
  cardId: string,
  commandId: string,
): void {
  admittingClaims.add(claimAdmissionKey(graphId, cardId, commandId));
}

export function clearPlanCardClaimAdmitting(
  graphId: string,
  cardId: string,
  commandId: string,
): void {
  admittingClaims.delete(claimAdmissionKey(graphId, cardId, commandId));
}

export function isPlanCardClaimAdmitting(
  graphId: string,
  cardId: string,
  commandId: string,
): boolean {
  return admittingClaims.has(claimAdmissionKey(graphId, cardId, commandId));
}

function clearGraceTimer(): void {
  if (!graceTimer) return;
  clearTimeout(graceTimer);
  graceTimer = undefined;
}

export function setPlanCardReconcilePortsForTests(ports?: Partial<PlanCardReconcilePorts>): void {
  reconcilePorts = ports ? { ...DEFAULT_RECONCILE_PORTS, ...ports } : DEFAULT_RECONCILE_PORTS;
  unsubscribeNativeChanges?.();
  unsubscribeNativeChanges = undefined;
  clearGraceTimer();
  confirmedQueuedCommands.clear();
  admittingClaims.clear();
  inFlightReconciles.clear();
  dirtyReconciles.clear();
  index.clear();
}

function updateObserverAndGraceTimer(): void {
  let totalPending = 0;
  let earliestUnconfirmedMs: number | undefined;
  let hasSessionlessExpired = false;
  const activeCommandIds = new Set<string>();
  const nowMs = Date.now();

  for (const cards of index.byGraph.values()) {
    for (const item of cards.values()) {
      totalPending += 1;
      activeCommandIds.add(item.commandId);
      if (!confirmedQueuedCommands.has(item.commandId)) {
        earliestUnconfirmedMs =
          earliestUnconfirmedMs === undefined
            ? item.queuedAtMs
            : Math.min(earliestUnconfirmedMs, item.queuedAtMs);
      }
      if (!item.sessionId && nowMs - item.queuedAtMs >= reconcilePorts.graceMs) {
        hasSessionlessExpired = true;
      }
    }
  }
  for (const commandId of confirmedQueuedCommands) {
    if (!activeCommandIds.has(commandId)) confirmedQueuedCommands.delete(commandId);
  }

  if (totalPending > 0) {
    if (!unsubscribeNativeChanges) {
      unsubscribeNativeChanges = reconcilePorts.subscribeAny((nodeId, ownerId) => {
        handleNativeSessionChange(nodeId, ownerId);
      });
    }
    if (hasSessionlessExpired) {
      scheduleGraceTimer(0);
    } else if (earliestUnconfirmedMs !== undefined) {
      scheduleGraceTimer(Math.max(0, earliestUnconfirmedMs + reconcilePorts.graceMs - nowMs));
    } else {
      clearGraceTimer();
    }
  } else {
    unsubscribeNativeChanges?.();
    unsubscribeNativeChanges = undefined;
    clearGraceTimer();
  }
}

/** Incrementally updates the pending-card index for a single committed graph (O(cards in graph)). */
export function updatePendingPlanCardIndexForGraph(snapshot: WorkGraphRecord): void {
  index.upsertGraph(snapshot);
  updateObserverAndGraceTimer();
}

/** Removes a deleted or archived graph from the pending-card index in O(1). */
export function removePendingPlanCardIndexForGraph(graphId: string): void {
  index.removeGraph(graphId);
  updateObserverAndGraceTimer();
}

/** Full rebuild used on boot (`loadWorkGraphs`) or test reset. */
export function syncPendingPlanCardReconciler(): void {
  const runtime = loadedWorkGraphRuntime();
  if (runtime) index.rebuild(runtime.allGraphs());
  else index.clear();
  updateObserverAndGraceTimer();
}

function buildUpdatedCard(
  entry: WorkGraphCard,
  now: string,
  outcome: { status: 'open' | 'past'; summary?: string },
): WorkGraphCard {
  return {
    id: entry.id,
    graphId: entry.graphId,
    ...(entry.incarnation ? { incarnation: entry.incarnation } : {}),
    revision: entry.revision,
    card: entry.card,
    slotOrder: entry.slotOrder,
    pinned: entry.pinned,
    updatedAt: now,
    ...(entry.authorSessionId ? { authorSessionId: entry.authorSessionId } : {}),
    receiptStatus: outcome.status,
    ...(outcome.status === 'past' && outcome.summary ? { receiptSummary: outcome.summary } : {}),
  };
}

function outcomeFromReceipt(
  entry: WorkGraphCard,
  pending: WorkGraphCardPendingCommand,
  reconciled: ReturnType<typeof reconcileQueuedCardReceipt>,
): { status: 'open' | 'past'; summary?: string } | null {
  if (reconciled?.phase === 'submitted') {
    confirmedQueuedCommands.delete(pending.commandId);
    const revisionMatches =
      pending.claimedRevision === undefined || pending.claimedRevision === entry.revision;
    return pending.keepOpenOnSubmit || !revisionMatches
      ? { status: 'open' }
      : { status: 'past', summary: reconciled.summary };
  }
  if (!reconciled) {
    confirmedQueuedCommands.delete(pending.commandId);
    return { status: 'open' };
  }
  return null;
}

async function resolvePendingTransition(
  entry: WorkGraphCard,
  pending: WorkGraphCardPendingCommand,
  probe: SessionReceiptProbe,
  nowMs: number,
  graceMs: number,
): Promise<{ status: 'open' | 'past'; summary?: string } | null> {
  const reconciled = reconcileQueuedCardReceipt(
    { phase: 'queued', commandId: pending.commandId, summary: pending.summary },
    probe.commands,
    probe.events,
  );
  const direct = outcomeFromReceipt(entry, pending, reconciled);
  if (direct) return direct;

  const known =
    probe.commands.some((cmd) => cmd.commandId === pending.commandId) ||
    probe.events.some((ev) => ev.commandId === pending.commandId);
  if (known) {
    confirmedQueuedCommands.add(pending.commandId);
    return null;
  }

  let authoritativeAbsence = probe.hasCompleteCoverage !== false;
  if (probe.lookupCommand) {
    const looked = await probe.lookupCommand(pending.commandId);
    if (looked.receipt) {
      const exactReconciled = reconcileQueuedCardReceipt(
        { phase: 'queued', commandId: pending.commandId, summary: pending.summary },
        [looked.receipt],
        [],
      );
      const exactOutcome = outcomeFromReceipt(entry, pending, exactReconciled);
      if (exactOutcome) return exactOutcome;
      confirmedQueuedCommands.add(pending.commandId);
      return null;
    }
    authoritativeAbsence = authoritativeAbsence || looked.authoritative;
  }

  if (
    authoritativeAbsence &&
    !isPlanCardClaimAdmitting(entry.graphId, entry.id, pending.commandId) &&
    nowMs - pendingQueuedMs(entry) >= graceMs
  ) {
    confirmedQueuedCommands.delete(pending.commandId);
    return { status: 'open' };
  }
  return null;
}

async function commitReconciledGraphCards(
  graphId: string,
  nowMs: number,
  resolveEntry: (
    entry: WorkGraphCard,
  ) => Promise<{ status: 'open' | 'past'; summary?: string } | null>,
): Promise<number> {
  const runtime = loadedWorkGraphRuntime();
  if (!runtime) return 0;
  let updatedCount = 0;
  let committed: WorkGraphRecord | undefined;
  await workGraphRuntime().withMutation(async () => {
    const snapshot = runtime.findGraph(graphId);
    if (!snapshot || snapshot.graph.status === 'archived' || !snapshot.cards?.length) return;
    const now = new Date(nowMs).toISOString();
    const nextCards: WorkGraphCard[] = [];
    for (const entry of snapshot.cards) {
      const outcome = await resolveEntry(entry);
      if (!outcome) {
        nextCards.push(entry);
      } else {
        updatedCount += 1;
        nextCards.push(buildUpdatedCard(entry, now, outcome));
      }
    }
    if (updatedCount === 0) return;
    const sorted = sortWorkGraphCards(nextCards);
    const candidate: WorkGraphRecord = {
      ...snapshot,
      graph: { ...snapshot.graph, updatedAt: now },
      cards: sorted,
    };
    await runtime.persistNow(candidate);
    snapshot.cards = sorted;
    snapshot.graph.updatedAt = now;
    runtime.emit(snapshot);
    committed = snapshot;
  });
  if (committed) updatePendingPlanCardIndexForGraph(committed);
  return updatedCount;
}

/**
 * Reconciles queued Plan card replies targeting `(executionNodeId, sessionId)` directly from
 * the indexed `(nodeId, sessionId)` set without scanning unrelated graphs.
 */
export async function reconcilePendingPlanCardCommands(params: {
  sessionId: string;
  executionNodeId: string;
  commands: readonly QueuedCardCommandLike[];
  events: readonly QueuedCardEventLike[];
  lookupCommand?: SessionReceiptProbe['lookupCommand'];
  hasCompleteCoverage?: boolean;
  nowMs?: number;
}): Promise<number> {
  const indexed = index.byNode.get(params.executionNodeId)?.get(params.sessionId);
  if (!indexed || indexed.size === 0) return 0;
  const targets = [...indexed.entries()].map(
    ([graphId, cardIds]) => [graphId, new Set(cardIds)] as const,
  );

  const nowMs = params.nowMs ?? Date.now();
  const graceMs = reconcilePorts.graceMs;
  const probe: SessionReceiptProbe = {
    commands: params.commands,
    events: params.events,
    lookupCommand: params.lookupCommand,
    hasCompleteCoverage: params.hasCompleteCoverage,
  };
  let reconciledCount = 0;

  for (const [graphId, cardIds] of targets) {
    reconciledCount += await commitReconciledGraphCards(graphId, nowMs, async (entry) => {
      if (!cardIds.has(entry.id) || entry.receiptStatus !== 'open' || !entry.pendingCommand) {
        return null;
      }
      return resolvePendingTransition(entry, entry.pendingCommand, probe, nowMs, graceMs);
    });
  }
  updateObserverAndGraceTimer();
  return reconciledCount;
}

async function expireSessionlessPendingClaims(nowMs: number): Promise<void> {
  const graceMs = reconcilePorts.graceMs;
  const expiredGraphs = new Set<string>();
  for (const [graphId, cards] of index.byGraph) {
    for (const item of cards.values()) {
      if (!item.sessionId && nowMs - item.queuedAtMs >= graceMs) {
        expiredGraphs.add(graphId);
        break;
      }
    }
  }
  for (const graphId of expiredGraphs) {
    try {
      await commitReconciledGraphCards(graphId, nowMs, async (entry) =>
        entry.receiptStatus === 'open' &&
        entry.pendingCommand &&
        !entry.pendingCommand.sessionId &&
        nowMs - pendingQueuedMs(entry) >= graceMs
          ? { status: 'open' }
          : null,
      );
    } catch (error) {
      // Preserve claim on persistence failure; the timer boundary re-arms with backoff.
      console.warn(`[work-graph] sessionless plan card expiry failed for ${graphId}:`, error);
    }
  }
}

async function pollPendingSession(
  nodeId: string,
  sessionId: string,
  ownerId: string,
): Promise<void> {
  const key = sessionKey(nodeId, sessionId);
  if (inFlightReconciles.has(key)) {
    dirtyReconciles.set(key, ownerId);
    return;
  }
  inFlightReconciles.add(key);
  try {
    const oldestMs = index.oldestQueuedMsForSession(nodeId, sessionId);
    const probe = await reconcilePorts.readSession(ownerId, nodeId, sessionId, oldestMs);
    await reconcilePendingPlanCardCommands({
      sessionId,
      executionNodeId: nodeId,
      commands: probe.commands,
      events: probe.events,
      lookupCommand: probe.lookupCommand,
      hasCompleteCoverage: probe.hasCompleteCoverage,
    });
  } catch (error) {
    console.warn(
      `[work-graph] pending plan card reconcile skipped for ${nodeId}/${sessionId}:`,
      error,
    );
  } finally {
    inFlightReconciles.delete(key);
    const queuedOwner = dirtyReconciles.get(key);
    if (queuedOwner !== undefined) {
      dirtyReconciles.delete(key);
      if (index.byNode.get(nodeId)?.has(sessionId)) {
        void pollPendingSession(nodeId, sessionId, queuedOwner);
      }
    }
  }
}

function handleNativeSessionChange(nodeId: string, ownerId: string): void {
  const bySession = index.byNode.get(nodeId);
  if (!bySession || bySession.size === 0) return;
  for (const sessionId of bySession.keys()) {
    void pollPendingSession(nodeId, sessionId, ownerId);
  }
}

function scheduleGraceTimer(delayMs: number): void {
  clearGraceTimer();
  graceTimer = setTimeout(
    () => {
      graceTimer = undefined;
      void sweepUnconfirmedPendingClaims().catch((error: unknown) => {
        console.warn('[work-graph] pending plan card grace sweep failed:', error);
        scheduleGraceTimer(reconcilePorts.graceMs);
      });
    },
    Math.max(0, delayMs),
  );
  graceTimer.unref?.();
}

async function sweepUnconfirmedPendingClaims(): Promise<void> {
  const nowMs = Date.now();
  await expireSessionlessPendingClaims(nowMs);
  const targets = new Map<string, { nodeId: string; sessionId: string; ownerId: string }>();
  for (const cards of index.byGraph.values()) {
    for (const item of cards.values()) {
      if (!item.sessionId || !item.ownerPrincipalId) continue;
      if (confirmedQueuedCommands.has(item.commandId)) continue;
      if (nowMs - item.queuedAtMs < reconcilePorts.graceMs) continue;
      const key = sessionKey(item.nodeId, item.sessionId);
      if (!targets.has(key)) {
        targets.set(key, {
          nodeId: item.nodeId,
          sessionId: item.sessionId,
          ownerId: item.ownerPrincipalId,
        });
      }
    }
  }
  for (const target of targets.values()) {
    await pollPendingSession(target.nodeId, target.sessionId, target.ownerId);
  }
  let hasUnconfirmed = false;
  for (const cards of index.byGraph.values()) {
    for (const item of cards.values()) {
      if (!confirmedQueuedCommands.has(item.commandId)) {
        hasUnconfirmed = true;
        break;
      }
    }
  }
  if (hasUnconfirmed) scheduleGraceTimer(reconcilePorts.graceMs);
}

/**
 * Called by persisted card loading when any restored graph carries a `pendingCommand`. Defers one
 * microtask so the graph is registered in live memory first, then rebuilds the index and runs an
 * immediate reconcile check for persisted claims whose replies finished across a gateway restart.
 */
export function schedulePostLoadPendingCardReconcile(): void {
  if (postLoadScheduled) return;
  postLoadScheduled = true;
  queueMicrotask(() => {
    postLoadScheduled = false;
    syncPendingPlanCardReconciler();
    const seen = new Set<string>();
    for (const cards of index.byGraph.values()) {
      for (const item of cards.values()) {
        if (!item.sessionId || !item.ownerPrincipalId) continue;
        const key = sessionKey(item.nodeId, item.sessionId);
        if (seen.has(key)) continue;
        seen.add(key);
        void pollPendingSession(item.nodeId, item.sessionId, item.ownerPrincipalId);
      }
    }
  });
}
