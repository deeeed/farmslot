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
 * Runs `command` as a pane of `session` would: with the tmux server's environment, the session's
 * overrides and removals and the shell's startup file. `names` never come from the gateway's own
 * environment. Values stay in shell variables.
 */
export function inPaneEnvironment(
  command: string,
  names: readonly string[],
  session: string,
): string {
  return tmuxShellScript([
    `session=${shSingleQuote(`=${session}`)}`,
    'pane_shell=$("$TMUX_BIN" show-options -Av -t "$session:" default-shell 2>/dev/null)',
    '[ -n "$pane_shell" ] || pane_shell=$("$TMUX_BIN" show-options -gv default-shell 2>/dev/null)',
    // Read everything before any of it applies: it can hold TMUX_TMPDIR. `-s` quotes for sh.
    'server_env=$("$TMUX_BIN" show-environment -gs 2>/dev/null)',
    'session_env=$("$TMUX_BIN" show-environment -s -t "$session" 2>/dev/null)',
    `pane=$("$TMUX_BIN" display-message -p -t "$session:" '#{socket_path},#{pid},0 #{pane_id}' 2>/dev/null)`,
    `unset ZDOTDIR ${names.join(' ')}`,
    'eval "$server_env"; eval "$session_env"; unset server_env session_env',
    // tmux sets these in every pane, and startup files test them. A cold slot has no pane yet.
    'pane="${pane:-tmux,0,0 %0}"; export TMUX="${pane% *}" TMUX_PANE="${pane##* }"',
    // With no server to ask, tmux will start the pane in the user's own shell.
    `exec "\${pane_shell:-\${SHELL:-/bin/sh}}" -c ${shSingleQuote(command)}`,
  ]);
}

/**
 * Before a sandboxed blind launch: the runner's trial home answers its startup questions, and the
 * worker's environment carries a login. A native worker has no pane: its host checks the login in
 * the environment it starts the worker with (agent-runtime blind-boundary.ts). Fails the dispatch
 * with the reason before any worker starts.
 */
export async function ensureBlindRunnerReady(
  run: Run,
  boundary: BlindTrialWorkerBoundary | undefined,
  launch: { vars: SlotVars; project: ProjectVars | undefined; runner: string },
): Promise<void> {
  const readiness = getRunnerDefinition(launch.runner).blindReadiness;
  const blind = run.engineState?.evalExperiment?.blind;
  const isolation = blind?.isolation;
  if (
    !readiness?.action ||
    !boundary ||
    boundary.seatbelt === false ||
    !isolation ||
    !launch.project
  )
    return;
  const { vars, project } = launch;
  const native = run.transport === 'native';
  const command = buildBlindGitCommand(readiness.action, {
    ...gitSpec(run, vars, blind, isolation.slotEpoch, boundary.capsule),
    ...blindHostRoots(await blindFarmPaths(vars)),
    authEnvironment: readiness.authEnvironment,
    ...(native ? { loginAtLaunch: true } : {}),
  });
  const inLaunchEnvironment = inWorkerLaunchEnvironment(run, vars, project)(command);
  const result = await runRunnerSlotCommand(
    vars,
    native
      ? // The worker gets only a configured Claude home, never this process's own.
        `unset CLAUDE_CONFIG_DIR; ${inLaunchEnvironment}`
      : inPaneEnvironment(
          inLaunchEnvironment,
          [...readiness.authEnvironment, 'CLAUDE_CONFIG_DIR'],
          await resolveTmuxSession(vars.slotId, vars, { strict: true }),
        ),
    { timeout: 30_000 },
  );
  if (result.exitCode !== 0) {
    // Python prints its traceback first; the last line is the reason.
    const reason = result.stderr.trim().split('\n').at(-1) || `exit ${result.exitCode}`;
    throw new Error(`Blind trial worker is not ready: ${reason.replace(/^RuntimeError: /u, '')}`);
  }
}
