import type { NativeSessionWait } from '../supervision.js';

import type { ManagerState, SessionRecord } from './types.js';
import { waitingSince } from './waiting-since.js';

export function indexSessionWait(state: ManagerState, record: SessionRecord): void {
  if (
    state.sessions.get(record.info.id) === record &&
    !record.info.workerManaged &&
    ['running', 'waiting', 'idle'].includes(record.info.state) &&
    (record.info.turnStartedAt ||
      record.pendingRequests.size ||
      !record.commands.queuedValues().next().done)
  )
    state.waitingSessions.add(record);
  else state.waitingSessions.delete(record);
}

/** Projects current standalone waits without opening journals or visiting session history. */
export function listSessionWaits(state: ManagerState, owner: string): NativeSessionWait[] {
  const rows: NativeSessionWait[] = [];
  for (const record of state.waitingSessions) {
    const { id, name, runner, ownerPrincipalId, executionNodeId, state, turnStartedAt } =
      record.info;
    if (ownerPrincipalId !== owner) continue;
    const { pendingRequestSince, queuedInputSince } = waitingSince(record);
    const started = state === 'running' ? turnStartedAt : undefined;
    if (!started && !pendingRequestSince && !queuedInputSince) continue;
    rows.push({
      id,
      name,
      runner,
      ownerPrincipalId,
      executionNodeId,
      turnStartedAt: started,
      pendingRequestSince,
      queuedInputSince,
    });
  }
  return rows;
}
