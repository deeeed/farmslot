// Messages from a child session to the parent it is linked under: the gateway resolves the parent,
// and remembers the turn the child reported in, so it does not tell the parent about it again.
import {
  Methods,
  type NativeSessionAttributionClaim,
  type NativeSessionParentTarget,
  type NativeSessionReadResult,
  type Principal,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { routeNativeExecution } from '../runners/native/node.js';

import { type ChildReport, notifiesParent, UNREAD_TURN } from './child-settlement.js';
import { sessionLinks, takeClaim, verifySessionClaim } from './session-links.js';
import type { SessionLinksRecord, SessionRef } from './session-links-store.js';

const TO_PARENT_KEYS = new Set(['toParent', 'commandId', 'text', 'nativeSession']);

export const parentOf = ({ hierarchy }: SessionLinksRecord): SessionRef | undefined =>
  hierarchy && {
    sessionId: hierarchy.parentSessionId,
    executionNodeId: hierarchy.parentExecutionNodeId ?? 'local',
  };

const sameSession = (a: SessionRef | undefined, b: SessionRef): boolean =>
  a?.sessionId === b.sessionId && a.executionNodeId === b.executionNodeId;

/** Whether the verified sender of a message to this session is its parent. */
export function sentByParent(
  ref: SessionRef,
  claim: NativeSessionAttributionClaim | undefined,
  principal: Principal,
): boolean {
  const record = sessionLinks().store.get(ref);
  if (!claim || !record || !sameSession(parentOf(record), claim)) return false;
  return verifySessionClaim(principal, claim).verified;
}

/** Whether this session is somewhere below `root` in the session tree. */
export function isBelowSession(ref: SessionRef, root: SessionRef): boolean {
  const { store } = sessionLinks();
  const seen = new Set<SessionLinksRecord>();
  for (let record = store.get(ref); record && !seen.has(record); ) {
    seen.add(record);
    const parent = parentOf(record);
    if (!parent) return false;
    if (sameSession(parent, root)) return true;
    record = store.get(parent);
  }
  return false;
}

/** Replaces `toParent` with the recorded parent of the verified sender. */
export function resolveParentSend(
  value: unknown,
  principal: Principal,
): { params: unknown } & Partial<NativeSessionParentTarget> {
  if (!value || typeof value !== 'object' || !('toParent' in value)) return { params: value };
  const extra = Object.keys(value).find((key) => !TO_PARENT_KEYS.has(key));
  if (value.toParent !== true || extra)
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      extra ? `toParent does not take ${extra}` : 'toParent must be true',
    );
  const { claim } = takeClaim(value);
  if (!claim)
    throw new GatewayMethodError('INVALID_PARAMS', 'toParent needs the sending nativeSession');
  const { verified } = verifySessionClaim(principal, claim);
  const record = verified ? sessionLinks().store.get(claim) : undefined;
  const parent = record && parentOf(record);
  if (!parent)
    throw new GatewayMethodError(
      'NOT_FOUND',
      `Session ${claim.sessionId.slice(0, 8)} on ${claim.executionNodeId} has no parent session`,
      { userAction: 'Name the session to message: farmslot chat send <target>.' },
    );
  const { toParent: _toParent, ...params } = value;
  const title = sessionLinks().store.get(parent)?.title;
  return { params: { ...params, ...parent }, target: { ...parent, ...(title ? { title } : {}) } };
}

const REPORTS_MAX = 20;
/** Answers that prove the parent's host did not take the message. Any other failure may be late. */
const REFUSED = new Set([
  'INVALID_PARAMS',
  'AUTH_FORBIDDEN',
  'NOT_FOUND',
  'NATIVE_SESSION_BUSY',
  'NATIVE_HOST_VERSION_SKEW',
  'ALREADY_CONSUMED',
]);

export type ReportOutcome = 'sent' | 'refused' | 'unknown';

export function reportOutcomeOf(result: unknown): ReportOutcome {
  const { state, admitted } = (result ?? {}) as { state?: unknown; admitted?: unknown };
  return state === 'failed' || admitted === false ? 'refused' : 'sent';
}

export const failedReportOutcome = (error: unknown): ReportOutcome =>
  error instanceof GatewayMethodError && REFUSED.has(error.code) ? 'refused' : 'unknown';

/**
 * Saves the sender's message to its own parent before it goes out, so the parent does not also hear
 * that this turn ended. The returned function says how the send went: a refused message no longer
 * counts, and one with an unknown fate is sent again, as the same command, when the turn ends. The
 * turn is read from the sender's host, which names turns; its clock is not the gateway's.
 */
export async function saveParentReport(
  claim: NativeSessionAttributionClaim,
  sent: Readonly<Record<string, unknown>>,
): Promise<((outcome: ReportOutcome) => void) | undefined> {
  const record = sessionLinks().store.get(claim);
  const parent = record && parentOf(record);
  const { commandId, text, attachments } = sent;
  if (
    !parent ||
    !notifiesParent(record) ||
    parent.sessionId !== sent.sessionId ||
    parent.executionNodeId !== (sent.executionNodeId ?? 'local') ||
    typeof commandId !== 'string' ||
    typeof text !== 'string'
  )
    return undefined;
  let turn: string | undefined;
  try {
    const { session } = (await routeNativeExecution(
      record.ownerPrincipalId,
      Methods.NATIVE_SESSION_READ,
      { ...claim, limit: 1 },
    )) as NativeSessionReadResult;
    turn = session.turnStartedAt ?? session.lastTurnStartedAt;
  } catch (error) {
    // The report still goes out, and counts for whichever turn ends next.
    console.warn(`[child-settlement] could not read the turn of ${claim.sessionId}:`, error);
  }
  // The host tells a repeated command by its text and attachments; only text is kept here.
  const plain = !Array.isArray(attachments) || !attachments.length;
  const report: ChildReport = { commandId, turn: turn ?? UNREAD_TURN, ...(plain ? { text } : {}) };
  const replace = (next: ChildReport[]) => {
    const latest = sessionLinks().store.get(claim);
    if (!latest) return;
    const others = (latest.settlement?.reports ?? []).filter((one) => one.commandId !== commandId);
    const reports = [...others, ...next].slice(-REPORTS_MAX);
    sessionLinks().store.put({ ...latest, settlement: { ...latest.settlement, reports } });
  };
  replace([report]);
  return (outcome) => {
    const saved = sessionLinks()
      .store.get(claim)
      ?.settlement?.reports?.some((one) => one.commandId === commandId);
    // Its turn is already settled, and took the report along.
    if (!saved || outcome === 'unknown') return;
    replace(outcome === 'sent' ? [{ commandId, turn: report.turn }] : []);
  };
}
