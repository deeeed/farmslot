import { createHash } from 'node:crypto';

import {
  decodeNativeSessionWaits,
  NATIVE_SESSION_LIST_WAITS,
  type NativeSessionWait,
} from '@farmslot/agent-runtime/native/supervision';
import {
  Methods,
  type NativeSessionEvent,
  type NativeSessionReadResult,
  type NativeSessionSummary,
} from '@farmslot/protocol';
import { viewLinkFromRoute } from '@farmslot/protocol/surfaces/view-links';

import { getNode } from '../fleet/machine-registry.js';
import { onNativeSessionChange } from '../resources/native-session-changes.js';
import { routeNativeExecution } from '../runners/native/node.js';

import { sessionLinks } from './session-links.js';
import type { SessionLinksRecord, SessionRef } from './session-links-store.js';

const SWEEP_INTERVAL_MS = 15_000;
const SUMMARY_MAX_CHARS = 180;
const LIVE_PARENT_STATES = new Set(['idle', 'running', 'waiting']);

export type OpenPendingRequestEvent = NativeSessionEvent & {
  request: NonNullable<NativeSessionEvent['request']>;
};

export interface WaitingEscalationPorts {
  getRecords: () => readonly SessionLinksRecord[];
  getRecord: (ref: SessionRef) => SessionLinksRecord | undefined;
  listWaits: (owner: string, node: string) => Promise<readonly NativeSessionWait[]>;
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

function isConfirmedNonAdmitted(receipt: unknown): boolean {
  if (!receipt || typeof receipt !== 'object') return false;
  const r = receipt as {
    admitted?: unknown;
    state?: unknown;
    queued?: unknown;
    submitted?: unknown;
    accepted?: unknown;
  };
  if (r.admitted === false) return true;
  return r.state === 'failed' && !r.queued && !r.submitted && !r.accepted;
}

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
  const route = `#native?sessionId=${encodeURIComponent(child.id)}&executionNodeId=${encodeURIComponent(child.executionNodeId)}`;
  const href = viewLinkFromRoute(route) ?? route;
  return `[from: ${label} | waiting] ${label} (${child.id.slice(0, 8)} on ${child.executionNodeId}) is waiting on ${kind} ${event.request.id}: ${summarizePendingRequest(event)}. Open: ${href}`;
}

const DEFAULT_PORTS: WaitingEscalationPorts = {
  getRecords: () => sessionLinks().store.all(),
  getRecord: (ref) => sessionLinks().store.get(ref),
  listWaits: async (owner, executionNodeId) => {
    const node = executionNodeId === 'local' ? undefined : getNode(executionNodeId);
    if (node && !node.nativeSessions?.supportsStandaloneDelegation) return [];
    const raw = await routeNativeExecution(owner, NATIVE_SESSION_LIST_WAITS, { executionNodeId });
    return decodeNativeSessionWaits(raw, owner, executionNodeId);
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

interface NodeGroup {
  owner: string;
  node: string;
  records: SessionLinksRecord[];
}

export class NativeWaitingEscalationMonitor {
  private readonly notifiedByChild = new Map<string, Set<string>>();
  private readonly subscriptions = new Map<string, () => void>();
  private readonly failedNodes = new Set<string>();
  private sweepTimer?: ReturnType<typeof setInterval>;
  private inFlight?: Promise<void>;
  private rerunRequested = false;
  private active = false;
  private epoch = 0;

  constructor(private readonly ports: WaitingEscalationPorts = DEFAULT_PORTS) {}

  start(): void {
    if (this.sweepTimer) return;
    this.active = true;
    this.syncSubscriptions();
    this.sweepTimer = setInterval(() => this.triggerSweep(), SWEEP_INTERVAL_MS);
    this.sweepTimer.unref();
    this.triggerSweep();
  }

  stop(): void {
    this.active = false;
    this.epoch += 1;
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
    for (const unsubscribe of this.subscriptions.values()) unsubscribe();
    this.subscriptions.clear();
    this.notifiedByChild.clear();
    this.failedNodes.clear();
    this.rerunRequested = false;
  }

  notifyNode(executionNodeId: string, ownerPrincipalId: string): void {
    if (!this.active) return;
    this.ensureSubscription(executionNodeId, ownerPrincipalId);
    this.triggerSweep();
  }

  trackedRequestCount(executionNodeId: string, sessionId: string): number {
    return this.notifiedByChild.get(pairKey(executionNodeId, sessionId))?.size ?? 0;
  }

  triggerSweep(): void {
    if (!this.active) return;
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
        if (this.rerunRequested && this.active) {
          this.rerunRequested = false;
          this.triggerSweep();
        }
      });
  }

  async sweep(): Promise<void> {
    const epoch = this.epoch;
    const childRecords = this.ports
      .getRecords()
      .filter((r) => Boolean(r.hierarchy?.parentSessionId));
    this.syncSubscriptions(childRecords);
    const activeKeys = new Set(childRecords.map((r) => pairKey(r.executionNodeId, r.sessionId)));
    for (const key of this.notifiedByChild.keys()) {
      if (!activeKeys.has(key)) this.notifiedByChild.delete(key);
    }
    if (childRecords.length === 0) return;

    const groups = new Map<string, NodeGroup>();
    for (const record of childRecords) {
      const key = pairKey(record.executionNodeId, record.ownerPrincipalId);
      let group = groups.get(key);
      if (!group) {
        group = { owner: record.ownerPrincipalId, node: record.executionNodeId, records: [] };
        groups.set(key, group);
      }
      group.records.push(record);
    }

    await Promise.allSettled(
      [...groups.values()].map((group) => this.sweepNodeGroup(group, epoch)),
    );
  }

  private async sweepNodeGroup(group: NodeGroup, epoch: number): Promise<void> {
    const nodeKey = pairKey(group.node, group.owner);
    let waits: readonly NativeSessionWait[];
    try {
      waits = await this.ports.listWaits(group.owner, group.node);
      this.failedNodes.delete(nodeKey);
    } catch (error) {
      if (!this.failedNodes.has(nodeKey)) {
        this.failedNodes.add(nodeKey);
        // Keep dedup entries intact while node is unreachable so reconnects do not drop state.
        console.warn(`[waiting-escalation] listWaits failed for ${group.node}:`, error);
      }
      return;
    }
    if (epoch !== this.epoch) return;

    const pendingById = new Map<string, NativeSessionWait>();
    for (const wait of waits) {
      if (wait.pendingRequestSince) pendingById.set(wait.id, wait);
    }

    for (const record of group.records) {
      if (epoch !== this.epoch) return;
      const cKey = pairKey(record.executionNodeId, record.sessionId);
      if (!pendingById.has(record.sessionId)) {
        this.notifiedByChild.delete(cKey);
        continue;
      }
      await this.evaluateWaitingChild(record, cKey, epoch);
    }
  }

  private async resolveLiveParent(
    record: SessionLinksRecord,
  ): Promise<{ parentSessionId: string; parentNode: string } | null> {
    const parentSessionId = record.hierarchy?.parentSessionId;
    if (!parentSessionId || parentSessionId === record.sessionId) return null;
    const parentNode = record.hierarchy?.parentExecutionNodeId ?? 'local';
    const parentRecord = this.ports.getRecord({
      executionNodeId: parentNode,
      sessionId: parentSessionId,
    });
    if (parentRecord && parentRecord.ownerPrincipalId !== record.ownerPrincipalId) return null;
    try {
      const { session: parent } = await this.ports.readSession(
        record.ownerPrincipalId,
        parentNode,
        parentSessionId,
      );
      if (
        !parent ||
        parent.workerManaged ||
        parent.ownerPrincipalId !== record.ownerPrincipalId ||
        !LIVE_PARENT_STATES.has(parent.state)
      )
        return null;
      return { parentSessionId, parentNode };
    } catch {
      // Missing, closed, or unreachable parent skips this sweep without failing other children.
      return null;
    }
  }

  private reconcileDedup(cKey: string, activeRequestIds: ReadonlySet<string>): void {
    const notified = this.notifiedByChild.get(cKey);
    if (!notified) return;
    for (const reqId of notified) {
      if (!activeRequestIds.has(reqId)) notified.delete(reqId);
    }
    if (notified.size === 0) this.notifiedByChild.delete(cKey);
  }

  private releaseReservation(cKey: string, requestId: string): void {
    const notified = this.notifiedByChild.get(cKey);
    if (!notified) return;
    notified.delete(requestId);
    if (notified.size === 0) this.notifiedByChild.delete(cKey);
  }

  private async evaluateWaitingChild(
    record: SessionLinksRecord,
    cKey: string,
    epoch: number,
  ): Promise<void> {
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
    if (epoch !== this.epoch) return;

    const child = snapshot.session;
    if (
      !child ||
      child.workerManaged ||
      child.ownerPrincipalId !== record.ownerPrincipalId ||
      child.state === 'closed' ||
      child.state === 'failed'
    ) {
      this.notifiedByChild.delete(cKey);
      return;
    }

    const openRequests = extractOpenPendingRequests(snapshot.pendingRequests);
    this.reconcileDedup(cKey, new Set(openRequests.map((event) => event.request.id)));
    const existing = this.notifiedByChild.get(cKey);
    const pendingToSend = openRequests.filter((event) => !existing?.has(event.request.id));
    if (pendingToSend.length === 0) return;

    const parentTarget = await this.resolveLiveParent(record);
    if (!parentTarget || epoch !== this.epoch) return;

    let childNotified = this.notifiedByChild.get(cKey);
    if (!childNotified) {
      childNotified = new Set<string>();
      this.notifiedByChild.set(cKey, childNotified);
    }
    for (const event of pendingToSend) {
      const requestId = event.request.id;
      if (childNotified.has(requestId)) continue;
      // Reserve while send is in flight; release on error or confirmed non-admission so sweeps retry
      // with the same deterministic commandId (host record.commands idempotency prevents duplicates).
      childNotified.add(requestId);
      try {
        const receipt = await this.ports.sendToSession(record.ownerPrincipalId, {
          executionNodeId: parentTarget.parentNode,
          sessionId: parentTarget.parentSessionId,
          commandId: escalationCommandId(record.executionNodeId, record.sessionId, requestId),
          text: formatWaitingEscalationMessage(child, event),
        });
        if (isConfirmedNonAdmitted(receipt)) {
          this.releaseReservation(cKey, requestId);
        }
      } catch (error) {
        this.releaseReservation(cKey, requestId);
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
  activeMonitor = enabled ? new NativeWaitingEscalationMonitor() : undefined;
  activeMonitor?.start();
}

export function notifyWaitingEscalationNode(node: string, owner: string): void {
  activeMonitor?.notifyNode(node, owner);
}
