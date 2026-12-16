import type {
  CopilotRuntimeSession,
  NativeSessionInfo,
  RunListRow,
  SlotStatus,
  TmuxWorkerRef,
} from '@farmslot/protocol';

import {
  encodeNativePaneKey,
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

/** Layout identity of a pane (order, expand, drag). Tints use the session identities below. */
export function splitPaneKey(pane: TerminalPane): string {
  if (pane.type === 'native') return encodeNativePaneKey(pane.ref);
  if (pane.type === 'run') return `run:${pane.runId}`;
  if (pane.type === 'worker') return `worker:${pane.ref.nodeId}:${pane.ref.target}`;
  return `slot:${pane.slotId || pane.index}`;
}

/** Tints follow the exact run, so the next run on the same slot starts untinted. */
export function runTintKey(runId: string): string {
  return `run:${runId}`;
}

/** Linked tmux sessions can share one pane; each session keeps its own tint. */
export function tmuxTintKey(ref: Pick<TmuxWorkerRef, 'nodeId' | 'session' | 'target'>): string {
  return `tmux:${ref.nodeId}:${ref.session}:${ref.target}`;
}

export type SlotTintSource = Pick<SlotStatus, 'slot' | 'machine' | 'session' | 'currentRunId'>;

/**
 * A slot shell with no run is its canonical tmux session; it never shares a key with a run or
 * chat, so its tint stays off the next run started on that slot.
 */
export function slotIdleTintKey(slot: SlotTintSource): string {
  return `slot-idle:${slot.machine}:${slot.session || slot.slot}`;
}

/**
 * Tint identity for a tiled pane: the chat session, run or tmux session it shows, never the
 * pane container. A slot pane follows its current run, else its idle shell.
 */
export function paneTintKey(pane: TerminalPane, slot?: SlotTintSource): string | null {
  if (pane.type === 'native') return encodeNativePaneKey(pane.ref);
  if (pane.type === 'run') return runTintKey(pane.runId);
  if (pane.type === 'worker') return tmuxTintKey(pane.ref);
  if (!slot) return null;
  return slot.currentRunId ? runTintKey(slot.currentRunId) : slotIdleTintKey(slot);
}
