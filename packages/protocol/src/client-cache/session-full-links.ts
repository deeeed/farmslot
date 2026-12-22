// A `native.session.list` row of an ended session can carry only its newest work links.
import type { NativeSessionInfo, NativeSessionReadResult } from '../rpc/native-session.js';
import type { NativeSessionWorkLinks } from '../rpc/native-session-links.js';
import { Methods } from '../rpc/registry.js';

type ListedLinks = Pick<
  NativeSessionInfo,
  'id' | 'executionNodeId' | 'workLinks' | 'workLinkTotals'
>;

/**
 * Identifies the links a truncated row stands for; undefined for a row that has all of its links.
 * Attaching or removing one changes a total or the newest link, so a changed key means read again.
 */
export function truncatedWorkLinksKey(row: ListedLinks | undefined): string | undefined {
  return row?.workLinkTotals
    ? JSON.stringify([row.executionNodeId, row.id, row.workLinkTotals, row.workLinks])
    : undefined;
}

/** All links of one session, from its own read. */
export async function readFullWorkLinks(
  client: { request<T>(method: string, params?: unknown): Promise<T> },
  { id, executionNodeId }: Pick<NativeSessionInfo, 'id' | 'executionNodeId'>,
): Promise<NativeSessionWorkLinks | undefined> {
  const page = await client.request<NativeSessionReadResult>(Methods.NATIVE_SESSION_READ, {
    sessionId: id,
    executionNodeId,
    limit: 1,
  });
  return page.session.workLinks;
}
