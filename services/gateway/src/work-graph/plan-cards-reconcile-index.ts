import { NATIVE_SESSION_COMMAND_STATUS } from '@farmslot/agent-runtime/native/service';
import {
  Methods,
  type NativeCommandObservation,
  type NativeSessionReadResult,
  type QueuedCardCommandLike,
  type QueuedCardEventLike,
  type WorkGraphCard,
} from '@farmslot/protocol';

import { routeNativeExecution } from '../runners/native/node.js';

import type { WorkGraphRecord } from './interactive-edges.js';

export interface IndexedPendingCard {
  graphId: string;
  cardId: string;
  commandId: string;
  nodeId: string;
  sessionId?: string;
  ownerPrincipalId?: string;
  queuedAtMs: number;
}

export interface ExactCommandLookupResult {
  receipt?: QueuedCardCommandLike;
  /** True when the host authoritatively checked its command journal (false if unsupported). */
  authoritative: boolean;
}

export interface SessionReceiptProbe {
  commands: readonly QueuedCardCommandLike[];
  events: readonly QueuedCardEventLike[];
  /** Authoritative per-command lookup for commands absent from the recent receipt window. */
  lookupCommand?: (commandId: string) => Promise<ExactCommandLookupResult>;
  /** True when `commands` covers the full command set (e.g. `< 100` receipts). */
  hasCompleteCoverage?: boolean;
}

export function pendingQueuedMs(entry: WorkGraphCard): number {
  const parsed = Date.parse(entry.pendingCommand?.queuedAt ?? entry.updatedAt);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Reads the host's latest command receipts in a single O(1) `limit: 1` RPC (never replaying a
 * transcript prefix) and attaches an exact routed `native.session.commandStatus` lookup for both
 * local and remote execution nodes when a pending command is outside the 100-receipt window.
 */
export async function readSessionWithCoverage(
  ownerId: string,
  executionNodeId: string,
  sessionId: string,
): Promise<SessionReceiptProbe> {
  const first = (await routeNativeExecution(ownerId, Methods.NATIVE_SESSION_READ, {
    sessionId,
    executionNodeId,
    limit: 1,
  })) as NativeSessionReadResult;
  const commands = (first.commands ?? []).map((cmd) => ({
    commandId: cmd.commandId,
    state: cmd.state,
    submitted: cmd.submitted,
    accepted: cmd.accepted,
    outcome: cmd.outcome,
  }));
  const events: QueuedCardEventLike[] = (first.events ?? []).map((ev) => ({
    type: ev.type,
    commandId: 'commandId' in ev && typeof ev.commandId === 'string' ? ev.commandId : undefined,
  }));

  return {
    commands,
    events,
    hasCompleteCoverage: (first.commands?.length ?? 0) < 100,
    lookupCommand: async (commandId: string): Promise<ExactCommandLookupResult> => {
      try {
        const observed = (await routeNativeExecution(ownerId, NATIVE_SESSION_COMMAND_STATUS, {
          sessionId,
          executionNodeId,
          commandId,
        })) as NativeCommandObservation;
        const r = observed.receipt;
        return {
          authoritative: true,
          ...(r
            ? {
                receipt: {
                  commandId: r.commandId,
                  state: r.state,
                  submitted: r.submitted,
                  accepted: r.accepted,
                  outcome: r.outcome,
                },
              }
            : {}),
        };
      } catch (error) {
        console.warn(
          `[work-graph] exact command lookup unavailable on ${executionNodeId}/${sessionId}:`,
          error,
        );
        return { authoritative: false };
      }
    },
  };
}

/** Incremental per-graph + per-(node,session) index for pending Plan card claims. */
export class PendingPlanCardIndex {
  readonly byGraph = new Map<string, Map<string, IndexedPendingCard>>();
  readonly byNode = new Map<string, Map<string, Map<string, Set<string>>>>();

  clear(): void {
    this.byGraph.clear();
    this.byNode.clear();
  }

  removeGraph(graphId: string): void {
    const prevCards = this.byGraph.get(graphId);
    if (!prevCards) return;
    for (const item of prevCards.values()) {
      if (!item.sessionId) continue;
      const bySession = this.byNode.get(item.nodeId);
      const byGraph = bySession?.get(item.sessionId);
      byGraph?.delete(graphId);
      if (byGraph && byGraph.size === 0) bySession?.delete(item.sessionId);
      if (bySession && bySession.size === 0) this.byNode.delete(item.nodeId);
    }
    this.byGraph.delete(graphId);
  }

  upsertGraph(snapshot: WorkGraphRecord): void {
    const graphId = snapshot.graph.id;
    this.removeGraph(graphId);
    if (snapshot.graph.status === 'archived' || !snapshot.cards?.length) return;
    const graphMap = new Map<string, IndexedPendingCard>();
    for (const entry of snapshot.cards) {
      if (entry.receiptStatus !== 'open' || !entry.pendingCommand) continue;
      const item: IndexedPendingCard = {
        graphId,
        cardId: entry.id,
        commandId: entry.pendingCommand.commandId,
        nodeId: entry.pendingCommand.executionNodeId ?? 'local',
        sessionId: entry.pendingCommand.sessionId,
        ownerPrincipalId: entry.pendingCommand.ownerPrincipalId,
        queuedAtMs: pendingQueuedMs(entry),
      };
      graphMap.set(entry.id, item);
      if (item.sessionId) this.link(item);
    }
    if (graphMap.size > 0) this.byGraph.set(graphId, graphMap);
  }

  rebuild(graphs: readonly WorkGraphRecord[]): void {
    this.clear();
    for (const snapshot of graphs) this.upsertGraph(snapshot);
  }

  oldestQueuedMsForSession(nodeId: string, sessionId: string): number | undefined {
    const byGraph = this.byNode.get(nodeId)?.get(sessionId);
    if (!byGraph) return undefined;
    let oldest: number | undefined;
    for (const [graphId, cardIds] of byGraph) {
      const graphMap = this.byGraph.get(graphId);
      for (const cardId of cardIds) {
        const item = graphMap?.get(cardId);
        if (!item) continue;
        oldest = oldest === undefined ? item.queuedAtMs : Math.min(oldest, item.queuedAtMs);
      }
    }
    return oldest;
  }

  private link(item: IndexedPendingCard): void {
    let bySession = this.byNode.get(item.nodeId);
    if (!bySession) {
      bySession = new Map();
      this.byNode.set(item.nodeId, bySession);
    }
    let byGraph = bySession.get(item.sessionId!);
    if (!byGraph) {
      byGraph = new Map();
      bySession.set(item.sessionId!, byGraph);
    }
    let cardIds = byGraph.get(item.graphId);
    if (!cardIds) {
      cardIds = new Set();
      byGraph.set(item.graphId, cardIds);
    }
    cardIds.add(item.cardId);
  }
}
