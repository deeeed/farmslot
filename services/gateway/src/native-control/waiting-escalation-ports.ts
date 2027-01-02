// What the waiting escalation reads and sends, bound to the live gateway.
import {
  decodeNativeSessionWaits,
  NATIVE_SESSION_LIST_WAITS,
  type NativeSessionWait,
} from '@farmslot/agent-runtime/native/supervision';
import { Methods, type NativeSessionReadResult } from '@farmslot/protocol';

import { getNode } from '../fleet/machine-registry.js';
import { onNativeSessionChange } from '../resources/native-session-changes.js';
import { routeNativeExecution } from '../runners/native/node.js';

import { leadDrivenWaits, leadTurnNotes } from './lead-driven-worker.js';
import { decorateNativeResult, sessionLinks } from './session-links.js';
import type { SessionLinksRecord, SessionRef } from './session-links-store.js';
import { sessionHasActiveWatch } from './session-watches-route.js';

export interface WaitingEscalationPorts {
  getRecords: () => readonly SessionLinksRecord[];
  getRecord: (ref: SessionRef) => SessionLinksRecord | undefined;
  listWaits: (owner: string, node: string) => Promise<readonly NativeSessionWait[]>;
  /** Workers of lead-driven runs, which hosts leave out of their waits. */
  leadDrivenWaits?: (owner: string, node: string) => Promise<readonly NativeSessionWait[]>;
  readSession: (
    owner: string,
    node: string,
    sessionId: string,
  ) => Promise<Pick<NativeSessionReadResult, 'session' | 'pendingRequests'>>;
  sendToSession: (
    owner: string,
    params: { executionNodeId: string; sessionId: string; commandId: string; text: string },
  ) => Promise<unknown>;
  /** Removes a message that still waits in a session's queue. */
  cancelQueued: (
    owner: string,
    params: { executionNodeId: string; sessionId: string; commandId: string },
  ) => Promise<unknown>;
  /** Extra facts for the message about a child's turn. */
  notes?: (record: SessionLinksRecord) => string[];
  /** Stores a child's turn bookkeeping, which no projection or index reads. */
  putRecord?: (record: SessionLinksRecord) => void;
  /** Whether a gateway watch will wake this session. */
  hasActiveWatch?: (ref: SessionRef, owner: string) => boolean;
  subscribeChanges?: (nodeId: string, ownerId: string, changed: () => void) => () => void;
}

export const WAITING_ESCALATION_PORTS: WaitingEscalationPorts = {
  getRecords: () => sessionLinks().store.all(),
  getRecord: (ref) => sessionLinks().store.get(ref),
  listWaits: async (owner, executionNodeId) => {
    const node = executionNodeId === 'local' ? undefined : getNode(executionNodeId);
    if (node && !node.nativeSessions?.supportsStandaloneDelegation) return [];
    const raw = await routeNativeExecution(owner, NATIVE_SESSION_LIST_WAITS, { executionNodeId });
    return decodeNativeSessionWaits(raw, owner, executionNodeId);
  },
  leadDrivenWaits: (owner, node) => leadDrivenWaits(owner, node, WAITING_ESCALATION_PORTS),
  notes: leadTurnNotes,
  readSession: async (owner, executionNodeId, sessionId) => {
    const params = { executionNodeId, sessionId, limit: 1 };
    const read = await routeNativeExecution(owner, Methods.NATIVE_SESSION_READ, params);
    // Links what the row shows first, so a message about a turn names the PR it opened.
    decorateNativeResult(read);
    return read as NativeSessionReadResult;
  },
  sendToSession: (owner, params) =>
    routeNativeExecution(owner, Methods.NATIVE_SESSION_SEND, params),
  cancelQueued: (owner, params) =>
    routeNativeExecution(owner, Methods.NATIVE_SESSION_CANCEL, params),
  putRecord: (record) => sessionLinks().store.put(record),
  hasActiveWatch: sessionHasActiveWatch,
  subscribeChanges: onNativeSessionChange,
};
