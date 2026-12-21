// Typed host-service boundary for run-monitor slot shell operations.
import type { SlotVars } from '../core/config.js';
import { execOnSlot, type ExecResult } from '../core/exec.js';
import { shellQuote, tmuxShellSnippet } from '../core/tmux.js';

export type MonitorSlotExec = typeof execOnSlot;

export const defaultMonitorSlotExec: MonitorSlotExec = execOnSlot;

/** `readMonitorSignalFile`'s exit code when the file is there but cannot be read; 1 is no file. */
export const SIGNAL_FILE_UNREADABLE_EXIT = 74;

/** Read a run's SIGNAL.json file on a local or remote slot. */
export async function readMonitorSignalFile(
  vars: SlotVars,
  signalJsonPath: string,
): Promise<ExecResult> {
  const file = shellQuote(signalJsonPath);
  return execOnSlot(
    vars,
    `cat ${file} 2>/dev/null || { [ -e ${file} ] && exit ${SIGNAL_FILE_UNREADABLE_EXIT}; exit 1; }`,
  );
}

/** Read the top tmux pane PID for a worker session. */
export async function readMonitorTmuxPanePid(
  vars: SlotVars,
  session: string,
  exec: MonitorSlotExec = execOnSlot,
): Promise<ExecResult> {
  return exec(
    vars,
    tmuxShellSnippet(`list-panes -t ${shellQuote(session)} -F '#{pane_pid}' 2>/dev/null | head -1`),
  );
}

/** Capture the last 20 lines of a worker tmux pane. */
export async function captureMonitorTmuxPaneTail(vars: SlotVars, session: string): Promise<string> {
  const result = await execOnSlot(
    vars,
    tmuxShellSnippet(`capture-pane -p -t ${shellQuote(session)} 2>/dev/null | tail -20`),
  );
  return result.stdout;
}
