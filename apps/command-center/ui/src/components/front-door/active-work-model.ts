// The Active work rows of Home: chats with a unit of work or a turn running, then active runs.
import {
  type CopilotRuntimeSession,
  type NativeSessionInfo,
  type NativeSessionObservableWork,
  type RunListRow,
  type SlotStatus,
  workbenchRowKey,
} from '@farmslot/protocol';

import type { GlobalFilters } from '../../state.js';
import { resolveLocalGatewayMachine } from '../../utils/local-gateway-machine.js';
import { activeRunsForGlobalFilters } from '../runs/active-runs-filter.js';
import { filterStandaloneNativeSessions } from '../terminal/split-view-model.js';

export type ActiveWorkRow =
  | { kind: 'work'; key: string; session: NativeSessionInfo; work: NativeSessionObservableWork }
  | { kind: 'session'; key: string; session: NativeSessionInfo }
  | { kind: 'run'; key: string; run: RunListRow };

const FINISHED: ReadonlySet<NativeSessionObservableWork['state']> = new Set([
  'done',
  'failed',
  'cancelled',
]);

/** Also the `sel` view field while the row's Work Inspector is open. */
export function sessionRowKey(session: Pick<NativeSessionInfo, 'id' | 'executionNodeId'>): string {
  return workbenchRowKey({
    entity: 'native',
    executionNodeId: session.executionNodeId,
    sessionId: session.id,
  });
}

export function activeWorkRows(input: {
  sessions: ReadonlyMap<string, NativeSessionInfo>;
  runs: readonly RunListRow[];
  slots: readonly SlotStatus[];
  filters: GlobalFilters;
  copilot?: CopilotRuntimeSession | null;
}): ActiveWorkRow[] {
  const { sessions, runs, slots, filters, copilot } = input;
  const chats = filterStandaloneNativeSessions(
    [...sessions.values()],
    filters,
    copilot,
    resolveLocalGatewayMachine(slots),
  );
  const work: Array<Extract<ActiveWorkRow, { kind: 'work' }>> = [];
  const turns: ActiveWorkRow[] = [];
  for (const session of chats) {
    const { observableWork } = session;
    const key = sessionRowKey(session);
    if (observableWork && !FINISHED.has(observableWork.state))
      work.push({ kind: 'work', key, session, work: observableWork });
    else if (session.state === 'running') turns.push({ kind: 'session', key, session });
  }
  return [
    ...work.sort((a, b) => b.work.updatedAt - a.work.updatedAt),
    ...turns,
    ...activeRunsForGlobalFilters(runs, filters, slots).map(
      (run): ActiveWorkRow => ({ kind: 'run', key: `run:${run.id}`, run }),
    ),
  ];
}
