import { Methods, type Run, type RunSessionCommandResult } from '@farmslot/protocol';

import { gateway } from '../../../gateway-client.js';
import { getResourceWorkspaceKey } from '../../../resource-cache.js';
import { copyTextToClipboard } from '../../../utils/clipboard.js';
import { openRunnerSessionOnHost } from '../run-detail-session-open.js';
import {
  runSessionCommandTextForKind,
  type RunSessionCopyKind,
  type RunSessionRow,
  runSessionRowStateFromResult,
} from '../run-detail-session-renderers.js';
import { rememberRunWorkerPanel } from '../run-worker-panel-preferences.js';

import type { RunDetailHost } from './types.js';

/**
 * Recover this agent context on the slot's node when needed, then open the
 * run terminal on that exact pane. Copy stays available if the host refuses.
 */
export async function openRunnerSessionOnHostForRun(
  host: RunDetailHost,
  run: Run,
  row: RunSessionRow,
): Promise<void> {
  const current = host._captureView(run.id);
  if (!host.detailQuery.ready || host.runId !== run.id) {
    host._sessionStates = {
      ...host._sessionStates,
      [row.contextId]: {
        status: 'error',
        message: 'Wait for current run details before opening its session.',
      },
    };
    return;
  }
  const requestSeq = (host._sessionRequestSeq[row.contextId] ?? 0) + 1;
  host._sessionRequestSeq = { ...host._sessionRequestSeq, [row.contextId]: requestSeq };
  const requestStillCurrent = () =>
    current() && requestSeq === host._sessionRequestSeq[row.contextId];
  host._sessionStates = { ...host._sessionStates, [row.contextId]: { status: 'opening' } };
  const opened = await openRunnerSessionOnHost({
    runId: run.id,
    runStatus: run.status,
    row,
    isCurrent: requestStillCurrent,
  });
  if (!requestStillCurrent()) return;
  if (!opened.ok) {
    host._sessionStates = {
      ...host._sessionStates,
      [row.contextId]: {
        status: 'error',
        liveness: opened.liveness,
        command: opened.command,
        machine: opened.machine,
        slotId: opened.slotId ?? undefined,
        tmuxTarget: opened.tmuxTarget,
        ownership: opened.ownership,
        ownerRunId: opened.ownerRunId,
        message: opened.message,
      },
    };
    return;
  }
  host._terminalContextId = opened.contextId;
  host._terminalRole = opened.role;
  host._showTerminal = true;
  rememberRunWorkerPanel(getResourceWorkspaceKey(), host.runId, 'terminal', true);
  host._sessionStates = {
    ...host._sessionStates,
    [row.contextId]: {
      status: 'ready',
      liveness: opened.liveness,
      command: opened.command,
      machine: opened.machine,
      slotId: opened.slotId ?? undefined,
      tmuxTarget: opened.tmuxTarget,
      ownership: opened.ownership,
      ownerRunId: opened.ownerRunId,
      message: opened.message,
    },
  };
  await host.updateComplete;
  host.renderRoot.querySelector('terminal-view')?.scrollIntoView({ block: 'nearest' });
}

/**
 * Copy the gateway-built command for one agent context. The command is never
 * assembled here — `run.sessionCommand` owns the runner CLI syntax, and its
 * structured liveness is what labels the row.
 */
export async function copyRunnerSessionCommand(
  host: RunDetailHost,
  run: Run,
  row: RunSessionRow,
  kind: RunSessionCopyKind,
): Promise<void> {
  const current = host._captureView(run.id);
  // Sequenced per context: one global counter meant a click on a second row
  // invalidated the first row's in-flight request, leaving it stuck on
  // "Loading…" forever.
  const requestSeq = (host._sessionRequestSeq[row.contextId] ?? 0) + 1;
  host._sessionRequestSeq = { ...host._sessionRequestSeq, [row.contextId]: requestSeq };
  // A response that lands after the operator moved to another run, or after a
  // newer click on this row, must not overwrite what is on screen now.
  const requestStillCurrent = () =>
    current() && requestSeq === host._sessionRequestSeq[row.contextId];
  host._sessionStates = { ...host._sessionStates, [row.contextId]: { status: 'loading' } };
  try {
    const result = await gateway.request<RunSessionCommandResult>(Methods.RUN_SESSION_COMMAND, {
      runId: run.id,
      // The exact context this row renders. Role alone would resolve to the
      // newest context sharing that role, which is the wrong reviewer.
      contextId: row.contextId,
      role: row.role,
    });
    if (!requestStillCurrent()) return;
    const command = runSessionCommandTextForKind(result, kind);
    let copyError: string | null = null;
    if (command) {
      // A refused clipboard must not hide the liveness the gateway proved,
      // and must never be reported as a successful copy.
      try {
        await copyTextToClipboard(command);
      } catch (err) {
        copyError = (err as Error).message;
      }
    }
    if (!requestStillCurrent()) return;
    host._sessionStates = {
      ...host._sessionStates,
      [row.contextId]: runSessionRowStateFromResult(result, kind, copyError),
    };
  } catch (err) {
    if (!requestStillCurrent()) return;
    host._sessionStates = {
      ...host._sessionStates,
      [row.contextId]: { status: 'error', message: (err as Error).message },
    };
  }
}
