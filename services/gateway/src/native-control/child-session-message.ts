// The one-line messages the gateway sends a parent session about a child session.
import type { NativeSessionEvent, NativeSessionSummary } from '@farmslot/protocol';
import { viewLinkFromRoute } from '@farmslot/protocol/surfaces/view-links';

const SUMMARY_MAX_CHARS = 180;

export type OpenPendingRequestEvent = NativeSessionEvent & {
  request: NonNullable<NativeSessionEvent['request']>;
};

export type ChildSession = Pick<NativeSessionSummary, 'id' | 'executionNodeId' | 'name'>;

/** `[from: <child> | <status>] <child> (<id> on <node>) <body>. Open: <link>` */
export function childSessionMessage(child: ChildSession, status: string, body: string): string {
  const label = child.name?.trim() || child.id.slice(0, 8);
  const route = `#native?sessionId=${encodeURIComponent(child.id)}&executionNodeId=${encodeURIComponent(child.executionNodeId)}`;
  const href = viewLinkFromRoute(route) ?? route;
  return `[from: ${label} | ${status}] ${label} (${child.id.slice(0, 8)} on ${child.executionNodeId}) ${body}. Open: ${href}`;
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
  const kind = event.type === 'question.requested' ? 'question' : 'approval';
  return childSessionMessage(
    child,
    'waiting',
    `is waiting on ${kind} ${event.request.id}: ${summarizePendingRequest(event)}`,
  );
}
