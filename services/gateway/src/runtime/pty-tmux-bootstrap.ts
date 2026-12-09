import { SSH_CONNECT_OPTIONS } from '../core/ssh-options.js';
import { shellQuote } from '../core/tmux.js';

export interface TmuxBootstrapRunner {
  execSsh(args: string[]): Promise<void>;
  execTmuxSync(args: string[]): void;
}

export async function runRemoteShell(
  runner: TmuxBootstrapRunner,
  sshTarget: string,
  script: string,
): Promise<void> {
  await runner.execSsh([...SSH_CONNECT_OPTIONS, sshTarget, `zsh -lc ${shellQuote(script)}`]);
}

// Apply gateway defaults only after this module creates a session.
export async function applyCreatedTmuxOptions(
  runner: TmuxBootstrapRunner,
  session: string,
  sshTarget?: string,
): Promise<void> {
  try {
    if (sshTarget) {
      await runRemoteShell(
        runner,
        sshTarget,
        [
          'tmux set-option -s escape-time 10 >/dev/null 2>&1',
          `tmux set-option -t ${shellQuote(session)} status-left-length 30 >/dev/null 2>&1`,
        ].join('; '),
      );
      return;
    }
    runner.execTmuxSync(['set-option', '-s', 'escape-time', '10']);
    runner.execTmuxSync(['set-option', '-t', session, 'status-left-length', '30']);
  } catch (err) {
    console.warn(
      `[pty] failed to apply created-session options session=${session}: ${(err as Error).message}`,
    );
  }
}

export async function remoteSessionExists(
  runner: TmuxBootstrapRunner,
  sshTarget: string,
  session: string,
): Promise<boolean> {
  try {
    await runRemoteShell(
      runner,
      sshTarget,
      `tmux has-session -t ${shellQuote(session)} 2>/dev/null`,
    );
    return true;
  } catch (err) {
    // Logged unconditionally so an unexpected SSH/tmux failure surfaces in
    // operator logs instead of being hidden behind a debug gate. The caller
    // creates the session on `false`, so the warning is the only signal that
    // distinguishes "no session yet" from "ssh broken / wrong host".
    const stderr = (err as { stderr?: string | Buffer }).stderr?.toString().trim();
    const detail = stderr || (err as Error).message;
    console.warn(
      `[pty] tmux session ${session} not found on ${sshTarget} (will create): ${detail}`,
    );
    return false;
  }
}

export function localTmuxSessionExists(runner: TmuxBootstrapRunner, session: string): boolean {
  try {
    runner.execTmuxSync(['has-session', '-t', session]);
    return true;
  } catch (err) {
    // Logged unconditionally — failures here surface either "no session yet"
    // (caller creates it) or a real tmux/exec problem (operator needs to see
    // it). Hiding behind a debug gate masks the second case.
    console.warn(
      `[pty] tmux session ${session} not found locally (will create): ${(err as Error).message}`,
    );
    return false;
  }
}
