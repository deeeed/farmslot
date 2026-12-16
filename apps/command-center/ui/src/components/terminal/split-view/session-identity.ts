import type { CopilotRuntimeSession, NativeSessionInfo, RunListRow } from '@farmslot/protocol';

import {
  isCopilotSessionActive,
  type NativeSessionPaneRef,
  type TerminalPane,
  tmuxRefTitle,
} from '../split-view-model.js';

/** Primary name, then runner/model as a badge, then machine/state/folder as secondary metadata. */
export interface SessionIdentity {
  name: string;
  runner: string;
  model: string;
  folder: string;
}

export function cwdFolder(cwd: string | undefined): string {
  return cwd?.split('/').filter(Boolean).at(-1) ?? '';
}

export function nativeSessionIdentity(
  session: Pick<NativeSessionInfo, 'id' | 'name' | 'runner' | 'model' | 'observedModel' | 'cwd'>,
): SessionIdentity {
  const folder = cwdFolder(session.cwd);
  return {
    name: session.name?.trim() || folder || `Chat ${session.id.slice(0, 8)}`,
    runner: session.runner,
    model: session.observedModel || session.model || '',
    folder,
  };
}

export function nativePaneIdentity(
  ref: NativeSessionPaneRef,
  sessions: readonly NativeSessionInfo[],
  copilot: Pick<CopilotRuntimeSession, 'status' | 'runner' | 'model' | 'nativeSession'> | null,
  isCopilot: boolean,
): SessionIdentity {
  const session = sessions.find(
    (candidate) =>
      candidate.id === ref.sessionId && candidate.executionNodeId === ref.executionNodeId,
  );
  if (isCopilot && isCopilotSessionActive(copilot)) {
    return {
      name: 'Co-Pilot',
      runner: copilot?.runner ?? session?.runner ?? '',
      model: copilot?.model ?? session?.model ?? '',
      folder: cwdFolder(session?.cwd),
    };
  }
  if (session) return nativeSessionIdentity(session);
  return {
    name: ref.label || `Chat ${ref.sessionId.slice(0, 8)}`,
    runner: '',
    model: '',
    folder: '',
  };
}

/** Short label for the reorder bar of terminal panes. */
export function terminalPaneName(pane: TerminalPane, runs: readonly RunListRow[]): string {
  if (pane.type === 'run')
    return runs.find((run) => run.id === pane.runId)?.ticketOrPr ?? pane.runId;
  if (pane.type === 'worker') return tmuxRefTitle(pane.ref);
  if (pane.type === 'slot') return pane.slotId || `Pane ${pane.index + 1}`;
  return pane.ref.label ?? pane.ref.sessionId;
}
