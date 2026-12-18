import {
  Methods,
  type NativeSessionReadResult,
  type QueuedCardCommandLike,
  type QueuedCardEventLike,
  reconcileQueuedCardReceipt,
  sortWorkGraphCards,
  WORK_GRAPH_CARD_PENDING_GRACE_MS,
  type WorkGraphCard,
  type WorkGraphCardPendingCommand,
} from '@farmslot/protocol';

import { onAnyNativeSessionChange } from '../resources/native-session-changes.js';
import { routeNativeExecution } from '../runners/native/node.js';

import type { WorkGraphRecord } from './interactive-edges.js';
import { loadedWorkGraphRuntime, workGraphRuntime } from './runtime-registry.js';

interface IndexedPendingSession {
  nodeId: string;
  sessionId: string;
  ownerIds: Set<string>;
  earliestUnconfirmedQueuedMs?: number;
}

export interface PlanCardReconcilePorts {
  subscribeAny(listener: (nodeId: string, ownerId: string) => void): () => void;
  readSession(
    ownerId: string,
    nodeId: string,
    sessionId: string,
  ): Promise<{
    commands: readonly QueuedCardCommandLike[];
    events: readonly QueuedCardEventLike[];
  }>;
  graceMs: number;
}

const DEFAULT_RECONCILE_PORTS: PlanCardReconcilePorts = {
  subscribeAny: onAnyNativeSessionChange,
  readSession: async (ownerId, executionNodeId, sessionId) => {
    const read = (await routeNativeExecution(ownerId, Methods.NATIVE_SESSION_READ, {
      sessionId,
      executionNodeId,
      afterSeq: 0,
      limit: 100,
    })) as NativeSessionReadResult;
    return {
      commands: (read.commands ?? []).map((cmd) => ({
        commandId: cmd.commandId,
        state: cmd.state,
        submitted: cmd.submitted,
        accepted: cmd.accepted,
        outcome: cmd.outcome,
      })),
      events: (read.events ?? []).map((ev) => ({
        type: ev.type,
        commandId: 'commandId' in ev && typeof ev.commandId === 'string' ? ev.commandId : undefined,
      })),
    };
  },
  graceMs: WORK_GRAPH_CARD_PENDING_GRACE_MS,
};

let reconcilePorts: PlanCardReconcilePorts = DEFAULT_RECONCILE_PORTS;
let unsubscribeNativeChanges: (() => void) | undefined;
let graceTimer: ReturnType<typeof setTimeout> | undefined;
let postLoadScheduled = false;

/** O(1) index of pending Plan card sessions keyed by `executionNodeId -> sessionId`. */
const pendingByNode = new Map<string, Map<string, IndexedPendingSession>>();
/** Commands confirmed present in a live session read (so grace sweep does not re-poll them). */
const confirmedQueuedCommands = new Set<string>();
const inFlightReconciles = new Set<string>();
const dirtyReconciles = new Map<string, string>();

const sessionKey = (nodeId: string, sessionId: string) => `${nodeId}\u0000${sessionId}`;
const minDefined = (a: number | undefined, b: number) => (a === undefined ? b : Math.min(a, b));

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
  inFlightReconciles.clear();
  dirtyReconciles.clear();
  pendingByNode.clear();
}

function pendingQueuedMs(entry: WorkGraphCard): number {
  const parsed = Date.parse(entry.pendingCommand?.queuedAt ?? entry.updatedAt);
  return Number.isFinite(parsed) ? parsed : 0;
}

function indexSessionEntry(
  pending: WorkGraphCardPendingCommand,
  queuedMs: number,
  isConfirmed: boolean,
): void {
  const nodeId = pending.executionNodeId ?? 'local';
  const sessionId = pending.sessionId!;
  let bySession = pendingByNode.get(nodeId);
  if (!bySession) {
    bySession = new Map();
    pendingByNode.set(nodeId, bySession);
  }
  let indexed = bySession.get(sessionId);
  if (!indexed) {
    indexed = { nodeId, sessionId, ownerIds: new Set() };
    bySession.set(sessionId, indexed);
  }
  if (pending.ownerPrincipalId) indexed.ownerIds.add(pending.ownerPrincipalId);
  if (!isConfirmed) {
    indexed.earliestUnconfirmedQueuedMs = minDefined(indexed.earliestUnconfirmedQueuedMs, queuedMs);
  }
}

function rebuildPendingIndex() {
  pendingByNode.clear();
  const runtime = loadedWorkGraphRuntime();
  if (!runtime) {
    confirmedQueuedCommands.clear();
    return {
      totalPending: 0,
      earliestUnconfirmedQueuedMs: undefined as number | undefined,
      hasSessionlessExpired: false,
    };
  }

  const activeCommandIds = new Set<string>();
  let totalPending = 0;
  let earliestUnconfirmedQueuedMs: number | undefined;
  let hasSessionlessExpired = false;
  const nowMs = Date.now();

  for (const snapshot of runtime.allGraphs()) {
    if (snapshot.graph.status === 'archived' || !snapshot.cards?.length) continue;
    for (const entry of snapshot.cards) {
      if (entry.receiptStatus !== 'open' || !entry.pendingCommand) continue;
      totalPending += 1;
      const pending = entry.pendingCommand;
      activeCommandIds.add(pending.commandId);
      const queuedMs = pendingQueuedMs(entry);
      const isConfirmed = confirmedQueuedCommands.has(pending.commandId);
      if (!isConfirmed) {
        earliestUnconfirmedQueuedMs = minDefined(earliestUnconfirmedQueuedMs, queuedMs);
      }
      if (!pending.sessionId) {
        if (nowMs - queuedMs >= reconcilePorts.graceMs) hasSessionlessExpired = true;
        continue;
      }
      indexSessionEntry(pending, queuedMs, isConfirmed);
    }
  }

  for (const commandId of confirmedQueuedCommands) {
    if (!activeCommandIds.has(commandId)) confirmedQueuedCommands.delete(commandId);
  }
  return { totalPending, earliestUnconfirmedQueuedMs, hasSessionlessExpired };
}

function buildUpdatedCard(
  entry: WorkGraphCard,
  now: string,
  outcome: { status: 'open' | 'past'; summary?: string },
): WorkGraphCard {
  return {
    id: entry.id,
    graphId: entry.graphId,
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

function resolvePendingTransition(
  entry: WorkGraphCard,
  pending: WorkGraphCardPendingCommand,
  commands: readonly QueuedCardCommandLike[],
  events: readonly QueuedCardEventLike[],
  nowMs: number,
  graceMs: number,
): { status: 'open' | 'past'; summary?: string } | null {
  const reconciled = reconcileQueuedCardReceipt(
    { phase: 'queued', commandId: pending.commandId, summary: pending.summary },
    commands,
    events,
  );
  if (reconciled?.phase === 'submitted') {
    confirmedQueuedCommands.delete(pending.commandId);
    return pending.keepOpenOnSubmit
      ? { status: 'open' }
      : { status: 'past', summary: reconciled.summary };
  }
  if (!reconciled) {
    confirmedQueuedCommands.delete(pending.commandId);
    return { status: 'open' };
  }
  const known =
    commands.some((cmd) => cmd.commandId === pending.commandId) ||
    events.some((ev) => ev.commandId === pending.commandId);
  if (known) {
    confirmedQueuedCommands.add(pending.commandId);
    return null;
  }
  if (nowMs - pendingQueuedMs(entry) >= graceMs) {
    confirmedQueuedCommands.delete(pending.commandId);
    return { status: 'open' };
  }
  return null;
}

async function commitReconciledGraphCards(
  graphId: string,
  nowMs: number,
  resolveEntry: (entry: WorkGraphCard) => { status: 'open' | 'past'; summary?: string } | null,
): Promise<number> {
  const runtime = loadedWorkGraphRuntime();
  if (!runtime) return 0;
  let updatedCount = 0;
  await workGraphRuntime().withMutation(async () => {
    const snapshot = runtime.findGraph(graphId);
    if (!snapshot || snapshot.graph.status === 'archived' || !snapshot.cards?.length) return;
    const now = new Date(nowMs).toISOString();
    const nextCards: WorkGraphCard[] = snapshot.cards.map((entry) => {
      const outcome = resolveEntry(entry);
      if (!outcome) return entry;
      updatedCount += 1;
      return buildUpdatedCard(entry, now, outcome);
    });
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
  });
  return updatedCount;
}

/**
 * Reconciles queued Plan card replies targeting `(executionNodeId, sessionId)` against native
 * session command receipts and transcript events using ADR-073 `reconcileQueuedCardReceipt`.
 */
export async function reconcilePendingPlanCardCommands(params: {
  sessionId: string;
  executionNodeId: string;
  commands: readonly QueuedCardCommandLike[];
  events: readonly QueuedCardEventLike[];
  nowMs?: number;
}): Promise<number> {
  const runtime = loadedWorkGraphRuntime();
  if (!runtime) return 0;

  const matchingGraphs = new Map<string, Set<string>>();
  for (const snapshot of runtime.allGraphs()) {
    if (snapshot.graph.status === 'archived' || !snapshot.cards?.length) continue;
    for (const entry of snapshot.cards) {
      if (
        entry.receiptStatus === 'open' &&
        entry.pendingCommand?.sessionId === params.sessionId &&
        (entry.pendingCommand.executionNodeId ?? 'local') === params.executionNodeId
      ) {
        let set = matchingGraphs.get(snapshot.graph.id);
        if (!set) {
          set = new Set();
          matchingGraphs.set(snapshot.graph.id, set);
        }
        set.add(entry.id);
      }
    }
  }
  if (matchingGraphs.size === 0) return 0;

  const nowMs = params.nowMs ?? Date.now();
  const graceMs = reconcilePorts.graceMs;
  let reconciledCount = 0;

  for (const [graphId, cardIds] of matchingGraphs) {
    reconciledCount += await commitReconciledGraphCards(graphId, nowMs, (entry) => {
      if (!cardIds.has(entry.id) || entry.receiptStatus !== 'open' || !entry.pendingCommand) {
        return null;
      }
      return resolvePendingTransition(
        entry,
        entry.pendingCommand,
        params.commands,
        params.events,
        nowMs,
        graceMs,
      );
    });
  }
  syncPendingPlanCardReconciler();
  return reconciledCount;
}

async function expireSessionlessPendingClaims(nowMs: number): Promise<void> {
  const runtime = loadedWorkGraphRuntime();
  if (!runtime) return;
  const graceMs = reconcilePorts.graceMs;
  for (const snapshot of runtime.allGraphs()) {
    if (snapshot.graph.status === 'archived' || !snapshot.cards?.length) continue;
    const hasExpired = snapshot.cards.some(
      (entry) =>
        entry.receiptStatus === 'open' &&
        entry.pendingCommand &&
        !entry.pendingCommand.sessionId &&
        nowMs - pendingQueuedMs(entry) >= graceMs,
    );
    if (!hasExpired) continue;
    await commitReconciledGraphCards(snapshot.graph.id, nowMs, (entry) =>
      entry.receiptStatus === 'open' &&
      entry.pendingCommand &&
      !entry.pendingCommand.sessionId &&
      nowMs - pendingQueuedMs(entry) >= graceMs
        ? { status: 'open' }
        : null,
    );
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
    const { commands, events } = await reconcilePorts.readSession(ownerId, nodeId, sessionId);
    await reconcilePendingPlanCardCommands({
      sessionId,
      executionNodeId: nodeId,
      commands,
      events,
    });
  } catch (error) {
    // Transient node/session read failure is safe to retry on the next native session change or sweep.
    console.warn(
      `[work-graph] pending plan card reconcile skipped for ${nodeId}/${sessionId}:`,
      error,
    );
  } finally {
    inFlightReconciles.delete(key);
    const queuedOwner = dirtyReconciles.get(key);
    if (queuedOwner !== undefined) {
      dirtyReconciles.delete(key);
      if (pendingByNode.get(nodeId)?.has(sessionId)) {
        void pollPendingSession(nodeId, sessionId, queuedOwner);
      }
    }
  }
}

function handleNativeSessionChange(nodeId: string, ownerId: string): void {
  const bySession = pendingByNode.get(nodeId);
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
      void sweepUnconfirmedPendingClaims();
    },
    Math.max(0, delayMs),
  );
  graceTimer.unref?.();
}

async function sweepUnconfirmedPendingClaims(): Promise<void> {
  const nowMs = Date.now();
  await expireSessionlessPendingClaims(nowMs);
  const targets: Array<{ nodeId: string; sessionId: string; ownerId: string }> = [];
  for (const bySession of pendingByNode.values()) {
    for (const item of bySession.values()) {
      if (item.earliestUnconfirmedQueuedMs === undefined) continue;
      if (nowMs - item.earliestUnconfirmedQueuedMs < reconcilePorts.graceMs) continue;
      const ownerId = item.ownerIds.values().next().value;
      if (ownerId) targets.push({ nodeId: item.nodeId, sessionId: item.sessionId, ownerId });
    }
  }
  for (const target of targets) {
    await pollPendingSession(target.nodeId, target.sessionId, target.ownerId);
  }
  const { totalPending, earliestUnconfirmedQueuedMs } = rebuildPendingIndex();
  if (totalPending > 0 && earliestUnconfirmedQueuedMs !== undefined) {
    scheduleGraceTimer(reconcilePorts.graceMs);
  }
}

/**
 * Rebuilds the O(1) pending-session index and keeps the native-session observer plus abandoned-claim
 * grace timer active strictly while any non-archived graph holds a pending Plan card reply.
 */
export function syncPendingPlanCardReconciler(): void {
  const { totalPending, earliestUnconfirmedQueuedMs, hasSessionlessExpired } =
    rebuildPendingIndex();
  if (totalPending > 0) {
    if (!unsubscribeNativeChanges) {
      unsubscribeNativeChanges = reconcilePorts.subscribeAny((nodeId, ownerId) => {
        handleNativeSessionChange(nodeId, ownerId);
      });
    }
    if (hasSessionlessExpired) {
      scheduleGraceTimer(0);
    } else if (earliestUnconfirmedQueuedMs !== undefined) {
      const remaining = earliestUnconfirmedQueuedMs + reconcilePorts.graceMs - Date.now();
      scheduleGraceTimer(Math.max(0, remaining));
    } else {
      clearGraceTimer();
    }
  } else {
    unsubscribeNativeChanges?.();
    unsubscribeNativeChanges = undefined;
    clearGraceTimer();
  }
}

/**
 * Called by persisted card loading when any restored graph carries a `pendingCommand`. Defers one
 * microtask so the graph is registered in live memory first, then arms subscriptions and runs an
 * immediate reconcile check for persisted claims whose replies finished across a gateway restart.
 */
export function schedulePostLoadPendingCardReconcile(): void {
  if (postLoadScheduled) return;
  postLoadScheduled = true;
  queueMicrotask(() => {
    postLoadScheduled = false;
    syncPendingPlanCardReconciler();
    for (const bySession of pendingByNode.values()) {
      for (const item of bySession.values()) {
        const ownerId = item.ownerIds.values().next().value;
        if (ownerId) void pollPendingSession(item.nodeId, item.sessionId, ownerId);
      }
    }
  });
}
