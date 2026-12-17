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
  const r = receipt as Record<string, unknown>;
  return r.admitted === false || (r.state === 'failed' && !r.queued && !r.submitted && !r.accepted);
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

export class NativeWaitingEscalationMonitor {
  private readonly notifiedByChild = new Map<string, Set<string>>();
  private readonly notifiedChildrenByGroup = new Map<string, Set<string>>();
  private readonly subscriptions = new Map<string, () => void>();
  private readonly failedNodes = new Set<string>();
  private readonly inFlightByGroup = new Map<string, Promise<void>>();
  private readonly rerunByGroup = new Set<string>();
  private sweepTimer?: ReturnType<typeof setInterval>;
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
    this.notifiedChildrenByGroup.clear();
    this.failedNodes.clear();
    this.inFlightByGroup.clear();
    this.rerunByGroup.clear();
  }

  notifyNode(executionNodeId: string, ownerPrincipalId?: string): void {
    if (!this.active) return;
    if (ownerPrincipalId) {
      this.ensureSubscription(executionNodeId, ownerPrincipalId);
      this.triggerGroupSweep(executionNodeId, ownerPrincipalId);
      return;
    }
    const owners = new Set<string>();
    const prefix = `${executionNodeId}\u0000`;
    for (const key of this.subscriptions.keys()) {
      if (key.startsWith(prefix)) owners.add(key.slice(prefix.length));
    }
    if (owners.size === 0) {
      for (const record of this.ports.getRecords()) {
        if (record.executionNodeId === executionNodeId && record.hierarchy?.parentSessionId) {
          owners.add(record.ownerPrincipalId);
        }
      }
    }
    for (const owner of owners) {
      this.ensureSubscription(executionNodeId, owner);
      this.triggerGroupSweep(executionNodeId, owner);
    }
  }

  trackedRequestCount(executionNodeId: string, sessionId: string): number {
    return this.notifiedByChild.get(pairKey(executionNodeId, sessionId))?.size ?? 0;
  }

  triggerSweep(): void {
    if (!this.active) return;
    const groups = this.discoverLinkedGroups();
    this.syncSubscriptions(groups);
    for (const [node, owner] of groups.values()) {
      this.triggerGroupSweep(node, owner);
    }
  }

  triggerGroupSweep(node: string, owner: string): void {
    if (!this.active) return;
    void this.runGroup(node, owner, this.epoch, true);
  }

  async sweep(): Promise<void> {
    const epoch = this.epoch;
    const groups = this.discoverLinkedGroups();
    this.syncSubscriptions(groups);
    if (groups.size === 0) return;
    await Promise.allSettled(
      [...groups.values()].map(([node, owner]) => this.runGroup(node, owner, epoch, false)),
    );
  }

  private runGroup(
    node: string,
    owner: string,
    epoch: number,
    catchErrors: boolean,
  ): Promise<void> {
    const key = pairKey(node, owner);
    const existing = this.inFlightByGroup.get(key);
    if (existing) {
      this.rerunByGroup.add(key);
      return existing;
    }
    const base = this.sweepNodeGroup(node, owner, epoch);
    const handled = catchErrors
      ? base.catch((error: unknown) => {
          // Group sweep errors are logged; the next change event or periodic tick retries safely.
          console.warn(`[waiting-escalation] sweep failed for ${node}:`, error);
        })
      : base;
    const work = handled.finally(() => {
      if (this.inFlightByGroup.get(key) === work) this.inFlightByGroup.delete(key);
      if (this.rerunByGroup.delete(key) && this.active && epoch === this.epoch) {
        this.triggerGroupSweep(node, owner);
      }
    });
    this.inFlightByGroup.set(key, work);
    return work;
  }

  private discoverLinkedGroups(): Map<string, readonly [string, string]> {
    const groups = new Map<string, readonly [string, string]>();
    const activeChildKeys = new Set<string>();
    for (const r of this.ports.getRecords()) {
      if (!r.hierarchy?.parentSessionId) continue;
      groups.set(pairKey(r.executionNodeId, r.ownerPrincipalId), [
        r.executionNodeId,
        r.ownerPrincipalId,
      ]);
      activeChildKeys.add(pairKey(r.executionNodeId, r.sessionId));
    }
    for (const key of this.notifiedByChild.keys()) {
      if (!activeChildKeys.has(key)) this.notifiedByChild.delete(key);
    }
    for (const [groupKey, childIds] of this.notifiedChildrenByGroup) {
      const node = groupKey.split('\u0000', 1)[0] ?? '';
      for (const sessionId of childIds) {
        if (!activeChildKeys.has(pairKey(node, sessionId))) childIds.delete(sessionId);
      }
      if (childIds.size === 0) this.notifiedChildrenByGroup.delete(groupKey);
    }
    return groups;
  }

  private async sweepNodeGroup(node: string, owner: string, epoch: number): Promise<void> {
    const groupKey = pairKey(node, owner);
    let waits: readonly NativeSessionWait[];
    try {
      waits = await this.ports.listWaits(owner, node);
      this.failedNodes.delete(groupKey);
    } catch (error) {
      if (!this.failedNodes.has(groupKey)) {
        this.failedNodes.add(groupKey);
        // Keep dedup entries intact while node is unreachable so reconnects do not drop state.
        console.warn(`[waiting-escalation] listWaits failed for ${node}:`, error);
      }
      return;
    }
    if (epoch !== this.epoch) return;

    const pendingById = new Map<string, NativeSessionWait>();
    for (const wait of waits) {
      if (wait.pendingRequestSince) pendingById.set(wait.id, wait);
    }

    // Clear dedup for previously notified children in this group that no longer have pending waits.
    const trackedInGroup = this.notifiedChildrenByGroup.get(groupKey);
    if (trackedInGroup) {
      for (const sessionId of trackedInGroup) {
        if (!pendingById.has(sessionId)) {
          this.clearChildDedup(groupKey, pairKey(node, sessionId), sessionId);
        }
      }
    }

    // Look up linked child records by ID directly from active waits without scanning history.
    for (const wait of pendingById.values()) {
      if (epoch !== this.epoch) return;
      const record = this.ports.getRecord({ executionNodeId: node, sessionId: wait.id });
      if (!record?.hierarchy?.parentSessionId || record.ownerPrincipalId !== owner) continue;
      await this.evaluateWaitingChild(record, groupKey, pairKey(node, record.sessionId), epoch);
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

  private recordReservation(
    groupKey: string,
    cKey: string,
    sessionId: string,
    requestId: string,
  ): void {
    let notified = this.notifiedByChild.get(cKey);
    if (!notified) {
      notified = new Set<string>();
      this.notifiedByChild.set(cKey, notified);
    }
    notified.add(requestId);
    let tracked = this.notifiedChildrenByGroup.get(groupKey);
    if (!tracked) {
      tracked = new Set<string>();
      this.notifiedChildrenByGroup.set(groupKey, tracked);
    }
    tracked.add(sessionId);
  }

  private clearChildDedup(groupKey: string, cKey: string, sessionId: string): void {
    this.notifiedByChild.delete(cKey);
    const tracked = this.notifiedChildrenByGroup.get(groupKey);
    if (tracked) {
      tracked.delete(sessionId);
      if (tracked.size === 0) this.notifiedChildrenByGroup.delete(groupKey);
    }
  }

  private reconcileDedup(
    groupKey: string,
    cKey: string,
    sessionId: string,
    activeRequestIds: ReadonlySet<string>,
  ): void {
    const notified = this.notifiedByChild.get(cKey);
    if (!notified) return;
    for (const reqId of notified) {
      if (!activeRequestIds.has(reqId)) notified.delete(reqId);
    }
    if (notified.size === 0) this.clearChildDedup(groupKey, cKey, sessionId);
  }

  private releaseReservation(
    groupKey: string,
    cKey: string,
    sessionId: string,
    requestId: string,
  ): void {
    const notified = this.notifiedByChild.get(cKey);
    if (!notified) return;
    notified.delete(requestId);
    if (notified.size === 0) this.clearChildDedup(groupKey, cKey, sessionId);
  }

  private async evaluateWaitingChild(
    record: SessionLinksRecord,
    groupKey: string,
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
      this.clearChildDedup(groupKey, cKey, record.sessionId);
      return;
    }

    const openRequests = extractOpenPendingRequests(snapshot.pendingRequests);
    this.reconcileDedup(
      groupKey,
      cKey,
      record.sessionId,
      new Set(openRequests.map((event) => event.request.id)),
    );
    const pendingToSend = openRequests.filter(
      (event) => !this.notifiedByChild.get(cKey)?.has(event.request.id),
    );
    if (pendingToSend.length === 0) return;

    const parentTarget = await this.resolveLiveParent(record);
    if (!parentTarget || epoch !== this.epoch) return;

    for (const event of pendingToSend) {
      const requestId = event.request.id;
      if (this.notifiedByChild.get(cKey)?.has(requestId)) continue;
      // Re-fetch/insert live Set per request so an earlier failure clearing an empty set
      // can never detach a concurrent send's reservation; release on error or non-admission.
      this.recordReservation(groupKey, cKey, record.sessionId, requestId);
      try {
        const receipt = await this.ports.sendToSession(record.ownerPrincipalId, {
          executionNodeId: parentTarget.parentNode,
          sessionId: parentTarget.parentSessionId,
          commandId: escalationCommandId(record.executionNodeId, record.sessionId, requestId),
          text: formatWaitingEscalationMessage(child, event),
        });
        if (isConfirmedNonAdmitted(receipt)) {
          this.releaseReservation(groupKey, cKey, record.sessionId, requestId);
        }
      } catch (error) {
        this.releaseReservation(groupKey, cKey, record.sessionId, requestId);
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
        this.ports.subscribeChanges(node, owner, () => this.triggerGroupSweep(node, owner)),
      );
    }
  }

  private syncSubscriptions(groups?: Map<string, readonly [string, string]>): void {
    if (!this.ports.subscribeChanges || !this.sweepTimer) return;
    const wanted = groups ?? this.discoverLinkedGroups();
    for (const [node, owner] of wanted.values()) {
      this.ensureSubscription(node, owner);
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

export function notifyWaitingEscalationNode(node: string, owner?: string): void {
  activeMonitor?.notifyNode(node, owner);
}
