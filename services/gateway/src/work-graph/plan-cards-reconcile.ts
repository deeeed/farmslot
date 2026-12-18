import {
  Methods,
  type NativeSessionReadResult,
  type QueuedCardCommandLike,
  type QueuedCardEventLike,
  reconcileQueuedCardReceipt,
  sortWorkGraphCards,
  type WorkGraphCard,
} from '@farmslot/protocol';

import { onAnyNativeSessionChange } from '../resources/native-session-changes.js';
import { routeNativeExecution } from '../runners/native/node.js';

import type { WorkGraphRecord } from './interactive-edges.js';
import { loadedWorkGraphRuntime, workGraphRuntime } from './runtime-registry.js';

let unsubscribeNativeChanges: (() => void) | undefined;
const inFlightReconciles = new Set<string>();

function pendingCardsForSession(
  graphs: readonly WorkGraphRecord[],
  sessionId: string,
  executionNodeId: string,
): Array<{ graphId: string; cardId: string }> {
  const matches: Array<{ graphId: string; cardId: string }> = [];
  for (const snapshot of graphs) {
    if (snapshot.graph.status === 'archived' || !snapshot.cards?.length) continue;
    for (const entry of snapshot.cards) {
      if (
        entry.receiptStatus === 'open' &&
        entry.pendingCommand?.sessionId === sessionId &&
        (entry.pendingCommand.executionNodeId ?? 'local') === executionNodeId
      ) {
        matches.push({ graphId: snapshot.graph.id, cardId: entry.id });
      }
    }
  }
  return matches;
}

function hasAnyPendingCards(): boolean {
  const runtime = loadedWorkGraphRuntime();
  if (!runtime) return false;
  return runtime
    .allGraphs()
    .some(
      (snapshot) =>
        snapshot.graph.status !== 'archived' &&
        Boolean(
          snapshot.cards?.some((c) => c.receiptStatus === 'open' && Boolean(c.pendingCommand)),
        ),
    );
}

/**
 * Reconciles queued Plan card replies targeting `(executionNodeId, sessionId)` against native
 * session command receipts and transcript events using ADR-073 `reconcileQueuedCardReceipt`:
 * - Submitted/accepted -> promotes card to `past` and clears `pendingCommand`.
 * - Cancelled/failed before submit -> clears `pendingCommand` so the card unlocks back to `open`.
 */
export async function reconcilePendingPlanCardCommands(params: {
  sessionId: string;
  executionNodeId: string;
  commands: readonly QueuedCardCommandLike[];
  events: readonly QueuedCardEventLike[];
}): Promise<number> {
  const runtime = loadedWorkGraphRuntime();
  if (!runtime) return 0;
  const targets = pendingCardsForSession(
    runtime.allGraphs(),
    params.sessionId,
    params.executionNodeId,
  );
  if (targets.length === 0) return 0;

  const byGraph = new Map<string, Set<string>>();
  for (const target of targets) {
    let set = byGraph.get(target.graphId);
    if (!set) {
      set = new Set();
      byGraph.set(target.graphId, set);
    }
    set.add(target.cardId);
  }

  let reconciledCount = 0;
  for (const [graphId, cardIds] of byGraph) {
    await workGraphRuntime().withMutation(async () => {
      const snapshot = runtime.findGraph(graphId);
      if (!snapshot || snapshot.graph.status === 'archived' || !snapshot.cards?.length) return;
      const now = new Date().toISOString();
      let changed = false;
      const nextCards: WorkGraphCard[] = snapshot.cards.map((entry) => {
        if (!cardIds.has(entry.id) || entry.receiptStatus !== 'open' || !entry.pendingCommand) {
          return entry;
        }
        const pending = entry.pendingCommand;
        const reconciled = reconcileQueuedCardReceipt(
          { phase: 'queued', commandId: pending.commandId, summary: pending.summary },
          params.commands,
          params.events,
        );
        if (reconciled?.phase === 'queued') return entry;
        changed = true;
        reconciledCount += 1;
        if (reconciled?.phase === 'submitted') {
          const promoted: WorkGraphCard = {
            id: entry.id,
            graphId: entry.graphId,
            revision: entry.revision,
            card: entry.card,
            slotOrder: entry.slotOrder,
            pinned: entry.pinned,
            updatedAt: now,
            ...(entry.authorSessionId ? { authorSessionId: entry.authorSessionId } : {}),
            receiptStatus: 'past',
            receiptSummary: reconciled.summary,
          };
          return promoted;
        }
        const unlocked: WorkGraphCard = {
          id: entry.id,
          graphId: entry.graphId,
          revision: entry.revision,
          card: entry.card,
          slotOrder: entry.slotOrder,
          pinned: entry.pinned,
          updatedAt: now,
          ...(entry.authorSessionId ? { authorSessionId: entry.authorSessionId } : {}),
          receiptStatus: 'open',
        };
        return unlocked;
      });
      if (!changed) return;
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
  }
  syncPendingPlanCardReconciler();
  return reconciledCount;
}

async function pollPendingSessionsForNode(nodeId: string, ownerId: string): Promise<void> {
  const runtime = loadedWorkGraphRuntime();
  if (!runtime) return;
  const sessionIds = new Set<string>();
  for (const snapshot of runtime.allGraphs()) {
    if (snapshot.graph.status === 'archived' || !snapshot.cards?.length) continue;
    for (const entry of snapshot.cards) {
      if (
        entry.receiptStatus === 'open' &&
        entry.pendingCommand?.sessionId &&
        (entry.pendingCommand.executionNodeId ?? 'local') === nodeId
      ) {
        sessionIds.add(entry.pendingCommand.sessionId);
      }
    }
  }
  for (const sessionId of sessionIds) {
    const key = `${nodeId}/${sessionId}`;
    if (inFlightReconciles.has(key)) continue;
    inFlightReconciles.add(key);
    try {
      const read = (await routeNativeExecution(ownerId, Methods.NATIVE_SESSION_READ, {
        sessionId,
        executionNodeId: nodeId,
        afterSeq: 0,
        limit: 100,
      })) as NativeSessionReadResult;
      const commands: QueuedCardCommandLike[] = (read.commands ?? []).map((cmd) => ({
        commandId: cmd.commandId,
        state: cmd.state,
        submitted: cmd.submitted,
        accepted: cmd.accepted,
        outcome: cmd.outcome,
      }));
      const events: QueuedCardEventLike[] = (read.events ?? []).map((ev) => ({
        type: ev.type,
        commandId: 'commandId' in ev && typeof ev.commandId === 'string' ? ev.commandId : undefined,
      }));
      await reconcilePendingPlanCardCommands({
        sessionId,
        executionNodeId: nodeId,
        commands,
        events,
      });
    } catch (error) {
      // Transient node/session read failure is safe to retry on the next native session change.
      console.warn(`[work-graph] pending plan card reconcile skipped for ${key}:`, error);
    } finally {
      inFlightReconciles.delete(key);
    }
  }
}

/** Keeps the native-session observer active strictly while any graph holds a queued Plan card reply. */
export function syncPendingPlanCardReconciler(): void {
  if (hasAnyPendingCards()) {
    if (!unsubscribeNativeChanges) {
      unsubscribeNativeChanges = onAnyNativeSessionChange((nodeId, ownerId) => {
        void pollPendingSessionsForNode(nodeId, ownerId);
      });
    }
  } else if (unsubscribeNativeChanges) {
    unsubscribeNativeChanges();
    unsubscribeNativeChanges = undefined;
  }
}
