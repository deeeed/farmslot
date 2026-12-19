import type { EventEmitter } from '../server/event-frame.js';

interface NoticeViewer {
  closed: boolean;
  source: { nodeId: string; owner: string; sessionId: string };
  emit: EventEmitter;
}

/**
 * An id-only notice (such as changed session watches) to each admitted viewer of one owner's
 * session. Viewers are authorized at subscribe time and re-authorized on every credential change.
 */
export function notifySessionViewers(
  clients: ReadonlyMap<unknown, ReadonlyMap<string, NoticeViewer>>,
  target: { nodeId: string; owner: string; sessionId: string },
  event: string,
): void {
  for (const viewers of clients.values())
    for (const viewer of viewers.values()) {
      const { nodeId, owner, sessionId } = viewer.source;
      if (viewer.closed || nodeId !== target.nodeId || owner !== target.owner) continue;
      if (sessionId === target.sessionId)
        viewer.emit(event, { executionNodeId: nodeId, sessionId });
    }
}
