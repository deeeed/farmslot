// Typed host-service boundary for run-monitor slot shell operations.
import type { SlotVars } from '../core/config.js';
import { execOnSlot, type ExecResult } from '../core/exec.js';
import { shellQuote, tmuxShellSnippet } from '../core/tmux.js';

export type MonitorSlotExec = typeof execOnSlot;

export const defaultMonitorSlotExec: MonitorSlotExec = execOnSlot;

/**
 * `readMonitorSignalFile`'s exit code for a confirmed missing file: its nearest existing parent
 * can be searched and lacks it. A link that does not resolve is not a confirmed absence. Any other failure, such as a denied path or a command that never
 * started (exit 1), proves nothing about the file.
 */
export const SIGNAL_FILE_MISSING_EXIT = 74;

/** Read a run's SIGNAL.json file on a local or remote slot. */
export async function readMonitorSignalFile(
  vars: SlotVars,
  signalJsonPath: string,
): Promise<ExecResult> {
  const file = shellQuote(signalJsonPath);
  return execOnSlot(
    vars,
    [
      `file=${file}`,
      'cat "$file" 2>/dev/null && exit 0',
      'parent=$file',
      'while [ ! -e "$parent" ] && [ ! -L "$parent" ] && [ "$parent" != / ]; do parent=$(dirname "$parent"); done',
      `[ "$parent" != "$file" ] && [ -d "$parent" ] && [ -x "$parent" ] && exit ${SIGNAL_FILE_MISSING_EXIT}`,
      'exit 1',
    ].join('\n'),
    // The path is absolute; a slot directory that is gone must not stop the command from starting.
    '/',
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
