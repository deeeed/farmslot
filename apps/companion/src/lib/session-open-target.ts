import type { WorkbenchRecord } from '@farmslot/protocol';

import { tmuxWorkerRouteParamsFromRef, tmuxWorkerSessionKey } from './tmux-workers';

export type SessionOpenTarget =
  | { href: '/(tabs)/copilot' }
  | { href: { pathname: '/run/[id]'; params: { id: string } } }
  | { href: { pathname: '/native'; params: { sessionId: string; executionNodeId: string } } }
  | { href: { pathname: '/terminal/worker'; params: Record<string, string> } }
  /** An older gateway names no pane: the session's panes are in the Tmux list. */
  | { paneSessionKey: string };

/** Where a row opens; nothing for another principal's. */
export function sessionOpenTarget(record: WorkbenchRecord): SessionOpenTarget | null {
  const { ref } = record;
  if (record.foreignRedacted) return null;
  if (record.roles.copilot) return { href: '/(tabs)/copilot' };
  if (ref.entity === 'run') return { href: { pathname: '/run/[id]', params: { id: ref.runId } } };
  if (ref.entity === 'terminal') {
    const { current } = record;
    if (current?.transport === 'tmux' && current.tmuxTarget) {
      const pane = {
        nodeId: ref.executionNodeId,
        session: ref.tmuxSession,
        target: current.tmuxTarget,
        ...(current.tmuxWindow ? { window: current.tmuxWindow } : {}),
        ...(current.tmuxPane ? { pane: current.tmuxPane } : {}),
      };
      const params = tmuxWorkerRouteParamsFromRef(pane, ref.tmuxSession);
      return { href: { pathname: '/terminal/worker', params } };
    }
    return { paneSessionKey: tmuxWorkerSessionKey(ref.executionNodeId, ref.tmuxSession) };
  }
  const { executionNodeId, sessionId } = ref;
  return { href: { pathname: '/native', params: { sessionId, executionNodeId } } };
}
