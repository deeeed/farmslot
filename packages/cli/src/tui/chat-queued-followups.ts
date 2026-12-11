// chat-queued-followups.ts — queued follow-ups for the `farmslot chat` TUI: the shared receipt
// preview Command Center and Companion read, and the `/steer-queued` Steer-all request.

import {
  Methods,
  type NativeSessionSteerAllQueuedParams,
  type NativeSessionSteerAllQueuedResult,
} from '@farmslot/protocol';
import type { NativeConversationSnapshot } from '@farmslot/protocol/client-cache';
import {
  canSteerAllQueuedFollowUps,
  type NativeQueuedFollowUp,
  resolveNativeQueuedFollowUps,
} from '@farmslot/protocol/native-session-models/queued-followups';

import type { GatewayConnection } from '../gateway-client.js';

/** Conversation snapshot fields the queued follow-ups tray and `/steer-queued` read. */
export type TuiQueuedSource = Pick<
  NativeConversationSnapshot,
  'session' | 'commands' | 'events' | 'pendingRequests'
>;

/** Host-confirmed queued follow-ups in host order, from the snapshot's command receipts. */
export function resolveTuiQueuedFollowUps(
  source: TuiQueuedSource | undefined,
): NativeQueuedFollowUp[] {
  if (!source) return [];
  return resolveNativeQueuedFollowUps({
    session: source.session,
    receipts: source.commands,
    events: source.events,
  });
}

/** Command Center "Steer all" guard; the TUI has no per-item Steer, so one queued item is enough. */
export function canSteerAllTuiQueued(
  source: TuiQueuedSource | undefined,
  items: readonly NativeQueuedFollowUp[],
): boolean {
  return canSteerAllQueuedFollowUps(source?.session, items, source?.pendingRequests, 1);
}

/**
 * `/steer-queued`: coalesce every queued follow-up into one steer through
 * `native.session.steerAllQueued`, as Command Center "Steer all" does. Returns the status notice.
 */
export async function steerAllTuiQueuedFollowUps(
  connection: Pick<GatewayConnection, 'call'>,
  source: TuiQueuedSource | undefined,
): Promise<string> {
  if (!source) return 'no active session attached';
  const items = resolveTuiQueuedFollowUps(source);
  if (items.length === 0) return 'no queued follow-ups to steer';
  if (!canSteerAllTuiQueued(source, items)) {
    return 'cannot steer queued follow-ups now: needs a running standalone session that accepts steering';
  }
  const params: NativeSessionSteerAllQueuedParams = {
    sessionId: source.session.id,
    executionNodeId: source.session.executionNodeId,
    commandIds: items.map((item) => item.commandId),
  };
  try {
    const result = await connection.call<NativeSessionSteerAllQueuedResult>(
      Methods.NATIVE_SESSION_STEER_ALL_QUEUED,
      params,
    );
    if (!result.steered) return 'no queued follow-ups left to steer';
    return `steered ${result.count} queued follow-up${result.count === 1 ? '' : 's'} into the running turn`;
  } catch (error) {
    return `steer-queued failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}
