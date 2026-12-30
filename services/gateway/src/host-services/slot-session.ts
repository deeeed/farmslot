// Creates a slot's tmux session. The command may start the tmux server, so it never runs in the
// checkout; the session's own directory does.
import type { SlotVars } from '../core/config.js';
import { execOnSlot } from '../core/exec.js';
import {
  buildDispatchRoleShellCommand,
  shellQuote,
  TMUX_SERVER_CWD,
  tmuxShellSnippet,
} from '../core/tmux.js';

export function createSlotSession(vars: SlotVars, session: string) {
  return execOnSlot(
    vars,
    tmuxShellSnippet(`new-session -d -s ${shellQuote(session)} -c ${shellQuote(vars.remoteRepo)}`),
    { cwd: TMUX_SERVER_CWD },
  );
}

/** The session with its first role window, created after `before` when that is given. */
export function createRoleSession(vars: SlotVars, session: string, window: string, before = '') {
  return execOnSlot(
    vars,
    tmuxShellSnippet(
      `${before}new-session -d -s ${shellQuote(session)} -n ${shellQuote(window)} -c ${shellQuote(vars.remoteRepo)} ` +
        `${shellQuote(buildDispatchRoleShellCommand(vars.remoteRepo))} 2>/dev/null`,
    ),
    { cwd: TMUX_SERVER_CWD },
  );
}
