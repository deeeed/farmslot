import type { Run } from '@farmslot/protocol';

import { shSingleQuote } from '../../../../scripts/lib/shell-quote.mjs';
import type { ProjectVars, SlotVars } from '../core/config.js';
import { resolveTmuxSession, tmuxShellScript } from '../core/tmux.js';
import { runRunnerSlotCommand } from '../host-services/runner-slot-ops.js';
import { getRunnerDefinition } from '../runners/registry.js';

import { blindFarmPaths, inWorkerLaunchEnvironment } from './blind-boundary-launch.js';
import {
  blindHostRoots,
  type BlindTrialWorkerBoundary,
  buildBlindGitCommand,
  gitSpec,
} from './blind-git.js';

/**
 * Runs `command` with `names` as a pane of `session` would have them: from the tmux server, the
 * session's overrides and the shell's startup file, not from the gateway's own environment.
 * Values stay in shell variables.
 */
export function inPaneEnvironment(
  command: string,
  names: readonly string[],
  session: string,
): string {
  return tmuxShellScript([
    `unset ${names.join(' ')}`,
    `session=${shSingleQuote(`=${session}`)}`,
    `for name in ${names.join(' ')}; do`,
    '  entry=$("$TMUX_BIN" show-environment -t "$session" "$name" 2>/dev/null) ||',
    '    entry=$("$TMUX_BIN" show-environment -g "$name" 2>/dev/null) || continue',
    // `-NAME` is a variable the session removes.
    '  case "$entry" in "$name="*) export "$entry" ;; esac',
    'done',
    'unset entry',
    'pane_shell=$("$TMUX_BIN" show-options -Av -t "$session:" default-shell 2>/dev/null)',
    '[ -n "$pane_shell" ] || pane_shell=$("$TMUX_BIN" show-options -gv default-shell 2>/dev/null)',
    `exec "\${pane_shell:-/bin/sh}" -c ${shSingleQuote(command)}`,
  ]);
}

/**
 * Before a sandboxed blind launch: the runner's trial home answers its startup questions, and the
 * worker's environment carries a login. Fails the dispatch with the reason before any worker starts.
 */
export async function ensureBlindRunnerReady(
  run: Run,
  boundary: BlindTrialWorkerBoundary | undefined,
  launch: { vars: SlotVars; project: ProjectVars | undefined; runner: string },
): Promise<void> {
  const readiness = getRunnerDefinition(launch.runner).blindReadiness;
  const blind = run.engineState?.evalExperiment?.blind;
  const isolation = blind?.isolation;
  if (!readiness || !boundary || boundary.seatbelt === false || !isolation || !launch.project)
    return;
  const { vars, project } = launch;
  const command = buildBlindGitCommand(readiness.action, {
    ...gitSpec(run, vars, blind, isolation.slotEpoch, boundary.capsule),
    ...blindHostRoots(await blindFarmPaths(vars)),
    authEnvironment: readiness.authEnvironment,
  });
  const result = await runRunnerSlotCommand(
    vars,
    inPaneEnvironment(
      inWorkerLaunchEnvironment(run, vars, project)(command),
      [...readiness.authEnvironment, 'CLAUDE_CONFIG_DIR'],
      await resolveTmuxSession(vars.slotId, vars),
    ),
    { timeout: 30_000 },
  );
  if (result.exitCode !== 0) {
    // Python prints its traceback first; the last line is the reason.
    const reason = result.stderr.trim().split('\n').at(-1) || `exit ${result.exitCode}`;
    throw new Error(`Blind trial worker is not ready: ${reason.replace(/^RuntimeError: /u, '')}`);
  }
}
