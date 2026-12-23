// The Active work rows of Home. Pure.
import {
  type CopilotRuntimeSession,
  type NativeSessionInfo,
  type NativeSessionObservableWork,
  type RunListRow,
  selectRunList,
  workbenchRowKey,
} from '@farmslot/protocol';

import { filterStandaloneNativeSessions } from '../../lib/sessions-screen';
import type { GlobalFilters } from '../../store/filters';

export type ActiveWorkRow =
  | { kind: 'work'; key: string; session: NativeSessionInfo; work: NativeSessionObservableWork }
  | { kind: 'session'; key: string; session: NativeSessionInfo }
  | { kind: 'run'; key: string; run: RunListRow };

const isOpen = ({ state }: NativeSessionObservableWork) =>
  state !== 'done' && state !== 'failed' && state !== 'cancelled';

/** Also the shared `sel` view field while the row's Work Inspector is open. */
export function sessionRowKey({
  id,
  executionNodeId,
}: Pick<NativeSessionInfo, 'id' | 'executionNodeId'>): string {
  return workbenchRowKey({ entity: 'native', executionNodeId, sessionId: id });
}

/** Chats with an open unit, latest first, then chats with a turn running, then active runs. */
export function activeWorkRows(input: {
  sessions: readonly NativeSessionInfo[];
  runs: readonly RunListRow[];
  filters: GlobalFilters;
  copilot?: Pick<CopilotRuntimeSession, 'nativeSession'> | null;
  localMachine?: string;
  slotMachines: ReadonlyMap<string, string>;
}): ActiveWorkRow[] {
  const { filters, slotMachines } = input;
  const chats = filterStandaloneNativeSessions(
    input.sessions,
    filters,
    input.copilot,
    input.localMachine,
  );
  const units = chats.flatMap((session) => {
    const work = session.observableWork;
    if (!work || !isOpen(work)) return [];
    return [{ kind: 'work' as const, key: sessionRowKey(session), session, work }];
  });
  const shown = new Set(units.map(({ session }) => session));
  const turns = chats.filter((session) => session.state === 'running' && !shown.has(session));
  const runs = selectRunList(input.runs, { scope: 'active', ...filters, slotMachines });
  return [
    ...units.sort((a, b) => b.work.updatedAt - a.work.updatedAt),
    ...turns.map((session) => ({
      kind: 'session' as const,
      key: sessionRowKey(session),
      session,
    })),
    ...runs.map((run) => ({ kind: 'run' as const, key: `run:${run.id}`, run })),
  ];
}
