import { createHash } from 'node:crypto';

import {
  Methods,
  type NativeSessionEvent,
  type NativeSessionListResult,
  type NativeSessionReadResult,
  type NativeSessionSummary,
} from '@farmslot/protocol';

import { getNode } from '../fleet/machine-registry.js';
import { onNativeSessionChange } from '../resources/native-session-changes.js';
import { routeNativeExecution } from '../runners/native/node.js';

import { sessionLinks } from './session-links.js';
import type { SessionLinksRecord, SessionRef } from './session-links-store.js';

const SWEEP_INTERVAL_MS = 15_000;
const SUMMARY_MAX_CHARS = 180;
const LIVE_PARENT_STATES = new Set(['starting', 'idle', 'running', 'waiting']);

export type OpenPendingRequestEvent = NativeSessionEvent & {
  request: NonNullable<NativeSessionEvent['request']>;
};

export interface WaitingEscalationPorts {
  getRecords: () => readonly SessionLinksRecord[];
  getRecord: (ref: SessionRef) => SessionLinksRecord | undefined;
  listSessions: (owner: string, node: string) => Promise<readonly NativeSessionSummary[]>;
  readSession: (
    owner: string,
    node: string,
    sessionId: string,
  ) => Promise<Pick<NativeSessionReadResult, 'session' | 'pendingRequests'>>;
  sendToSession: (
    owner: string,
    params: { executionNodeId: string; sessionId: string; commandId: string; text: string },
  ) => Promise<unknown>;
  subscribeChanges?: (nodeId: string, ownerId: string, changed: () => void) => () => void;
}

const pairKey = (a: string, b: string) => `${a}\u0000${b}`;
const escalationCommandId = (node: string, sessionId: string, requestId: string) =>
  `waiting-escalation-${createHash('sha256').update(`${node}\u0000${sessionId}\u0000${requestId}`).digest('hex').slice(0, 24)}`;

function summarizePendingRequest({ request }: OpenPendingRequestEvent): string {
  const prompt = request.questions?.[0]?.prompt?.trim();
  const title = request.title?.trim();
  const detail = request.detail?.trim();
  const toolText = request.tool?.command?.trim() || request.tool?.name?.trim();
  const raw =
    prompt ||
    (title && detail && detail !== title ? `${title}: ${detail}` : title || detail || toolText) ||
    'operator input required';
  const compact = raw.replace(/\s+/gu, ' ').trim();
  return compact.length <= SUMMARY_MAX_CHARS
    ? compact
    : `${compact.slice(0, SUMMARY_MAX_CHARS - 3)}...`;
}

export function extractOpenPendingRequests(
  pendingRequests: readonly NativeSessionEvent[],
): OpenPendingRequestEvent[] {
  return pendingRequests.filter(
    (e): e is OpenPendingRequestEvent =>
      (e.type === 'approval.requested' || e.type === 'question.requested') &&
      Boolean(e.request?.id) &&
      !e.responseState,
  );
}

export function formatWaitingEscalationMessage(
  child: Pick<NativeSessionSummary, 'id' | 'executionNodeId' | 'name'>,
  event: OpenPendingRequestEvent,
): string {
  const label = child.name?.trim() || child.id.slice(0, 8);
  const kind = event.type === 'question.requested' ? 'question' : 'approval';
  const href = `#native?sessionId=${encodeURIComponent(child.id)}&executionNodeId=${encodeURIComponent(child.executionNodeId)}`;
  return `[from: ${label} | waiting] ${label} (${child.id.slice(0, 8)} on ${child.executionNodeId}) is waiting on ${kind} ${event.request.id}: ${summarizePendingRequest(event)}. Open: ${href}`;
}

const DEFAULT_PORTS: WaitingEscalationPorts = {
  getRecords: () => sessionLinks().store.all(),
  getRecord: (ref) => sessionLinks().store.get(ref),
  listSessions: async (owner, executionNodeId) => {
    if (
      executionNodeId !== 'local' &&
      !getNode(executionNodeId)?.nativeSessions?.supportsStandaloneDelegation
    )
      return [];
    return (
      (await routeNativeExecution(owner, Methods.NATIVE_SESSION_LIST, {
        executionNodeId,
      })) as NativeSessionListResult
    ).sessions;
  },
  readSession: async (owner, executionNodeId, sessionId) =>
    (await routeNativeExecution(owner, Methods.NATIVE_SESSION_READ, {
      executionNodeId,
      sessionId,
      limit: 1,
    })) as NativeSessionReadResult,
  sendToSession: (owner, params) =>
    routeNativeExecution(owner, Methods.NATIVE_SESSION_SEND, params),
  subscribeChanges: onNativeSessionChange,
};

export class NativeWaitingEscalationMonitor {
  private readonly notifiedByChild = new Map<string, Set<string>>();
  private readonly subscriptions = new Map<string, () => void>();
  private readonly failedNodes = new Set<string>();
  private sweepTimer?: ReturnType<typeof setInterval>;
  private inFlight?: Promise<void>;
  private rerunRequested = false;
  private stopped = false;

  constructor(private readonly ports: WaitingEscalationPorts = DEFAULT_PORTS) {}

  start(): void {
    if (this.sweepTimer) return;
    this.stopped = false;
    this.syncSubscriptions();
    this.sweepTimer = setInterval(() => this.triggerSweep(), SWEEP_INTERVAL_MS);
    this.sweepTimer.unref();
    this.triggerSweep();
  }

  stop(): void {
    this.stopped = true;
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
    for (const unsubscribe of this.subscriptions.values()) unsubscribe();
    this.subscriptions.clear();
    this.notifiedByChild.clear();
    this.failedNodes.clear();
    this.rerunRequested = false;
  }

  notifyNode(executionNodeId: string, ownerPrincipalId: string): void {
    if (this.stopped) return;
    this.ensureSubscription(executionNodeId, ownerPrincipalId);
    this.triggerSweep();
  }

  trackedRequestCount(executionNodeId: string, sessionId: string): number {
    return this.notifiedByChild.get(pairKey(executionNodeId, sessionId))?.size ?? 0;
  }

  triggerSweep(): void {
    if (this.stopped) return;
    if (this.inFlight) {
      this.rerunRequested = true;
      return;
    }
    this.inFlight = this.sweep()
      .catch((error: unknown) => {
        // Sweep errors are logged; the next change event or periodic tick retries safely.
        console.warn('[waiting-escalation] sweep failed:', error);
      })
      .finally(() => {
        this.inFlight = undefined;
        if (this.rerunRequested && !this.stopped) {
          this.rerunRequested = false;
          this.triggerSweep();
        }
      });
  }

  async sweep(): Promise<void> {
    if (this.stopped) return;
    const childRecords = this.ports
      .getRecords()
      .filter((r) => Boolean(r.hierarchy?.parentSessionId));
    this.syncSubscriptions(childRecords);
    const activeKeys = new Set(childRecords.map((r) => pairKey(r.executionNodeId, r.sessionId)));
    for (const key of this.notifiedByChild.keys()) {
      if (!activeKeys.has(key)) this.notifiedByChild.delete(key);
    }
    if (childRecords.length === 0) return;

    const listCache = new Map<string, Promise<readonly NativeSessionSummary[] | null>>();
    const getSessions = (owner: string, node: string) => {
      const key = pairKey(node, owner);
      let cached = listCache.get(key);
      if (!cached) {
        cached = this.ports.listSessions(owner, node).then(
          (sessions) => {
            this.failedNodes.delete(key);
            return sessions;
          },
          (error: unknown) => {
            if (!this.failedNodes.has(key)) {
              this.failedNodes.add(key);
              // Keep dedup entries intact while node is unreachable so reconnects never duplicate.
              console.warn(`[waiting-escalation] list failed for ${node}:`, error);
            }
            return null;
          },
        );
        listCache.set(key, cached);
      }
      return cached;
    };

    for (const record of childRecords) {
      if (this.stopped) return;
      await this.evaluateChild(record, getSessions);
    }
  }

  private async resolveLiveParent(
    record: SessionLinksRecord,
    getSessions: (owner: string, node: string) => Promise<readonly NativeSessionSummary[] | null>,
  ): Promise<{ parentSessionId: string; parentNode: string } | null> {
    const parentSessionId = record.hierarchy?.parentSessionId;
    if (!parentSessionId || parentSessionId === record.sessionId) return null;
    const parentNode = record.hierarchy?.parentExecutionNodeId ?? 'local';
    const parentRecord = this.ports.getRecord({
      executionNodeId: parentNode,
      sessionId: parentSessionId,
    });
    if (parentRecord && parentRecord.ownerPrincipalId !== record.ownerPrincipalId) return null;
    const parent = (await getSessions(record.ownerPrincipalId, parentNode))?.find(
      (item) => item.id === parentSessionId,
    );
    if (
      !parent ||
      parent.workerManaged ||
      parent.ownerPrincipalId !== record.ownerPrincipalId ||
      !LIVE_PARENT_STATES.has(parent.state)
    )
      return null;
    return { parentSessionId, parentNode };
  }

  private reconcileDedup(cKey: string, activeRequestIds: ReadonlySet<string>): void {
    const notified = this.notifiedByChild.get(cKey);
    if (!notified) return;
    for (const reqId of notified) {
      if (!activeRequestIds.has(reqId)) notified.delete(reqId);
    }
    if (notified.size === 0) this.notifiedByChild.delete(cKey);
  }

  private async evaluateChild(
    record: SessionLinksRecord,
    getSessions: (owner: string, node: string) => Promise<readonly NativeSessionSummary[] | null>,
  ): Promise<void> {
    if (!record.hierarchy?.parentSessionId) return;
    const cKey = pairKey(record.executionNodeId, record.sessionId);
    const sessions = await getSessions(record.ownerPrincipalId, record.executionNodeId);
    if (!sessions) return;
    const child = sessions.find((item) => item.id === record.sessionId);
    if (
      !child ||
      child.workerManaged ||
      child.ownerPrincipalId !== record.ownerPrincipalId ||
      child.state === 'closed' ||
      child.state === 'failed' ||
      (child.state !== 'waiting' && !child.pendingRequestSince)
    ) {
      this.notifiedByChild.delete(cKey);
      return;
    }

    let snapshot: Pick<NativeSessionReadResult, 'session' | 'pendingRequests'>;
    try {
      snapshot = await this.ports.readSession(
        record.ownerPrincipalId,
        record.executionNodeId,
        record.sessionId,
      );
    } catch (error) {
      // Transient read failure should not clear dedup or interrupt other sessions.
      console.warn(`[waiting-escalation] read failed for ${record.sessionId}:`, error);
      return;
    }

    const openRequests = extractOpenPendingRequests(snapshot.pendingRequests);
    this.reconcileDedup(cKey, new Set(openRequests.map((event) => event.request.id)));
    if (openRequests.length === 0) return;

    const parentTarget = await this.resolveLiveParent(record, getSessions);
    if (!parentTarget) return;

    let childNotified = this.notifiedByChild.get(cKey);
    if (!childNotified) {
      childNotified = new Set<string>();
      this.notifiedByChild.set(cKey, childNotified);
    }
    for (const event of openRequests) {
      const requestId = event.request.id;
      if (childNotified.has(requestId)) continue;
      // Reserve before send so concurrent ticks or unreachable-parent errors never duplicate.
      childNotified.add(requestId);
      try {
        await this.ports.sendToSession(record.ownerPrincipalId, {
          executionNodeId: parentTarget.parentNode,
          sessionId: parentTarget.parentSessionId,
          commandId: escalationCommandId(record.executionNodeId, record.sessionId, requestId),
          text: formatWaitingEscalationMessage(child, event),
        });
      } catch (error) {
        // Parent became unreachable mid-send; keep requestId marked so retries do not duplicate.
        console.warn(
          `[waiting-escalation] send failed for ${record.sessionId}:${requestId}:`,
          error,
        );
      }
    }
  }

  private ensureSubscription(node: string, owner: string): void {
    if (!this.ports.subscribeChanges || !this.sweepTimer) return;
    const key = pairKey(node, owner);
    if (!this.subscriptions.has(key)) {
      this.subscriptions.set(
        key,
        this.ports.subscribeChanges(node, owner, () => this.triggerSweep()),
      );
    }
  }

  private syncSubscriptions(records?: readonly SessionLinksRecord[]): void {
    if (!this.ports.subscribeChanges || !this.sweepTimer) return;
    const list =
      records ?? this.ports.getRecords().filter((r) => Boolean(r.hierarchy?.parentSessionId));
    const wanted = new Set<string>();
    for (const r of list) {
      wanted.add(pairKey(r.executionNodeId, r.ownerPrincipalId));
      this.ensureSubscription(r.executionNodeId, r.ownerPrincipalId);
    }
    for (const [key, unsubscribe] of this.subscriptions) {
      if (!wanted.has(key)) {
        unsubscribe();
        this.subscriptions.delete(key);
      }
    }
  }
}

let activeMonitor: NativeWaitingEscalationMonitor | undefined;

export function initNativeWaitingEscalation(enabled: boolean): void {
  activeMonitor?.stop();
  activeMonitor = new NativeWaitingEscalationMonitor();
  if (enabled) activeMonitor.start();
}

export function stopNativeWaitingEscalation(): void {
  activeMonitor?.stop();
  activeMonitor = undefined;
}

export function notifyWaitingEscalationNode(node: string, owner: string): void {
  activeMonitor?.notifyNode(node, owner);
}
