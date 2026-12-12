// methods/dispatch/role-target.ts — Pure role-target helpers for dispatch tmux windows.

import type { AgentContextTarget } from '@farmslot/protocol';

import {
  buildDispatchRoleShellCommand,
  DEVSERVER_LOG_WINDOW_NAME,
  shellQuote,
  splitTmuxFields,
} from '../../core/tmux.js';
import { blindLaunchScript } from '../../evals/blind-git.js';

export { buildDispatchRoleShellCommand };

const ROLE_LAUNCH_FAILURE_DIAGNOSTIC_HOLD_SECONDS = 45;

export function buildRoleLaunchCommandWithDiagnosticHold(
  command: string,
  remoteRepo: string,
  blind = false,
): string {
  // Keep the wrapper as the tmux pane process so launch failures can preserve
  // stderr briefly for diagnostics. If dispatch cleanup kills the child runner,
  // or a runner exits non-zero during launch/user quit, this outer shell can
  // remain until the diagnostic hold elapses, but the runner process itself is
  // already gone.
  const after = [
    '__farmslot_status=$?',
    'echo "[farmslot] runner launch command exited $__farmslot_status" >&2',
    'if [ "$__farmslot_status" -ne 0 ]; then',
    '  echo "[farmslot] preserving pane for launch diagnostics" >&2',
    `  sleep ${ROLE_LAUNCH_FAILURE_DIAGNOSTIC_HOLD_SECONDS}`,
    'fi',
    buildDispatchRoleShellCommand(remoteRepo),
  ];
  // A blind body runs in the launch script itself, never in a child's argv.
  if (blind) return blindLaunchScript(command, after);
  return `bash -c ${shellQuote([`bash -lc ${shellQuote(command)}`, ...after].join('\n'))}`;
}

export function parseCapturedAgentPaneTarget(session: string, raw: string): AgentContextTarget {
  const [rawTarget = session, windowName = null, paneId = null] = raw
    ? splitTmuxFields(raw, 3)
    : [session, null, null];
  const match = rawTarget.match(/^[^:]+:(\d+)(?:\.(\d+))?$/);
  const window = windowName?.trim() || match?.[1] || null;
  assertWorkerWindow(window);
  // Named windows are stable across reordered indices; numeric targets drift when
  // metro/recipe windows are added and the original dev pane moves or disappears.
  const target =
    windowName?.trim() && !/^\d+$/.test(windowName.trim())
      ? `${session}:${windowName.trim()}`
      : rawTarget;
  return {
    session,
    window,
    pane: match?.[2] ?? null,
    ...(paneId?.trim() ? { paneId: paneId.trim() } : {}),
    target,
  };
}

/**
 * Routing target for an agent context.
 *
 * An exact `%N` pane id wins: a window can hold several panes, and routing by
 * `session:window` alone lets input reach a sibling pane. Rediscovery records
 * the pane it structurally proved owns the session, so honouring it is what
 * keeps terminal input on that pane. Otherwise prefer a role-scoped window name
 * over a persisted numeric tmux target.
 */
export function canonicalAgentContextTarget(target: AgentContextTarget): string {
  if (isDevServerLogTarget(target))
    throw new Error(`${DEVSERVER_LOG_WINDOW_NAME} cannot be used as a worker target`);
  const paneId = target.paneId?.trim();
  if (paneId && /^%\d+$/.test(paneId)) return paneId;
  const session = target.session?.trim();
  const window = target.window?.trim();
  if (session && window && !/^\d+$/.test(window)) {
    return `${session}:${window}`;
  }
  return target.target;
}

export function isDevServerLogTarget(target: AgentContextTarget): boolean {
  return (
    target.window === DEVSERVER_LOG_WINDOW_NAME ||
    target.target.split(':')[1]?.replace(/^=/, '').split('.')[0] === DEVSERVER_LOG_WINDOW_NAME
  );
}

function assertWorkerWindow(window: string | null | undefined): void {
  if (window === DEVSERVER_LOG_WINDOW_NAME)
    throw new Error(`${DEVSERVER_LOG_WINDOW_NAME} cannot be used as a worker target`);
}
